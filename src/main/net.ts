import * as http from 'node:http';
import * as https from 'node:https';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  SseParser,
  accumulatedToolCalls,
  applyStreamChunk,
  newStreamAccumulator,
  type StreamAccumulatorState,
} from '../shared/sse';
import { HttpRequestError, explainNetworkError } from '../shared/errors';
import type { ChatFinalResult, LlmMessage } from '../shared/types';
import { TOOL_DEFINITIONS } from '../shared/tools';

export { PRIMARY_BASE, FALLBACK_BASE, GITHUB_OWNER, GITHUB_REPO } from '../shared/api';
import { FALLBACK_BASE, PRIMARY_BASE } from '../shared/api';

export const CONNECT_TIMEOUT_MS = 8_000;
export const FIRST_TOKEN_TIMEOUT_MS = 180_000; // дедлайн первого настоящего события при живом канале (:ping течёт, токенов нет)
export const LIVENESS_TIMEOUT_MS = 45_000; // ни байта вообще — соединение мертво
export const HEADER_TIMEOUT_MS = FIRST_TOKEN_TIMEOUT_MS; // совместимость со старым именем
export const IDLE_TIMEOUT_MS = 40_000; // пауза без нового контента/response после первого прогресса
export const JSON_TIMEOUT_MS = 20_000;
export const STALL_COMPLETE_MS = 20_000; // тишина после прогресса: завершаем частичный ответ, а не висим
export const NO_PROGRESS_BUDGET_MS = 60_000; // общий бюджет повторов chatStream без единого прогресса
export const MAX_STREAM_MS = 180_000; // жёсткий потолок одного стрима

export type ApiMode = 'auto' | 'primary' | 'fallback';

export interface ApiClientOptions {
  customBase?: string | null;
  preferredBase?: string | null;
  apiMode?: ApiMode;
  userAgent: string;
  firstTokenTimeoutMs?: number;
  livenessTimeoutMs?: number;
  idleTimeoutMs?: number;
  stallCompleteMs?: number;
  noProgressBudgetMs?: number;
  onDebug?: (line: string) => void;
  onPreferredBase?: (base: string) => void;
}

export interface AbortLike {
  aborted: boolean;
  addEventListener: (type: 'abort', listener: () => void) => void;
  removeEventListener: (type: 'abort', listener: () => void) => void;
}

function trimBase(base: string): string {
  return base.replace(/\/+$/, '');
}

/** Порядок хостов: custom (env/тесты) > фиксация режима > сохранённый рабочий > запасной. */
export function candidateBases(opts: {
  customBase?: string | null;
  preferredBase?: string | null;
  apiMode?: ApiMode;
}): string[] {
  const custom = (opts.customBase || '').trim();
  if (custom) return [trimBase(custom)];
  const preferred = opts.preferredBase ? trimBase(opts.preferredBase) : '';
  const both = [PRIMARY_BASE, FALLBACK_BASE];
  let ordered: string[];
  if (opts.apiMode === 'primary') ordered = both;
  else if (opts.apiMode === 'fallback') ordered = [FALLBACK_BASE, PRIMARY_BASE];
  else if (preferred === FALLBACK_BASE) ordered = [FALLBACK_BASE, PRIMARY_BASE];
  else if (preferred === PRIMARY_BASE) ordered = both;
  else if (preferred) ordered = [preferred, ...both.filter((b) => b !== preferred)];
  else ordered = both;
  return [...new Set(ordered)];
}

interface RawTextResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

