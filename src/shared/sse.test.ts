import { describe, expect, it } from 'vitest';
import {
  SseParser,
  ThinkSplitter,
  accumulatedToolCalls,
  applyStreamChunk,
  newStreamAccumulator,
} from './sse';

describe('SseParser', () => {
  it('парсит события, разрезанные между сетевыми чанками', () => {
    const parser = new SseParser();
    const first = parser.push('data: {"a":1}\n\ndata: {"b"');
    expect(first).toEqual([{ a: 1 }]);
    const second = parser.push(':2}\n\ndata: [DONE]\n\n');
    expect(second).toEqual([{ b: 2 }]);
    expect(parser.flush()).toEqual([]);
  });

  it('игнорирует не-JSON и служебные строки', () => {
    const parser = new SseParser();
    const events = parser.push(': ping\n\ndata: not-json\n\ndata: {"ok":true}\r\n\r\n');
    expect(events).toEqual([{ ok: true }]);
  });
});

describe('applyStreamChunk + tool calls', () => {
  it('собирает content, reasoning_content и фрагменты tool_calls', () => {
    const state = newStreamAccumulator();
    applyStreamChunk(state, {
      choices: [{ delta: { reasoning_content: 'думаю ', content: 'привет' } }],
    });
    applyStreamChunk(state, {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', function: { name: 'write_file', arguments: '{"pa' } },
            ],
          },
        },
      ],
    });
    applyStreamChunk(state, {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"x.txt"}' } }] },
          finish_reason: 'tool_calls',
        },
      ],
    });
    expect(state.content).toBe('привет');
    expect(state.reasoning).toBe('думаю ');
    expect(state.finishReason).toBe('tool_calls');
    const calls = accumulatedToolCalls(state);
    expect(calls).toHaveLength(1);
    expect(calls[0].id).toBe('call_1');
    expect(calls[0].function.name).toBe('write_file');
    expect(JSON.parse(calls[0].function.arguments)).toEqual({ path: 'x.txt' });
  });

  it('понимает delta.reasoning и массивные content-части', () => {
    const state = newStreamAccumulator();
    applyStreamChunk(state, {
      choices: [{ delta: { reasoning: 'r1', content: [{ type: 'text', text: 'hi' }] } }],
    });
    expect(state.reasoning).toBe('r1');
    expect(state.content).toBe('hi');
  });
});

describe('ThinkSplitter', () => {
  it('отделяет think, даже если тег разрезан между дельтами', () => {
    const splitter = new ThinkSplitter();
    const parts = ['до <thi', 'nk>секрет', '</thi', 'nk>после'];
    let content = '';
    let reasoning = '';
    for (const part of parts) {
      const out = splitter.push(part);
      content += out.content;
      reasoning += out.reasoning;
    }
    const tail = splitter.flush();
    content += tail.content;
    reasoning += tail.reasoning;
    expect(content).toBe('до после');
    expect(reasoning).toBe('секрет');
  });

  it('незакрытый think стримится в reasoning уже в push, flush не двоит', () => {
    const splitter = new ThinkSplitter();
    const pushed = splitter.push('<think>abc');
    expect(pushed.reasoning).toBe('abc');
    expect(pushed.content).toBe('');
    const tail = splitter.flush();
    expect(tail.reasoning).toBe('');
    expect(tail.content).toBe('');
  });
});

describe('applyStreamChunk: error payload', () => {
  it('error-объект в стриме записывается в state.error', () => {
    const state = newStreamAccumulator();
    applyStreamChunk(state, { error: { message: 'Не удалось получить ответ ни от одного провайдера (502)' } });
    expect(state.error).toContain('502');
  });

  it('обычный чанк error не ставит', () => {
    const state = newStreamAccumulator();
    applyStreamChunk(state, { choices: [{ delta: { content: 'hi' } }] });
    expect(state.error).toBeNull();
    expect(state.content).toBe('hi');
  });
});
