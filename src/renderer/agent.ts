import {
  ThinkSplitter,
  accumulatedToolCalls,
  applyStreamChunk,
  newStreamAccumulator,
  type StreamAccumulatorState,
} from '../shared/sse';
import { MAX_TOOL_RESULT_CHARS, truncateChars } from '../shared/tools';
import type { ChatFinalResult, LlmMessage, ToolCall } from '../shared/types';

export interface DeltaInfo {
  content: string;
  reasoning: string;
}

export interface AgentDeps {
  /** Запуск одного стримингового ответа модели; onDelta — живые приросты чистого текста. */
  streamChat: (messages: LlmMessage[], onDelta: (d: DeltaInfo) => void) => Promise<ChatFinalResult>;
  /** Необязательный живой вывод в UI: цикл прокидывает его в каждый streamChat. */
  onDelta?: (d: DeltaInfo) => void;
  /** Выполнение инструмента (подтверждения diff/команд — внутри реализации в App). Возвращает строку-результат для модели. */
  executeTool: (name: string, args: Record<string, unknown>, call: ToolCall) => Promise<string>;
  isAborted: () => boolean;
}

export interface AgentRunResult {
  messages: LlmMessage[];
  content: string;
  reasoning: string;
  steps: number;
  notice?: string;
  /** Поток замер посреди ответа и был завершён по частичному тексту (finishReason 'stall'). */
  incomplete?: boolean;
}

export interface StreamPartial {
  content: string;
  reasoning: string;
}

/** Стрим оборвался после того, как модель уже начала отвечать: текст сохранён, можно продолжить. */
export class StreamInterruptedError extends Error {
  partial: StreamPartial;
  constructor(partial: StreamPartial) {
    super('Соединение оборвалось посреди ответа.');
    this.name = 'StreamInterruptedError';
    this.partial = partial;
  }
}

function abortError(): Error {
  const e = new Error('Генерация остановлена пользователем');
  e.name = 'AbortError';
  return e;
}

/** Достаёт <think>…</think> из сырого content (если провайдер не прислал reasoning_content). */
export function extractThink(content: string, reasoning: string): { content: string; reasoning: string } {
  if (!content || !content.includes('<think>')) return { content, reasoning };
  const splitter = new ThinkSplitter();
  const first = splitter.push(content);
  const tail = splitter.flush();
  return {
    content: first.content + tail.content,
    reasoning: reasoning + first.reasoning + tail.reasoning,
  };
}

function parseToolArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('аргументы инструмента должны быть JSON-объектом');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Агентный цикл: модель → tool_calls → (подтверждение и выполнение в executeTool) →
 * tool-сообщения модели → … до текстового ответа или лимита шагов.
 */
export async function runAgentLoop(
  initialMessages: LlmMessage[],
  deps: AgentDeps,
  opts: { maxSteps?: number } = {},
): Promise<AgentRunResult> {
  const maxSteps = opts.maxSteps && opts.maxSteps > 0 ? opts.maxSteps : 12;
  const messages: LlmMessage[] = [...initialMessages];
  // Текст всех раундов копится целиком: живой рендер в UI тоже аппендится по
  // раундам, и финал не должен терять сказанное текстом до tool_calls.
  let allContent = '';
  let allReasoning = '';

  for (let step = 0; step < maxSteps; step += 1) {
    if (deps.isAborted()) throw abortError();
    let finalRaw: ChatFinalResult;
    try {
      finalRaw = await deps.streamChat(messages, (d) => deps.onDelta?.(d));
    } catch (err) {
      if (deps.isAborted()) throw abortError();
      const partial = (err as { partial?: StreamPartial } | null)?.partial;
      if (partial && (partial.content || partial.reasoning)) {
        throw new StreamInterruptedError(partial);
      }
      throw err;
    }
    if (deps.isAborted()) throw abortError();
    const cleaned = extractThink(finalRaw.content || '', finalRaw.reasoning || '');
    allContent += cleaned.content;
    allReasoning += cleaned.reasoning;

    if (finalRaw.finishReason === 'stall') {
      // Частичные tool_calls в таком финале не исполняем (аргументы могут
      // быть недостримлены): отдаём текст как есть, UI предложит продолжить.
      return { messages, content: allContent, reasoning: allReasoning, steps: step + 1, incomplete: true };
    }

    const toolCalls = finalRaw.toolCalls || [];
    const assistant: LlmMessage = {
      role: 'assistant',
      content: cleaned.content ? cleaned.content : null,
      reasoning_content: cleaned.reasoning || undefined,
    };
    if (toolCalls.length > 0) assistant.tool_calls = toolCalls;
    messages.push(assistant);

    if (toolCalls.length === 0) {
      return { messages, content: allContent, reasoning: allReasoning, steps: step + 1 };
    }

    for (const call of toolCalls) {
      if (deps.isAborted()) throw abortError();
      let resultText: string;
      let args: Record<string, unknown>;
      try {
        args = parseToolArgs(call.function.arguments);
      } catch (err) {
        resultText = JSON.stringify({
          error: `Невалидные аргументы инструмента ${call.function.name}: ${err instanceof Error ? err.message : String(err)}`,
        });
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: resultText,
        });
        continue;
      }
      try {
        resultText = await deps.executeTool(call.function.name, args, call);
      } catch (err) {
        if (deps.isAborted()) throw abortError();
        resultText = JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        });
      }
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content: truncateChars(resultText, MAX_TOOL_RESULT_CHARS),
      });
    }
  }

  return {
    messages,
    content: allContent,
    reasoning: allReasoning,
    steps: maxSteps,
    notice: `Достигнут лимит шагов агента (${maxSteps}). Продолжи следующим сообщением — контекст уже собран.`,
  };
}

/**
 * Живой аккумулятор стрима для UI: применяет SSE-чанки из main-процесса,
 * отделяет <think> от текста и копит чистые content/reasoning для рендера.
 */
export class LiveAccumulator {
  private state: StreamAccumulatorState = newStreamAccumulator();
  private splitter = new ThinkSplitter();
  private cleanContent = '';
  private cleanReasoning = '';

  get content(): string {
    return this.cleanContent;
  }

  get reasoning(): string {
    return this.cleanReasoning;
  }

  applyChunk(chunk: unknown): DeltaInfo {
    const applied = applyStreamChunk(this.state, chunk);
    const split = this.splitter.push(applied.deltaContent);
    const content = split.content;
    const reasoning = applied.deltaReasoning + split.reasoning;
    this.cleanContent += content;
    this.cleanReasoning += reasoning;
    return { content, reasoning };
  }

  finish(finalRaw: ChatFinalResult): ChatFinalResult {
    const tail = this.splitter.flush();
    this.cleanContent += tail.content;
    this.cleanReasoning += tail.reasoning;
    // Если main прислал reasoning_content отдельно — не теряем его и не двоим:
    const rawReasoning = finalRaw.reasoning || '';
    let reasoning = this.cleanReasoning;
    if (rawReasoning && !reasoning.includes(rawReasoning)) {
      reasoning = reasoning ? `${reasoning}${rawReasoning}` : rawReasoning;
    }
    // toolCalls берём из финала main (там тот же аккумулятор), content — наш чистый.
    const content = this.cleanContent || extractThink(finalRaw.content || '', '').content;
    reasoning = reasoning || extractThink(finalRaw.content || '', '').reasoning;
    return {
      content,
      reasoning,
      toolCalls: finalRaw.toolCalls?.length ? finalRaw.toolCalls : accumulatedToolCalls(this.state),
      finishReason: finalRaw.finishReason,
    };
  }
}
