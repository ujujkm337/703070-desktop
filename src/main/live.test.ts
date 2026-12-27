import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { ApiClient } from './net';
import type { LlmMessage } from '../shared/types';

/**
 * Живая проверка шлюза api.703070.xyz (не мок): сегментированный длинный ответ
 * и tool_calls через сегменты. По умолчанию пропускается; запуск:
 *   LIVE_GATEWAY=1 GATEWAY_KEY=<ключ> npx vitest run src/main/live.test.ts
 */
const live = process.env.LIVE_GATEWAY === '1';

describe.skipIf(!live)('live gateway', () => {
  const key = process.env.GATEWAY_KEY
    || (() => {
      try { return fs.readFileSync('/root/.config/703070-agent/gateway.key', 'utf8').trim(); } catch { return ''; }
    })();

  it('длинный ответ собирается из сегментов (многочастный SSE)', async () => {
    const segLogs: string[] = [];
    const client = new ApiClient({
      customBase: 'https://api.703070.xyz',
      userAgent: 'live-test/1',
      onDebug: (l) => { if (l.includes('stream: сегмент')) segLogs.push(l); },
    });
    const messages: LlmMessage[] = [
      { role: 'user', content: 'Напиши 450 слов про океан. Ответь обычным текстом, не используй инструменты.' },
    ];
    const final = await client.chatStream({ messages, apiKey: key || undefined, onChunk: () => {} });
    expect(segLogs.length).toBeGreaterThan(0);
    expect(final.content.length).toBeGreaterThan(1500);
    expect(final.finishReason).toBe('stop');
  }, 120_000);

  it('tool_calls переживают сегментацию', async () => {
    const client = new ApiClient({ customBase: 'https://api.703070.xyz', userAgent: 'live-test/1' });
    const messages: LlmMessage[] = [
      { role: 'user', content: 'Прочитай файл package.json из проекта. Вызови инструмент read_file.' },
    ];
    const final = await client.chatStream({ messages, apiKey: key || undefined, onChunk: () => {} });
    expect(final.toolCalls.length).toBeGreaterThan(0);
    expect(final.toolCalls[0].function.name).toBe('read_file');
    expect(() => JSON.parse(final.toolCalls[0].function.arguments)).not.toThrow();
  }, 120_000);
});
