import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApiClient,
  FALLBACK_BASE,
  PRIMARY_BASE,
  candidateBases,
} from './net';

describe('candidateBases', () => {
  it('auto без сохранённого: primary затем fallback', () => {
    expect(candidateBases({})).toEqual([PRIMARY_BASE, FALLBACK_BASE]);
  });

  it('auto с сохранённым fallback: fallback первым', () => {
    expect(candidateBases({ preferredBase: FALLBACK_BASE })).toEqual([FALLBACK_BASE, PRIMARY_BASE]);
  });

  it('режим primary/fallback фиксирует порядок', () => {
    expect(candidateBases({ apiMode: 'primary', preferredBase: FALLBACK_BASE })[0]).toBe(PRIMARY_BASE);
    expect(candidateBases({ apiMode: 'fallback', preferredBase: PRIMARY_BASE })[0]).toBe(FALLBACK_BASE);
  });

  it('customBase (env/тесты) отключает fallback полностью', () => {
    expect(candidateBases({ customBase: 'http://127.0.0.1:9/' })).toEqual(['http://127.0.0.1:9']);
  });
});

let server: http.Server;
let baseUrl = '';
let lastChatBody: Record<string, unknown> | null = null;
let lastChatHeaders: http.IncomingHttpHeaders | null = null;
let chatMode: 'ok' | 'flaky' | 'partial' | 'pinghang' | 'silent' | 'pingstall' | 'emptyevents' | 'truncated' | 'roleping' | 'holdopen' | 'hang' | 'segmented' | 'segmentretry' = 'ok';
let chatAttempts = 0;
let segmentRequests = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url || '';
    if (req.method === 'GET' && url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/v1/chat/segment')) {
      segmentRequests += 1;
      const u = new URL(url, 'http://127.0.0.1');
      const part = Number(u.searchParams.get('part'));
      if (chatMode === 'segmentretry' && segmentRequests === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'temporary' } }));
        return;
      }
      if ((chatMode === 'segmented' || chatMode === 'segmentretry') && part === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'вторая часть ответа' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'no segment' } }));
      return;
    }
    if (req.method === 'POST' && url === '/api/agent/device') {
      let body = '';
      req.on('data', (c) => (body += String(c)));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 'ABCD-EFGH',
            user_code: 'ABCD-EFGH',
            device_code: 'device-secret',
            expires_in: 600,
            interval: 2,
          }),
        );
      });
      return;
    }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        lastChatBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        lastChatHeaders = req.headers;
        chatAttempts += 1;
        if (chatMode === 'flaky' && chatAttempts === 1) {
          req.socket.destroy();
          return;
        }
        if (chatMode === 'hang') {
          // Сервер принял запрос и молчит вечно (даже без заголовков):
          // мёртвый маршрут глазами клиента.
          return;
        }
        if (chatMode === 'partial') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'частичный ответ' } }] })}\n\n`);
          setTimeout(() => res.socket?.destroy(), 25);
          return;
        }
        if (chatMode === 'silent') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          return;
        }
        if (chatMode === 'pingstall' || chatMode === 'emptyevents') {
          // Контент пошёл, затем поток живёт (пингы / пустые события), но
          // нового контента нет — сторож прогресса должен оборвать.
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(': connected\n\n');
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'начало ответа' } }] })}\n\n`);
          const keep = setInterval(() => {
            try {
              if (chatMode === 'pingstall') res.write(': ping\n\n');
              else res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: null }] })}\n\n`);
            } catch {
              clearInterval(keep);
            }
          }, 25);
          req.on('close', () => clearInterval(keep));
          return;
        }
        if (chatMode === 'truncated') {
          // Контент и чистый EOF без finish_reason и без [DONE].
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'начало ответа' } }] })}\n\n`);
          res.end();
          return;
        }
        if (chatMode === 'segmented' || chatMode === 'segmentretry') {
          // Как шлюз на длинном ответе: первый сегмент + служебный маркер
          // следующего сегмента, без finish/[DONE]; остаток — отдельным GET.
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'первая часть ' }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ '703070_xfer': 'mockseg1234567890abcdef:1:2' })}\n\n`);
          res.end();
          return;
        }
        if (chatMode === 'holdopen') {
          // Полный ответ + finish + [DONE], но сокет НЕ закрывается: шлются
          // только :ping. Клиент обязан финализироваться по [DONE], а не
          // висеть в «СТРИМИНГ…» до сторожей.
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(': connected\n\n');
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'готовый ответ' }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          const ping = setInterval(() => {
            try {
              res.write(': ping\n\n');
            } catch {
              clearInterval(ping);
            }
          }, 25);
          req.on('close', () => clearInterval(ping));
          return;
        }
        if (chatMode === 'roleping') {
          // Провайдер прислал пустой role-чанк и замолчал; канал живёт пингами.
          // Раньше: первый чанк снимал дедлайн первого токена, сторож
          // прогресса не был вооружён — вечный СТРИМИНГ. Теперь: сторож
          // прогресса вооружён с первого события и обрывает молчание.
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(': connected\n\n');
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
          const ping = setInterval(() => {
            try {
              res.write(': ping\n\n');
            } catch {
              clearInterval(ping);
            }
          }, 25);
          req.on('close', () => clearInterval(ping));
          return;
        }
        if (chatMode === 'pinghang') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(': connected\n\n');
          const ping = setInterval(() => {
            try {
              res.write(': ping\n\n');
            } catch {
              clearInterval(ping);
            }
          }, 30);
          req.on('close', () => clearInterval(ping));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const events = [
          { choices: [{ delta: { reasoning_content: 'plan ', content: '<think>inner ' } }] },
          {
            choices: [
              {
                delta: {
                  content: '</think>answer',
                  tool_calls: [
                    { index: 0, id: 'call_9', function: { name: 'read_file', arguments: '{"pa' } },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [
              {
                delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] },
                finish_reason: 'tool_calls',
              },
            ],
          },
        ];
        for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'nf' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('ApiClient против локального мока', () => {
  it('health работает', async () => {
    const client = new ApiClient({ customBase: baseUrl, userAgent: 'test/0' });
    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(health.base).toBe(baseUrl);
  });

  it('deviceStart собирает verification_url от выбранного хоста', async () => {
    const client = new ApiClient({ customBase: baseUrl, userAgent: 'test/0' });
    const start = await client.deviceStart('linux desktop 0.1.0');
    expect(start.userCode).toBe('ABCD-EFGH');
    expect(start.deviceCode).toBe('device-secret');
    expect(start.verificationUrl).toBe(`${baseUrl}/agent?code=ABCD-EFGH`);
  });

  it('chatStream: stream=true, model auto, tools, сборка tool_calls из дельт', async () => {
    const client = new ApiClient({ customBase: baseUrl, userAgent: 'test/0' });
    const seen: unknown[] = [];
    const final = await client.chatStream({
      messages: [{ role: 'user', content: 'hi' }],
      apiKey: 'sk-703070-test',
      onChunk: (chunk) => seen.push(chunk),
    });
    expect(seen.length).toBe(3);
    expect(final.content).toContain('answer');
    expect(final.reasoning).toBe('plan ');
    expect(final.finishReason).toBe('tool_calls');
    expect(final.toolCalls).toHaveLength(1);
    expect(final.toolCalls[0].function.name).toBe('read_file');
    expect(JSON.parse(final.toolCalls[0].function.arguments)).toEqual({ path: 'a.txt' });

    expect(lastChatBody).not.toBeNull();
    expect(lastChatBody!.model).toBe('auto');
    expect(lastChatBody!.stream).toBe(true);
    const tools = lastChatBody!.tools as Record<string, unknown>[];
    expect(Array.isArray(tools)).toBe(true);
    expect(tools[0].type).toBe('function');
    expect((tools[0].function as Record<string, unknown>).name).toBeTruthy();
  });

  it('мёртвый customBase — понятная ошибка без fallback на прод', async () => {
    const client = new ApiClient({ customBase: 'http://127.0.0.1:1', userAgent: 'test/0' });
    await expect(client.deviceStart('test')).rejects.toThrow(/127\.0\.0\.1:1/);
  });

  it('chatStream: обрыв до первого чанка — повтор на следующем круге тем же хостом', async () => {
    chatMode = 'flaky';
    chatAttempts = 0;
    try {
      const client = new ApiClient({ customBase: baseUrl, userAgent: 'test/0' });
      const statuses: string[] = [];
      const final = await client.chatStream({
        messages: [{ role: 'user', content: 'hi' }],
        onChunk: () => undefined,
        onStatus: (m) => statuses.push(m),
      });
      expect(final.content).toContain('answer');
      expect(chatAttempts).toBe(2);
      expect(statuses.some((s) => s.includes('Попытка'))).toBe(true);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: обрыв посреди стрима не повторяется, partial содержит полученный текст', async () => {
    chatMode = 'partial';
    chatAttempts = 0;
    try {
      const client = new ApiClient({ customBase: baseUrl, userAgent: 'test/0' });
      let caught: unknown = null;
      try {
        await client.chatStream({
          messages: [{ role: 'user', content: 'hi' }],
          onChunk: () => undefined,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).not.toBeNull();
      const partial = (caught as { partial?: { content: string } }).partial;
      expect(partial?.content).toContain('частичный');
      expect(chatAttempts).toBe(1);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: одни лишь :ping без токенов — таймаут первого события и повтор', async () => {
    chatMode = 'pinghang';
    chatAttempts = 0;
    try {
      const client = new ApiClient({
        customBase: baseUrl,
        userAgent: 'test/0',
        firstTokenTimeoutMs: 300,
        livenessTimeoutMs: 300,
      });
      const statuses: string[] = [];
      const started = Date.now();
      await expect(
        client.chatStream({
          messages: [{ role: 'user', content: 'hi' }],
          onChunk: () => undefined,
          onStatus: (m) => statuses.push(m),
        }),
      ).rejects.toThrow(/таймаут/i);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(chatAttempts).toBe(2);
      expect(statuses.some((s) => s.includes('Попытка 2'))).toBe(true);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: тишина вообще без байт — liveness-таймаут и повтор', async () => {
    chatMode = 'silent';
    chatAttempts = 0;
    try {
      const client = new ApiClient({
        customBase: baseUrl,
        userAgent: 'test/0',
        firstTokenTimeoutMs: 5000,
        livenessTimeoutMs: 300,
      });
      const started = Date.now();
      await expect(
        client.chatStream({
          messages: [{ role: 'user', content: 'hi' }],
          onChunk: () => undefined,
        }),
      ).rejects.toThrow(/таймаут/i);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(chatAttempts).toBe(2);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: пинги сыплются, а контент встал — сторож прогресса обрывает с partial', async () => {
    chatMode = 'pingstall';
    chatAttempts = 0;
    try {
      const client = new ApiClient({
        customBase: baseUrl,
        userAgent: 'test/0',
        firstTokenTimeoutMs: 5000,
        livenessTimeoutMs: 60000,
        idleTimeoutMs: 300,
      });
      let caught: unknown = null;
      const started = Date.now();
      try {
        await client.chatStream({ messages: [{ role: 'user', content: 'hi' }], onChunk: () => undefined });
      } catch (err) {
        caught = err;
      }
      expect(Date.now() - started).toBeLessThan(5000);
      expect(caught).not.toBeNull();
      const partial = (caught as { partial?: { content: string } }).partial;
      expect(partial?.content).toContain('начало ответа');
      // sawChunk=true -> без повторов
      expect(chatAttempts).toBe(1);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: пустые события без контента не греют сторож прогресса', async () => {
    chatMode = 'emptyevents';
    chatAttempts = 0;
    try {
      const client = new ApiClient({
        customBase: baseUrl,
        userAgent: 'test/0',
        firstTokenTimeoutMs: 5000,
        livenessTimeoutMs: 60000,
        idleTimeoutMs: 300,
      });
      let caught: unknown = null;
      const started = Date.now();
      try {
        await client.chatStream({ messages: [{ role: 'user', content: 'hi' }], onChunk: () => undefined });
      } catch (err) {
        caught = err;
      }
      expect(Date.now() - started).toBeLessThan(5000);
      expect(caught).not.toBeNull();
      const partial = (caught as { partial?: { content: string } }).partial;
      expect(partial?.content).toContain('начало ответа');
      expect(chatAttempts).toBe(1);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: чистый EOF без финала — ошибка обрыва с partial, не «готовый» ответ', async () => {
    chatMode = 'truncated';
    chatAttempts = 0;
    try {
      const client = new ApiClient({ customBase: baseUrl, userAgent: 'test/0' });
      let caught: unknown = null;
      try {
        await client.chatStream({ messages: [{ role: 'user', content: 'hi' }], onChunk: () => undefined });
      } catch (err) {
        caught = err;
      }
      expect(caught).not.toBeNull();
      expect(String((caught as Error).message)).toMatch(/оборвался/i);
      const partial = (caught as { partial?: { content: string } }).partial;
      expect(partial?.content).toContain('начало ответа');
      expect(chatAttempts).toBe(1);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: пустой первый чанк и тишина дальше — сторож прогресса обрывает, идёт повтор', async () => {
    chatMode = 'roleping';
    chatAttempts = 0;
    try {
      const client = new ApiClient({
        customBase: baseUrl,
        userAgent: 'test/0',
        firstTokenTimeoutMs: 60000,
        livenessTimeoutMs: 60000,
        idleTimeoutMs: 300,
      });
      const started = Date.now();
      await expect(
        client.chatStream({ messages: [{ role: 'user', content: 'hi' }], onChunk: () => undefined }),
      ).rejects.toBeTruthy();
      expect(Date.now() - started).toBeLessThan(5000);
      // прогресса не было — повтор на следующем круге уместен
      expect(chatAttempts).toBe(2);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: [DONE] пришёл, но сокет открыт — финализация сразу, без ожидания EOF', async () => {
    chatMode = 'holdopen';
    chatAttempts = 0;
    try {
      const client = new ApiClient({ customBase: baseUrl, userAgent: 'test/0' });
      const started = Date.now();
      const final = await client.chatStream({
        messages: [{ role: 'user', content: 'hi' }],
        onChunk: () => undefined,
      });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(final.content).toContain('готовый ответ');
      expect(final.finishReason).toBe('stop');
      expect(chatAttempts).toBe(1);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: контент пошёл и поток замер (только :ping) — stall-complete завершает частично, без ошибки', async () => {
    chatMode = 'pingstall';
    chatAttempts = 0;
    try {
      const client = new ApiClient({
        customBase: baseUrl,
        userAgent: 'test/0',
        firstTokenTimeoutMs: 5000,
        livenessTimeoutMs: 60000,
        idleTimeoutMs: 60000,
        stallCompleteMs: 400,
      });
      const started = Date.now();
      const final = await client.chatStream({
        messages: [{ role: 'user', content: 'hi' }],
        onChunk: () => undefined,
      });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(final.content).toContain('начало ответа');
      expect(final.finishReason).toBe('stall');
      expect(chatAttempts).toBe(1);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: мёртвый маршрут до заголовков — бюджет без прогресса останавливает повторы', async () => {
    chatMode = 'hang';
    chatAttempts = 0;
    try {
      const client = new ApiClient({
        customBase: baseUrl,
        userAgent: 'test/0',
        firstTokenTimeoutMs: 60000,
        livenessTimeoutMs: 300,
        idleTimeoutMs: 60000,
        stallCompleteMs: 400,
        noProgressBudgetMs: 450,
      });
      const started = Date.now();
      await expect(
        client.chatStream({ messages: [{ role: 'user', content: 'hi' }], onChunk: () => undefined }),
      ).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(8000);
      // Вторая попытка даже не стартует: бюджет исчерпан за первую.
      expect(chatAttempts).toBe(1);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
    }
  });

  it('chatStream: сегментированный ответ шлюза собирается прозрачно (X-703070-Segment)', async () => {
    chatMode = 'segmented';
    chatAttempts = 0;
    segmentRequests = 0;
    lastChatHeaders = null;
    try {
      const client = new ApiClient({ customBase: baseUrl, userAgent: 'test/0' });
      const final = await client.chatStream({
        messages: [{ role: 'user', content: 'hi' }],
        onChunk: () => undefined,
      });
      expect(lastChatHeaders?.['x-703070-segment']).toBe('1');
      expect(final.content).toBe('первая часть вторая часть ответа');
      expect(final.finishReason).toBe('stop');
      expect(segmentRequests).toBe(1);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
      segmentRequests = 0;
    }
  });

  it('chatStream: сегмент с временной ошибкой 503 повторяется клиентом', async () => {
    chatMode = 'segmentretry';
    chatAttempts = 0;
    segmentRequests = 0;
    try {
      const client = new ApiClient({ customBase: baseUrl, userAgent: 'test/0' });
      const started = Date.now();
      const final = await client.chatStream({
        messages: [{ role: 'user', content: 'hi' }],
        onChunk: () => undefined,
      });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(final.content).toBe('первая часть вторая часть ответа');
      expect(final.finishReason).toBe('stop');
      expect(segmentRequests).toBe(2);
    } finally {
      chatMode = 'ok';
      chatAttempts = 0;
      segmentRequests = 0;
    }
  });

  it('chatStream: синхронный сбой создания запроса не роняет процесс (TDZ-регрессия)', async () => {
    const client = new ApiClient({
      customBase: baseUrl,
      userAgent: undefined as unknown as string,
      firstTokenTimeoutMs: 300,
      livenessTimeoutMs: 300,
    });
    await expect(
      client.chatStream({ messages: [{ role: 'user', content: 'hi' }], onChunk: () => undefined }),
    ).rejects.toBeTruthy();
    // ждём, чтобы выстрелили бы любые недоснятые таймеры — процесс должен жить
    await new Promise((r) => setTimeout(r, 700));
  });
});
