// Понятные русские ошибки сети и HTTP для UI и мейн-процесса.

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
    detail = String(bodyText || '').trim().slice(0, 300);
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
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? 'unknown error');
  const lower = raw.toLowerCase();
  if (lower.includes('abort') || lower.includes('aborted') || lower.includes('запрос отменён')) {
    return 'Генерация остановлена пользователем.';
  }
  if (lower.includes('etimedout') || lower.includes('timeout') || lower.includes('timed out') || lower.includes('deadline')) {
    return 'Таймаут: сервер не ответил вовремя. В РФ путь до api.703070.xyz иногда режется — приложение попробует запасной хост workers.dev.';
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
  return e.name === 'AbortError' || e.code === 'ABORT_ERR' || /abort/i.test(e.message || '');
}
