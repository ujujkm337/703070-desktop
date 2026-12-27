import { describe, expect, it, vi } from 'vitest';
import { LiveAccumulator, StreamInterruptedError, runAgentLoop, type AgentDeps } from './agent';
import type { ChatFinalResult, LlmMessage, ToolCall } from '../shared/types';

function call(name: string, args: unknown, id = 'call_1'): ToolCall {
  return {
    id,
    type: 'function',
    function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  };
}

describe('runAgentLoop', () => {
  it('write_file проходит через executeTool (там подтверждение), затем финальный ответ', async () => {
    const executed: string[] = [];
    let step = 0;
    const deps: AgentDeps = {
      isAborted: () => false,
      streamChat: async (_messages, onDelta) => {
        step += 1;
        if (step === 1) {
          onDelta({ content: '<think>планирую запись</think>', reasoning: '' });
          const final: ChatFinalResult = {
            content: '<think>планирую запись</think>',
            reasoning: '',
            toolCalls: [call('write_file', { path: 'a.txt', content: 'hi' })],
            finishReason: 'tool_calls',
          };
          return final;
        }
        return { content: 'Готово, файл записан.', reasoning: '', toolCalls: [], finishReason: 'stop' };
      },
      executeTool: async (name, args) => {
        executed.push(name);
        expect(args).toEqual({ path: 'a.txt', content: 'hi' });
        return JSON.stringify({ ok: true, path: 'a.txt' });
      },
    };
    const result = await runAgentLoop(
      [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'создай a.txt' },
      ],
      deps,
    );
    expect(executed).toEqual(['write_file']);
    expect(result.content).toBe('Готово, файл записан.');
    const roles = result.messages.map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'assistant']);
    const toolMsg = result.messages[3] as LlmMessage;
    expect(toolMsg.tool_call_id).toBe('call_1');
    expect(String(toolMsg.content)).toContain('"ok":true');
    // think не должен попасть в content модели
    expect(String(result.messages[2].content)).not.toContain('<think>');
  });

  it('отклонённая пользователем запись уходит модели как tool-ошибка, цикл продолжается', async () => {
    let step = 0;
    const deps: AgentDeps = {
      isAborted: () => false,
      streamChat: async () => {
        step += 1;
        if (step === 1) {
          return {
            content: '',
            reasoning: '',
            toolCalls: [call('write_file', { path: 'a.txt', content: 'hi' })],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'Понял, не записываю.', reasoning: '', toolCalls: [], finishReason: 'stop' };
      },
      executeTool: async () => JSON.stringify({ error: 'Пользователь отклонил запись файла' }),
    };
    const result = await runAgentLoop([{ role: 'user', content: 'запиши' }], deps);
    expect(result.content).toBe('Понял, не записываю.');
    expect(String(result.messages[2].content)).toContain('отклонил');
  });

  it('невалидные аргументы инструмента не вызывают executeTool', async () => {
    let step = 0;
    const executeTool = vi.fn(async () => '{}');
    const deps: AgentDeps = {
      isAborted: () => false,
      streamChat: async () => {
        step += 1;
        if (step === 1) {
          return {
            content: '',
            reasoning: '',
            toolCalls: [call('read_file', '{bad json')],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop' };
      },
      executeTool,
    };
    const result = await runAgentLoop([{ role: 'user', content: 'читай' }], deps);
    expect(executeTool).not.toHaveBeenCalled();
    expect(result.content).toBe('ok');
    expect(String(result.messages[2].content)).toContain('Невалидные аргументы');
  });

  it('текст раундов с tool_calls не теряется в финальном content', async () => {
    let step = 0;
    const deps: AgentDeps = {
      isAborted: () => false,
      streamChat: async () => {
        step += 1;
        if (step === 1) {
          return {
            content: 'Сначала посмотрю файлы.',
            reasoning: '',
            toolCalls: [call('list_files', {})],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'Вот итог.', reasoning: '', toolCalls: [], finishReason: 'stop' };
      },
      executeTool: async () => '{}',
    };
    const result = await runAgentLoop([{ role: 'user', content: 'сделай' }], deps);
    expect(result.content).toBe('Сначала посмотрю файлы.Вот итог.');
  });

  it('аборт между шагами бросает AbortError', async () => {
    let aborted = false;
    const deps: AgentDeps = {
      isAborted: () => aborted,
      streamChat: async () => {
        aborted = true;
        return {
          content: '',
          reasoning: '',
          toolCalls: [call('list_files', {})],
          finishReason: 'tool_calls',
        };
      },
      executeTool: async () => '{}',
    };
    await expect(runAgentLoop([{ role: 'user', content: 'x' }], deps)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

describe('LiveAccumulator', () => {
  it('чистит think из живого текста и собирает tool_calls', () => {
    const acc = new LiveAccumulator();
    const d1 = acc.applyChunk({ choices: [{ delta: { content: 'a <thi' } }] });
    const d2 = acc.applyChunk({
      choices: [{ delta: { content: 'nk>secret</think>b', reasoning_content: 'r' } }],
    });
    expect(d1.content + d2.content).toBe('a b');
    expect(d2.reasoning).toContain('secret');
    const final = acc.finish({ content: 'a <think>secret</think>b', reasoning: 'r', toolCalls: [], finishReason: 'stop' });
    expect(final.content).toBe('a b');
    expect(final.reasoning).toContain('secret');
  });
});

describe('runAgentLoop: обрыв стрима', () => {
  it('ошибка с partial превращается в StreamInterruptedError с сохранённым текстом', async () => {
    const deps: AgentDeps = {
      isAborted: () => false,
      streamChat: async () => {
        const err = new Error('socket hang up') as Error & {
          partial?: { content: string; reasoning: string };
        };
        err.partial = { content: 'начало ответа', reasoning: '' };
        throw err;
      },
      executeTool: async () => '{}',
    };
    let caught: unknown = null;
    try {
      await runAgentLoop([{ role: 'user', content: 'hi' }], deps);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StreamInterruptedError);
    expect((caught as StreamInterruptedError).partial.content).toBe('начало ответа');
  });

  it('ошибка без partial пробрасывается как есть', async () => {
    const sentinel = new Error('boom');
    const deps: AgentDeps = {
      isAborted: () => false,
      streamChat: async () => {
        throw sentinel;
      },
      executeTool: async () => '{}',
    };
    await expect(runAgentLoop([{ role: 'user', content: 'hi' }], deps)).rejects.toBe(sentinel);
  });
});
