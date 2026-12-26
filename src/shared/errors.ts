// Понятные русские ошибки сети и HTTP для UI и мейн-процесса.
// Тексты идемпотентны: уже объяснённая ошибка повторным вызовом не оборачивается ещё раз.

const IPC_PREFIX_RE = /^Error invoking remote method '[^']+':\s*/;

/** Снимает служебные обёртки Electron IPC и повторные «Error: » из текста ошибки. */
export function cleanErrorMessage(raw: string): string {
  let s = String(raw ?? '').trim();
  for (let i = 0; i < 6; i += 1) {
    const stripped = s.replace(IPC_PREFIX_RE, '').replace(/^Error:\s*/, '');
    if (stripped === s) break;
    s = stripped.trim();
  }
  // Склеенные обёртки вида «...: Error: ...» (двойной explain в старых версиях)
  s = s.replace(/:\s*Error:\s*/g, ': ').trim();
  // «Сеть недоступна: <уже объяснённый текст>» — оставляем только объяснённый текст
  for (let i = 0; i < 3; i += 1) {
    const m = s.match(/^Сеть недоступна:\s+(.+)$/s);
    if (m && isExplained(m[1])) s = m[1].trim();
    else break;
  }
  return s;
}

const EXPLAINED_PREFIXES = [
  'Таймаут:',
  'Сеть недоступна:',
  'Соединение',
  'Не удалось связаться',
  'Не удалось получить',
  'Не удалось запросить',
  'Генерация остановлена',
  'DNS',
  'Поток ответа заглох',
  'Проблема с TLS',
  'Сервер отклонил',
  'Требуется вход',
  'Доступ запрещён',
  'Эндпоинт не найден',
  'Запрос слишком большой',
  'Лимит запросов',
  'Внутренняя ошибка',
  'Провайдеры сейчас недоступны',
  'Сервер не успел',
  'Ошибка сервера',
  'Сессия истекла',
  'Сначала войди',
  'Состояние чатов больше лимита',
  'Сервер вернул',
  'Папка проекта не найдена',
  'Это не папка',
];

function isExplained(s: string): boolean {
  return EXPLAINED_PREFIXES.some((p) => s.startsWith(p));
}

export function explainHttpError(status: number, bodyText: string): string {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const errObj = parsed.error as Record<string, unknown> | string | undefined;
    if (typeof errObj === 'string') detail = errObj;
    else if (errObj && typeof errObj === 'object' && typeof errObj.message === 'string') detail = errObj.message;
    else if (typeof parsed.error === 'string') detail = parsed.error;
    else if (typeof parsed.message === 'string') detail = parsed.message;
  } catch {
    detail = cleanErrorMessage(String(bodyText || '')).slice(0, 300);
  }
  const base = httpStatusText(status);
  return detail ? `${base} (${detail})` : base;
}

function httpStatusText(status: number): string {
  switch (status) {
    case 400:
      return 'Сервер отклонил запрос (400). Проверь содержимое запроса.';
    case 401:
      return 'Требуется вход или ключ недействителен (401). Войди заново: Настройки → Выйти/Войти.';
    case 403:
      return 'Доступ запрещён (403).';
    case 404:
      return 'Эндпоинт не найден на сервере (404). Возможно, сервер обновляется — попробуй чуть позже.';
    case 413:
      return 'Запрос слишком большой (413). Укороти сообщение или убери крупные вложения.';
    case 429:
      return 'Лимит запросов (429): бесплатный доступ — до 40 запросов в минуту на IP, либо исчерпан дневной пул ключей. Подожди минуту и попробуй снова.';
    case 500:
      return 'Внутренняя ошибка сервера (500). Попробуй чуть позже.';
    case 502:
    case 503:
      return 'Провайдеры сейчас недоступны (502/503). Шлюз пробует следующий ключ автоматически — повтори через минуту.';
    case 504:
      return 'Сервер не успел ответить вовремя (504). Попробуй ещё раз.';
    default:
      return `Ошибка сервера (HTTP ${status}).`;
  }
}