function networkTimeoutError(base: string, path: string, ms: number): Error {
  const err = new Error(`timeout after ${ms}ms for ${base}${path}`) as Error & { code?: string };
  err.code = 'ETIMEDOUT';
  return err;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function rawRequestText(
  absoluteUrl: string,
  method: string,
  headers: Record<string, string>,
  body: Buffer | null,
  timeoutMs: number,
): Promise<RawTextResult> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(absoluteUrl);
    } catch {
      reject(new Error(`invalid URL: ${absoluteUrl}`));
      return;
    }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port ? Number(u.port) : undefined,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        // HTTP/1.1 (Node https по умолчанию) + приоритет IPv4: на ряде
        // мобильных/RU-маршрутов IPv6 и HTTP/2 подвисают до reset/timeout.
        family: 4,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) {
            req.destroy(new Error('response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(networkTimeoutError(u.origin, u.pathname, timeoutMs));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

export interface JsonCallResult<T = unknown> {
  status: number;
  data: T | null;
  text: string;
  base: string;
}

export interface DeviceStartInfo {
  userCode: string;
  deviceCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
  base: string;
}

export class ApiClient {
  private customBase: string | null;
  private preferredBase: string | null;
  private apiMode: ApiMode;
  private readonly userAgent: string;
  private readonly onPreferredBase?: (base: string) => void;
  private readonly firstTokenTimeoutMs: number;
  private readonly livenessTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly stallCompleteMs: number;
  private readonly noProgressBudgetMs: number;
  private readonly onDebug?: (line: string) => void;

  constructor(opts: ApiClientOptions) {
    this.customBase = opts.customBase ? trimBase(opts.customBase) : null;
    this.preferredBase = opts.preferredBase ? trimBase(opts.preferredBase) : null;
    this.apiMode = opts.apiMode || 'auto';
    this.userAgent = opts.userAgent;
    this.firstTokenTimeoutMs =
      opts.firstTokenTimeoutMs && opts.firstTokenTimeoutMs > 0 ? opts.firstTokenTimeoutMs : FIRST_TOKEN_TIMEOUT_MS;
    this.livenessTimeoutMs =
      opts.livenessTimeoutMs && opts.livenessTimeoutMs > 0 ? opts.livenessTimeoutMs : LIVENESS_TIMEOUT_MS;
    this.idleTimeoutMs =
      opts.idleTimeoutMs && opts.idleTimeoutMs > 0 ? opts.idleTimeoutMs : IDLE_TIMEOUT_MS;
    this.stallCompleteMs =
      opts.stallCompleteMs && opts.stallCompleteMs > 0 ? opts.stallCompleteMs : STALL_COMPLETE_MS;
    this.noProgressBudgetMs =
      opts.noProgressBudgetMs && opts.noProgressBudgetMs > 0 ? opts.noProgressBudgetMs : NO_PROGRESS_BUDGET_MS;
    this.onDebug = opts.onDebug;
    this.onPreferredBase = opts.onPreferredBase;
  }

  private debug(line: string): void {
    try {
      this.onDebug?.(line);
    } catch {
      // ignore
    }
  }

  setPreferredBase(base: string | null): void {
    this.preferredBase = base ? trimBase(base) : null;
  }

  setApiMode(mode: ApiMode): void {
    this.apiMode = mode;
  }

  get bases(): string[] {
    return candidateBases({
      customBase: this.customBase,
      preferredBase: this.preferredBase,
      apiMode: this.apiMode,
    });
  }

  get currentBase(): string {
    return this.bases[0];
  }

  private rememberBase(base: string): void {
    if (this.customBase) return;
    if (base !== this.preferredBase) {
      this.preferredBase = base;
      try {
        this.onPreferredBase?.(base);
      } catch {
        // сохранение — best effort
      }
    }
  }

  private async requestJsonOnce<T = unknown>(
    base: string,
    method: string,
    path: string,
    opts: { token?: string; body?: unknown; timeoutMs?: number } = {},
  ): Promise<JsonCallResult<T>> {
    const bodyBuf = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), 'utf8') : null;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': this.userAgent,
    };
    if (bodyBuf) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(bodyBuf.length);
    }
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const res = await rawRequestText(
      `${trimBase(base)}${path}`,
      method,
      headers,
      bodyBuf,
      opts.timeoutMs || JSON_TIMEOUT_MS,
    );
    let data: T | null = null;
    if (res.text) {
      try {
        data = JSON.parse(res.text) as T;
      } catch {
        data = null;
      }
    }
    return { status: res.status, data, text: res.text, base };
  }

  /**
   * JSON-запрос с fallback на соседний хост только при сетевых ошибках.
   * HTTP-статусы возвращаются вызывающему (401/404 — не сетевая проблема).
   */
  async requestJson<T = unknown>(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown; timeoutMs?: number } = {},
  ): Promise<JsonCallResult<T>> {
    const bases = this.bases;
    let lastErr: unknown = null;
    for (const base of bases) {
      try {
        const res = await this.requestJsonOnce<T>(base, method, path, opts);
        this.rememberBase(base);
        return res;
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(
      `Не удалось связаться с сервером (${bases.join(', ')}). ${explainNetworkError(lastErr)}`,
    );
  }

  async health(): Promise<{ ok: boolean; base: string | null; tried: string[]; error?: string }> {
    const tried: string[] = [];
    let lastErr: unknown = null;
    for (const base of this.bases) {
      tried.push(base);
      try {
        const res = await this.requestJsonOnce(base, 'GET', '/api/health', {
          timeoutMs: CONNECT_TIMEOUT_MS,
        });
        if (res.status === 200) {
          this.rememberBase(base);
          return { ok: true, base, tried };
        }
        lastErr = new HttpRequestError(res.status, res.text);
      } catch (err) {
        lastErr = err;
      }
    }
    return {
      ok: false,
      base: null,
      tried,
      error: lastErr ? explainNetworkError(lastErr) : 'нет ответа от серверов',
    };
  }

  async deviceStart(platform: string): Promise<DeviceStartInfo> {
    const bases = this.bases;
    let lastErr: unknown = null;
    let lastHttp: HttpRequestError | null = null;
    for (const base of bases) {
      try {
        const res = await this.requestJsonOnce<Record<string, unknown>>(
          base,
          'POST',
          '/api/agent/device',
          { body: { platform }, timeoutMs: CONNECT_TIMEOUT_MS },
        );
        if (res.status < 200 || res.status >= 300 || !res.data) {
          lastHttp = new HttpRequestError(res.status, res.text);
          continue;
        }
        const d = res.data;
        const userCode = String(d.user_code || d.code || '');
        const deviceCode = String(d.device_code || d.code || userCode);
        if (!userCode || !deviceCode) {
          lastHttp = new HttpRequestError(res.status, res.text || 'пустой ответ сервера');
          continue;
        }
        this.rememberBase(base);
        const origin = trimBase(base);
        return {
          userCode,
          deviceCode,
          verificationUrl: String(d.verification_url || `${origin}/agent?code=${encodeURIComponent(userCode)}`),
          expiresIn: typeof d.expires_in === 'number' ? d.expires_in : 600,
          interval: typeof d.interval === 'number' && d.interval >= 1 ? d.interval : 2,
          base,
        };
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastHttp && !lastErr) throw lastHttp;
    throw new Error(
      `Не удалось запросить код входа (пробовал ${bases.join(', ')}). ${explainNetworkError(lastErr)}`,
    );
  }

  async devicePoll(base: string, deviceCode: string): Promise<Record<string, unknown>> {
    const res = await this.requestJsonOnce<Record<string, unknown>>(
      base,
      'POST',
      `/api/agent/device/${encodeURIComponent(deviceCode)}/poll`,
      { body: {}, timeoutMs: 15_000 },
    );
    if (!res.data) throw new HttpRequestError(res.status, res.text);
    return res.data;
  }

  async getMe(token: string): Promise<JsonCallResult<Record<string, unknown>>> {
    return this.requestJson('GET', '/api/agent/me', { token, timeoutMs: 15_000 });
  }

  /** Живой Worker на GET /api/agent/key создаёт ключ; поддерживаем и POST (desktop), и GET (совместимость). */
  async getGatewayKey(token: string): Promise<string> {
    const bases = this.bases;
    let lastErr: unknown = null;
    for (const base of bases) {
      try {
        let res = await this.requestJsonOnce<Record<string, unknown>>(base, 'POST', '/api/agent/key', {
          token,
          body: { name: '703070 desktop' },
          timeoutMs: 15_000,
        });
        if (res.status === 404 || res.status === 405) {
          res = await this.requestJsonOnce<Record<string, unknown>>(base, 'GET', '/api/agent/key', {
            token,
            timeoutMs: 15_000,
          });
        }
        if (res.status >= 200 && res.status < 300 && res.data) {
          const key = String(res.data.key || res.data.api_key || '');
          if (key) {
            this.rememberBase(base);
            return key;
          }
          throw new Error('Сервер не вернул API-ключ в ответе.');
        }
        throw new HttpRequestError(res.status, res.text);
      } catch (err) {
        lastErr = err;
        if (err instanceof HttpRequestError && err.status === 401) throw err;
      }
    }
    if (lastErr instanceof HttpRequestError) throw lastErr;
    throw new Error(`Не удалось получить API-ключ. ${explainNetworkError(lastErr)}`);
  }

  async logout(token: string): Promise<void> {
    try {
      await this.requestJson('POST', '/api/agent/logout', { token, body: {}, timeoutMs: 10_000 });
    } catch {
      // отзыв на сервере — best effort, локальные данные всё равно очистим
    }
  }

  async desktopStateGet(token: string): Promise<JsonCallResult<Record<string, unknown>>> {
    return this.requestJson('GET', '/api/desktop/state', { token, timeoutMs: 20_000 });
  }

  async desktopStatePut(
    token: string,
    state: unknown,
  ): Promise<JsonCallResult<Record<string, unknown>>> {
    return this.requestJson('PUT', '/api/desktop/state', { token, body: state, timeoutMs: 20_000 });
  }

  async fetchTextAbsolute(url: string, timeoutMs = 15_000): Promise<RawTextResult> {
    return rawRequestText(url, 'GET', { Accept: '*/*', 'User-Agent': this.userAgent }, null, timeoutMs);
  }

  async fetchJsonAbsolute<T = unknown>(url: string, timeoutMs = 15_000): Promise<{ status: number; data: T | null; text: string }> {
    const res = await this.fetchTextAbsolute(url, timeoutMs);
    let data: T | null = null;
    if (res.text) {
      try {
        data = JSON.parse(res.text) as T;
      } catch {
        data = null;
      }
    }
    return { status: res.status, data, text: res.text };
  }

  /**
   * Стриминговый чат: POST /v1/chat/completions, stream:true, SSE в onChunk.
   * При сетевой ошибке до первого чанка пробует следующий хост.
   */
  async chatStream(args: {
    messages: LlmMessage[];
    apiKey?: string;
    signal?: AbortLike;
    onChunk: (chunk: unknown) => void;
    onStatus?: (message: string) => void;
  }): Promise<ChatFinalResult> {
    const bases = this.bases;
    let lastErr: unknown = null;
    let attempt = 0;
    const totalAttempts = bases.length * 2;
    const callStartedAt = Date.now();
    let callProgress = false;
    let stopAll = false;
    for (let round = 0; round < 2 && !stopAll; round += 1) {
      for (const base of bases) {
        attempt += 1;
        if (attempt > 1 && !callProgress && Date.now() - callStartedAt > this.noProgressBudgetMs) {
          // Маршрут мёртв до первого прогресса уже дольше бюджета: дальше
          // только минуты ожидания по кругу — честно сдаёмся с последней ошибкой.
          this.debug(`chatStream: бюджет без прогресса исчерпан (${this.noProgressBudgetMs}ms), стоп после ${attempt - 1} попыток`);
          stopAll = true;
          break;
        }
        let sawChunk = false;
        try {
          if (attempt > 1) {
            let host = base;
            try {
              host = new URL(base).hostname;
            } catch {
              // оставляем base как есть
            }
            args.onStatus?.(`Попытка ${attempt}/${totalAttempts}: ${host}…`);
          }
          this.debug(`chatStream: попытка ${attempt}/${totalAttempts} -> ${base}`);
          const final = await this.chatStreamOnce(base, args, () => {
            sawChunk = true;
            callProgress = true;
          });
          this.rememberBase(base);
          return final;
        } catch (err) {
          lastErr = err;
          if (args.signal?.aborted) throw err;
          if (sawChunk) throw err;
          const retryableHttp =
            err instanceof HttpRequestError && [404, 502, 503].includes(err.status);
          if (err instanceof HttpRequestError && !retryableHttp) throw err;
          if (attempt < totalAttempts) await sleep(400);
          // иначе пробуем следующий хост / следующий круг
        }
      }
    }
    if (lastErr instanceof HttpRequestError) throw lastErr;
    throw new Error(explainNetworkError(lastErr));
  }


  private chatStreamOnce(
    base: string,
    args: {
      messages: LlmMessage[];
      apiKey?: string;
      signal?: AbortLike;
      onChunk: (chunk: unknown) => void;
      onStatus?: (message: string) => void;
    },
    markChunk: () => void,
  ): Promise<ChatFinalResult> {
    return new Promise((resolve, reject) => {
      const url = new URL(`${trimBase(base)}/v1/chat/completions`);
      const mod = url.protocol === 'https:' ? https : http;
      const bodyBuf = Buffer.from(
        JSON.stringify({
          model: 'auto',
          messages: args.messages,
          stream: true,
          tools: TOOL_DEFINITIONS,
        }),
        'utf8',
      );
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Content-Length': String(bodyBuf.length),
        Accept: 'text/event-stream, application/json',
        'User-Agent': this.userAgent,
        // Сегментированный ответ: шлюз режет длинный SSE на части ~1.6 КБ,
        // которые клиент добирает через /v1/chat/segment (обход обрыва
        // длинных ответов Cloudflare Workers на российских маршрутах).
        'X-703070-Segment': '1',
      };
      if (args.apiKey) headers.Authorization = `Bearer ${args.apiKey}`;

      const state: StreamAccumulatorState = newStreamAccumulator();
      const parser = new SseParser();
      let settled = false;
      // req объявляем заранее: таймеры вооружены до создания запроса и не
      // должны ссылаться на неинициализированную const (TDZ-крэш процесса).
      let req: import('node:http').ClientRequest | null = null;
      let sawDone = false;
      let doneScanTail = '';
      let progressLen = 0;
      let lastProgressAt = 0;
      let hardTimer: NodeJS.Timeout | null = null;
      let firstEventSeen = false;
      let xferState: { id: string; nextPart: number; total: number } | null = null;
      let xferScanTail = '';
      let continuing = false;
      const measureProgress = () =>
        state.content.length +
        state.reasoning.length +
        [...state.toolCalls.values()].reduce((acc, tc) => acc + tc.arguments.length, 0);
      const noteProgress = () => {
        const len = measureProgress();
        if (len > progressLen) {
          if (progressLen === 0) this.debug('stream: первый прогресс');
          progressLen = len;
          lastProgressAt = Date.now();
          armIdle();
          armStall();
        }
      };
      const firstTokenTimeoutMs = this.firstTokenTimeoutMs;
      let firstTokenTimer: NodeJS.Timeout | null = setTimeout(() => {
        req?.destroy(networkTimeoutError(base, '/v1/chat/completions', firstTokenTimeoutMs));
      }, firstTokenTimeoutMs);
      let livenessTimer: NodeJS.Timeout | null = null;
      const armLiveness = () => {
        if (livenessTimer) clearTimeout(livenessTimer);
        livenessTimer = setTimeout(() => {
          req?.destroy(networkTimeoutError(base, '/v1/chat/completions', this.livenessTimeoutMs));
        }, this.livenessTimeoutMs);
      };
      armLiveness();
      let idleTimer: NodeJS.Timeout | null = null;
      let stallTimer: NodeJS.Timeout | null = null;

      const clearTimers = () => {
        if (firstTokenTimer) clearTimeout(firstTokenTimer);
        if (livenessTimer) clearTimeout(livenessTimer);
        if (idleTimer) clearTimeout(idleTimer);
        if (stallTimer) clearTimeout(stallTimer);
        if (hardTimer) clearTimeout(hardTimer);
        firstTokenTimer = null;
        livenessTimer = null;
        idleTimer = null;
        stallTimer = null;
        hardTimer = null;
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        this.debug(`stream fail: ${err instanceof Error ? err.message : String(err)}`);
        clearTimers();
        // Сохраняем уже полученный текст на ошибке: вызывающий сможет показать
        // его пользователю и предложить продолжить, а не терять ответ целиком.
        try {
          if (err && typeof err === 'object') {
            const partial = {
              content: state.content,
              reasoning: state.reasoning,
              toolCalls: accumulatedToolCalls(state),
            };
            if (partial.content || partial.reasoning || partial.toolCalls.length > 0) {
              (err as { partial?: typeof partial }).partial = partial;
            }
          }
        } catch {
          // ignore
        }
        reject(err);
      };
      const finishFromStream = (finishOverride: string | null = null) => {
        if (settled) return;
        // Хвост парсера: последнее событие могло задержаться без \\n\\n.
        try {
          for (const ev of parser.flush()) {
            applyStreamChunk(state, ev);
            try {
              args.onChunk(ev);
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
        if (state.error) {
          fail(new Error(state.error));
          return;
        }
        settled = true;
        clearTimers();
        try {
          req?.destroy();
        } catch {
          // ignore
        }
        resolve({
          content: state.content,
          reasoning: state.reasoning,
          toolCalls: accumulatedToolCalls(state),
          finishReason: state.finishReason || finishOverride,
        });
      };
      const armStall = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          if (settled) return;
          if (progressLen > 0) {
            // Прогресс был, но поток замер: ни финала, ни EOF (замёрзший
            // маршрут/провайдер). Не висим до idle-ошибки и автопродолжений
            // минутами — завершаем частичный ответ; UI пометит его
            // прерванным и предложит «Продолжить ответ».
            this.debug(`stream stall-complete: тишина ${this.stallCompleteMs}ms после прогресса ${progressLen}, финализирую частично`);
            finishFromStream('stall');
          }
        }, this.stallCompleteMs);
      };
      const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          req?.destroy(new Error('idle timeout: поток ответа заглох'));
        }, this.idleTimeoutMs);
      };

      const handleSseText = (text: string, fromInitial: boolean): void => {
        if (!text) return;
        // [DONE] парсер событий не отдаёт — помечаем маркер конца по сырью
        // (с хвостом на случай разреза между чанками/сегментами).
        const scanText = doneScanTail + text;
        if (scanText.includes('[DONE]')) sawDone = true;
        doneScanTail = scanText.slice(-8);
        // Служебный маркер сегментации от шлюза (в отдельном SSE-событии).
        const xscan = xferScanTail + text;
        const xm = /"703070_xfer"\s*:\s*"([A-Za-z0-9_-]+):(\d+):(\d+)"/.exec(xscan);
        if (xm) {
          xferState = {
            id: xm[1],
            nextPart: Number(xm[2]),
            total: Number(xm[3]),
          };
        }
        xferScanTail = xscan.slice(-220);
        const events = parser.push(text);
        if (fromInitial && events.length > 0 && !firstEventSeen) {
          firstEventSeen = true;
          // Провайдер взялся за ответ (первое событие), но контента ещё нет:
          // вооружаем сторож прогресса — реальный текст должен пойти в
          // пределах idle-окна. Дедлайн первого токена здесь НЕ снимаем:
          // его снимает только первый реальный прогресс (ниже).
          armIdle();
        }
        for (const event of events) {
          const beforeProgress = progressLen;
          applyStreamChunk(state, event);
          noteProgress();
          if (progressLen > beforeProgress) {
            // Прогресс есть: это настоящий чанк для ретрай-логики, и он
            // снимает дедлайн первого токена. Пустые события чанком не
            // считаются: после них повтор на другом хосте ещё уместен.
            markChunk();
            if (firstTokenTimer) {
              clearTimeout(firstTokenTimer);
              firstTokenTimer = null;
            }
          }
          if (state.finishReason) armIdle();
          try {
            args.onChunk(event);
          } catch {
            // рендерер мог закрыться — стрим не ломаем
          }
        }
        if (!settled && (state.finishReason || sawDone)) {
          this.debug(`stream: терминал (finish=${state.finishReason || '-'} done=${sawDone}) — финализация без EOF`);
          finishFromStream();
          return;
        }
        // Guard against lost/stale stall timers: if real progress had
        // already happened and only :ping/empty bytes keep arriving, finalize
        // the partial answer once the stall window elapsed. Checked AFTER
        // processing this chunk, so a late real token is never discarded.
        if (
          !settled &&
          progressLen > 0 &&
          lastProgressAt > 0 &&
          Date.now() - lastProgressAt >= this.stallCompleteMs
        ) {
          this.debug(`stream stall-guard: тишина ${Date.now() - lastProgressAt}ms после прогресса ${progressLen}, финализирую частично`);
          finishFromStream('stall');
        }
      };

      const requestSegment = (id: string, part: number): Promise<string> => {
        return new Promise((resolveSeg, rejectSeg) => {
          const segUrl = new URL(`${trimBase(base)}/v1/chat/segment?id=${encodeURIComponent(id)}&part=${part}`);
          const segMod = segUrl.protocol === 'https:' ? https : http;
          const segHeaders: Record<string, string> = {
            Accept: 'text/event-stream, application/json',
            'User-Agent': this.userAgent,
          };
          if (args.apiKey) segHeaders.Authorization = `Bearer ${args.apiKey}`;
          const abortErr = () => {
            const e = new Error('Запрос отменён пользователем') as Error & { name: string };
            e.name = 'AbortError';
            return e;
          };
          if (args.signal?.aborted) {
            rejectSeg(abortErr());
            return;
          }
          const segReq = segMod.request(
            {
              protocol: segUrl.protocol,
              hostname: segUrl.hostname,
              port: segUrl.port ? Number(segUrl.port) : undefined,
              path: segUrl.pathname + segUrl.search,
              method: 'GET',
              headers: segHeaders,
              family: 4,
              agent: false,
            },
            (segRes) => {
              const status = segRes.statusCode || 0;
              const bufs: Buffer[] = [];
              segRes.on('data', (c: Buffer) => bufs.push(c));
              segRes.on('end', () => {
                cleanup();
                const bodyText = Buffer.concat(bufs).toString('utf8');
                if (status < 200 || status >= 300) {
                  rejectSeg(new HttpRequestError(status, bodyText));
                } else {
                  resolveSeg(bodyText);
                }
              });
              segRes.on('error', (err) => {
                cleanup();
                rejectSeg(err);
              });
            },
          );
          req = segReq;
          const segTimer = setTimeout(() => {
            segReq.destroy(networkTimeoutError(base, '/v1/chat/segment', 5_000));
          }, 5_000);
          const onSegAbort = () => segReq.destroy(abortErr());
          const cleanup = () => {
            clearTimeout(segTimer);
            try {
              args.signal?.removeEventListener('abort', onSegAbort);
            } catch {
              // ignore
            }
          };
          args.signal?.addEventListener('abort', onSegAbort);
          segReq.on('error', (err) => {
            cleanup();
            rejectSeg(err);
          });
          segReq.end();
        });
      };

      const continueFromSegments = async (): Promise<void> => {
        if (continuing || settled) return;
        continuing = true;
        try {
          while (!settled && xferState) {
            // Пока добираем сегмент, не считаем паузу зависанием: каждый
            // следующий сегмент — отдельный короткий запрос с ретраями.
            if (stallTimer) {
              clearTimeout(stallTimer);
              stallTimer = null;
            }
            if (args.signal?.aborted) {
              const e = new Error('Запрос отменён пользователем') as Error & { name: string };
              e.name = 'AbortError';
              fail(e);
              return;
            }
            const cursor = xferState;
            this.debug(`stream: сегмент ${cursor.nextPart + 1}/${cursor.total} (${cursor.id.slice(0, 8)}…)`);
            let segText: string | null = null;
            let lastErr: unknown = null;
            for (let attempt = 1; attempt <= 5 && segText === null; attempt += 1) {
              try {
                segText = await requestSegment(cursor.id, cursor.nextPart);
              } catch (err) {
                lastErr = err;
                if (err instanceof Error && err.name === 'AbortError') break;
                if (attempt < 5) await sleep(300);
              }
            }
            if (segText === null) {
              fail(lastErr || new Error('Не удалось загрузить продолжение ответа.'));
              return;
            }
            if (settled) return;
            armLiveness();
            xferState = null;
            handleSseText(segText, false);
            if (settled) return;
            if (state.error) {
              fail(new Error(state.error));
              return;
            }
            if (state.finishReason || sawDone) {
              finishFromStream();
              return;
            }
            if (!xferState) {
              fail(new Error('Ответ оборвался: поток закрыт без финального события. Текст до обрыва сохранён — можно продолжить.'));
              return;
            }
          }
        } catch (err) {
          fail(err);
        } finally {
          continuing = false;
        }
      };

      // Absolute stream ceiling: even if a broken provider/proxy sends
      // keepalive pings forever and some timer path is missed, finish the
      // partial answer instead of keeping the UI in "СТРИМИНГ…" indefinitely.
      hardTimer = setTimeout(() => {
        if (settled) return;
        if (progressLen > 0) {
          this.debug(`stream hard-limit ${MAX_STREAM_MS}ms after progress ${progressLen}, finalizing`);
          finishFromStream('stall');
        } else {
          req?.destroy(networkTimeoutError(base, '/v1/chat/completions', MAX_STREAM_MS));
        }
      }, MAX_STREAM_MS);

      try {
        req = mod.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port ? Number(url.port) : undefined,
          path: url.pathname,
          method: 'POST',
          headers,
          family: 4,
          agent: false,
        },
        (res) => {
          // firstTokenTimer по заголовкам НЕ сбрасываем: ждём первое настоящее
          // SSE-событие. Заголовки и :ping-комментарии сами по себе — не ответ;
          // живучесть канала стережёт liveness-таймер (сбрасывается от любого байта).
          const status = res.statusCode || 0;
          const contentType = String(res.headers['content-type'] || '');
          this.debug(`stream: заголовки ${status} ${contentType} от ${base}`);
          if (status < 200 || status >= 300) {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => {
              if (chunks.reduce((a, b) => a + b.length, 0) < 1024 * 1024) chunks.push(c);
            });
            res.on('end', () => fail(new HttpRequestError(status, Buffer.concat(chunks).toString('utf8'))));
            res.on('error', fail);
            return;
          }
          const isJson = contentType.includes('application/json') && !contentType.includes('text/event-stream');
          if (isJson && firstTokenTimer) {
            // Нестриминговый JSON: дедлайн первого токена не нужен, тело дочитает idle-таймер.
            clearTimeout(firstTokenTimer);
            firstTokenTimer = null;
          }
          const jsonChunks: Buffer[] = [];
          const decoder = new TextDecoder();
          res.on('data', (chunk: Buffer) => {
            armLiveness();
            if (isJson) {
              armIdle();
              jsonChunks.push(chunk);
              return;
            }
            const text = decoder.decode(chunk, { stream: true });
            handleSseText(text, true);
          });
          res.on('end', () => {
            if (settled) return;
            try {
              if (isJson) {
                const text = Buffer.concat(jsonChunks).toString('utf8');
                const parsed = JSON.parse(text) as unknown;
                markChunk();
                applyStreamChunk(state, parsed);
                args.onChunk(parsed);
              } else {
                const tail = decoder.decode();
                if (tail) handleSseText(tail, true);
              }
            } catch (err) {
              fail(err);
              return;
            }
            if (settled) return;
            if (state.error) {
              fail(new Error(state.error));
              return;
            }
            if (!isJson && (state.finishReason || sawDone)) {
              finishFromStream();
              return;
            }
            if (!isJson && xferState && xferState.nextPart < xferState.total) {
              // Конец сегмента: добираем остаток ответа отдельными запросами,
              // не показывая пользователю обрыв и не теряя уже полученный текст.
              void continueFromSegments();
              return;
            }
            if (!isJson && !state.finishReason && !sawDone) {
              try {
                for (const event of parser.flush()) {
                  applyStreamChunk(state, event);
                  try {
                    args.onChunk(event);
                  } catch {
                    // ignore
                  }
                }
              } catch {
                // ignore
              }
              if (state.error) {
                fail(new Error(state.error));
                return;
              }
              if (state.finishReason || sawDone) {
                finishFromStream();
                return;
              }
              // Чистый EOF без финала: ответ обрезан посреди — не выдаём за готовый.
              fail(new Error('Ответ оборвался: поток закрыт без финального события. Текст до обрыва сохранён — можно продолжить.'));
              return;
            }
            clearTimers();
            settled = true;
            resolve({
              content: state.content,
              reasoning: state.reasoning,
              toolCalls: accumulatedToolCalls(state),
              finishReason: state.finishReason,
            });
          });
          res.on('error', fail);
        },
        );
      } catch (err) {
        // Создание запроса упало синхронно (битые заголовки и т.п.) — честно
        // реджектимся и снимаем вооружённые таймеры, а не падаем процессом.
        fail(err);
        return;
      }

      const onAbort = () => {
        const err = new Error('Запрос отменён пользователем') as Error & { name: string };
        err.name = 'AbortError';
        req?.destroy(err);
      };
      if (args.signal) {
        if (args.signal.aborted) {
          onAbort();
        } else {
          args.signal.addEventListener('abort', onAbort);
        }
      }
      req.on('error', (err) => {
        if (args.signal) {
          try {
            args.signal.removeEventListener('abort', onAbort);
          } catch {
            // ignore
          }
        }
        fail(err);
      });
      req.write(bodyBuf);
      req.end();
    });
  }
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk as Buffer));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export function customBaseFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = (env.AGENT_API_URL || env.DESKTOP_API_URL || '').trim();
  return v ? trimBase(v) : null;
}
