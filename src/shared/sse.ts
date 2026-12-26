import type { ToolCall } from './types';

/**
 * Парсер SSE для OpenAI-совместимого стрима провайдеров шлюза.
 * Буфер строк может разрезаться между сетевыми чанками в любом месте.
 */
export class SseParser {
  private buffer = '';

  /** Принимает кусок текста, возвращает распарсенные JSON-события data: */
  push(text: string): unknown[] {
    this.buffer += text;
    const events: unknown[] = [];
    // Разделитель событий — пустая строка; встречаются и LF, и CRLF.
    let match = /\r?\n\r?\n/.exec(this.buffer);
    while (match) {
      const block = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const parsed = parseSseBlock(block);
      if (parsed !== null) events.push(parsed);
      match = /\r?\n\r?\n/.exec(this.buffer);
    }
    return events;
  }

  flush(): unknown[] {
    if (!this.buffer.trim()) {
      this.buffer = '';
      return [];
    }
    const block = this.buffer;
    this.buffer = '';
    const parsed = parseSseBlock(block);
    return parsed === null ? [] : [parsed];
  }
}

export function parseSseBlock(block: string): unknown | null {
  const dataLines: string[] = [];
  for (const rawLine of block.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  if (dataLines.length === 0) return null;
  const data = dataLines.join('\n');
  if (data === '[DONE]' || data === '') return null;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

export interface StreamAccumulatorState {
  content: string;
  reasoning: string;
  /** index -> собираемый tool call */
  toolCalls: Map<number, { id: string; name: string; arguments: string }>;
  finishReason: string | null;
  usage: unknown;
  error: string | null;
}

export function newStreamAccumulator(): StreamAccumulatorState {
  return { content: '', reasoning: '', toolCalls: new Map(), finishReason: null, usage: null, error: null };
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

/**
 * Применяет один JSON-чанк стрима к аккумулятору и возвращает приросты
 * текста/reasoning для живого рендера.
 */
export function applyStreamChunk(
  state: StreamAccumulatorState,
  chunk: unknown,
): { deltaContent: string; deltaReasoning: string } {
  let deltaContent = '';
  let deltaReasoning = '';
  if (!chunk || typeof chunk !== 'object') return { deltaContent, deltaReasoning };
  const root = chunk as Record<string, unknown>;
  const errObj = root.error;
  if (!state.error) {
    if (errObj && typeof errObj === 'object') {
      const msg = (errObj as Record<string, unknown>).message;
      if (typeof msg === 'string' && msg) state.error = msg;
    } else if (typeof errObj === 'string' && errObj) {
      state.error = errObj;
    }
  }
  if (root.usage && typeof root.usage === 'object') state.usage = root.usage;
  const choices = Array.isArray(root.choices) ? (root.choices as Record<string, unknown>[]) : [];
  for (const choice of choices) {
    if (typeof choice.finish_reason === 'string') state.finishReason = choice.finish_reason;
    const delta = (choice.delta && typeof choice.delta === 'object'
      ? (choice.delta as Record<string, unknown>)
      : choice.message && typeof choice.message === 'object'
        ? (choice.message as Record<string, unknown>)
        : {}) as Record<string, unknown>;

    const contentText = textFromContent(delta.content);
    if (contentText) {
      state.content += contentText;
      deltaContent += contentText;
    }
    const reasoningText = [
      delta.reasoning_content,
      delta.reasoning,
      delta.thinking,
    ]
      .filter((v): v is string => typeof v === 'string')
      .join('');
    if (reasoningText) {
      state.reasoning += reasoningText;
      deltaReasoning += reasoningText;
    }

    const rawToolCalls = Array.isArray(delta.tool_calls) ? (delta.tool_calls as Record<string, unknown>[]) : [];
    rawToolCalls.forEach((tc, position) => {
      const index = typeof tc.index === 'number' ? tc.index : position;
      const fn = (tc.function && typeof tc.function === 'object'
        ? (tc.function as Record<string, unknown>)
        : {}) as Record<string, unknown>;
      const current = state.toolCalls.get(index) || { id: '', name: '', arguments: '' };
      if (typeof tc.id === 'string' && tc.id) current.id = tc.id;
      if (typeof fn.name === 'string' && fn.name && !current.name) current.name = fn.name;
      if (typeof fn.arguments === 'string') current.arguments += fn.arguments;
      state.toolCalls.set(index, current);
    });
  }
  return { deltaContent, deltaReasoning };
}

export function accumulatedToolCalls(state: StreamAccumulatorState): ToolCall[] {
  return [...state.toolCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, tc]) => tc.name)
    .map(([, tc]) => ({
      id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
      type: 'function' as const,
      function: { name: tc.name, arguments: tc.arguments || '{}' },
    }));
}

/**
 * Некоторые провайдеры кладут рассуждения прямо в content тегами <think>.
 * Сплиттер корректно обрабатывает теги, разрезанные между дельтами.
 */
export class ThinkSplitter {
  private inThink = false;
  private pending = '';

  push(text: string): { content: string; reasoning: string } {
    letbuf: {
      // метка не используется, нужна читаемость блока ниже
    }
    let content = '';
    let reasoning = '';
    letrest: {
      // no-op
    }
    let rest = this.pending + text;
    this.pending = '';
    while (rest.length > 0) {
      if (!this.inThink) {
        const open = rest.indexOf('<think>');
        if (open >= 0) {
          content += rest.slice(0, open);
          rest = rest.slice(open + '<think>'.length);
          this.inThink = true;
        } else {
          const partial = trailingPartial(rest, '<think>');
          content += rest.slice(0, rest.length - partial.length);
          this.pending = partial;
          rest = '';
        }
      } else {
        const close = rest.indexOf('</think>');
        if (close >= 0) {
          reasoning += rest.slice(0, close);
          rest = rest.slice(close + '</think>'.length);
          this.inThink = false;
        } else {
          const partial = trailingPartial(rest, '</think>');
          reasoning += rest.slice(0, rest.length - partial.length);
          this.pending = partial;
          rest = '';
        }
      }
    }
    return { content, reasoning };
  }

  /** В конце стрима остаток (если тег так и не закрылся) — в reasoning при inThink. */
  flush(): { content: string; reasoning: string } {
    const rest = this.pending;
    this.pending = '';
    if (!rest) return { content: '', reasoning: '' };
    return this.inThink ? { content: '', reasoning: rest } : { content: rest, reasoning: '' };
  }
}

function trailingPartial(text: string, marker: string): string {
  const max = Math.min(text.length, marker.length - 1);
  for (let len = max; len > 0; len -= 1) {
    if (text.endsWith(marker.slice(0, len))) return text.slice(text.length - len);
  }
  return '';
}