export function explainNetworkError(err: unknown): string {
  const raw = cleanErrorMessage(err instanceof Error ? err.message : String(err ?? 'unknown error'));
  if (!raw) return 'Сеть недоступна. Проверь интернет и попробуй ещё раз.';
  if (isExplained(raw)) return raw;
  const lower = raw.toLowerCase();
  if (lower.includes('abort') || lower.includes('aborted') || lower.includes('запрос отменён')) {
    return 'Генерация остановлена пользователем.';
  }
  if (lower.includes('etimedout') || lower.includes('timeout') || lower.includes('timed out') || lower.includes('deadline')) {
    return 'Таймаут: сервер не ответил вовремя. В РФ путь до api.703070.xyz иногда режется — приложение попробует запасной хост workers.dev и повторит запрос.';
  }
  if (lower.includes('econnrefused') || lower.includes('connection refused')) {
    return 'Соединение отклонено. Сервер недоступен с этой сети.';
  }
  if (lower.includes('econnreset') || lower.includes('connection reset') || lower.includes('socket hang up')) {
    return 'Соединение сброшено по дороге к серверу (часто: мобильный оператор/VPN режет api.703070.xyz). Попробуем workers.dev.';
  }
  if (lower.includes('enotfound') || lower.includes('getaddrinfo') || lower.includes('name or service not known')) {
    return 'Не удалось найти сервер (DNS). Проверь интернет.';
  }
  if (lower.includes('eai_again')) {
    return 'DNS временно недоступен. Попробуй ещё раз.';
  }
  if (lower.includes('epipe') || lower.includes('econnaborted')) {
    return 'Соединение оборвалось при передаче данных.';
  }
  if (lower.includes('cert') || lower.includes('tls') || lower.includes('ssl')) {
    return `Проблема с TLS/сертификатом при подключении: ${truncate(raw, 180)}`;
  }
  if (lower.includes('idle')) {
    return 'Поток ответа заглох (idle-таймаут): провайдер долго молчит. Нажми «Отправить» ещё раз.';
  }
  return `Сеть недоступна: ${truncate(raw, 220)}`;
}

const NETWORKISH_RE =
  /(etimedout|timeout|timed out|econnreset|econnrefused|enotfound|getaddrinfo|eai_again|socket hang up|epipe|econnaborted|connection reset|connection refused|network|fetch failed|cert|tls|ssl|idle)/;

/**
 * Финальное сообщение для UI из любой ошибки (включая IPC-обёрнутую).
 * Уже понятный русский текст пропускает как есть; сетевые коды объясняет;
 * остальные прикладные сообщения оставляет без «Сеть недоступна:» обёртки.
 */
export function toUserErrorMessage(err: unknown): string {
  if (isAbortError(err)) return 'Генерация остановлена пользователем.';
  if (err instanceof HttpRequestError) return cleanErrorMessage(err.message);
  const raw = cleanErrorMessage(err instanceof Error ? err.message : String(err ?? ''));
  if (!raw) return 'Что-то пошло не так. Попробуй ещё раз.';
  if (isExplained(raw)) return raw;
  if (NETWORKISH_RE.test(raw.toLowerCase())) return explainNetworkError(new Error(raw));
  return raw;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

export class HttpRequestError extends Error {
  status: number;
  bodyText: string;
  constructor(status: number, bodyText: string) {
    super(explainHttpError(status, bodyText));
    this.name = 'HttpRequestError';
    this.status = status;
    this.bodyText = bodyText;
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; message?: string; code?: string };
  return (
    e.name === 'AbortError' ||
    e.code === 'ABORT_ERR' ||
    /abort/i.test(e.message || '') ||
    /генерация остановлена/i.test(e.message || '')
  );
}
