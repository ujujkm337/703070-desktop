// Единые константы бэкенда для main и renderer.
// Стабильность в РФ: основной домен + прямой workers.dev того же Worker
// (тот же KV, те же аккаунты/ключи) как автоматический fallback.
export const PRIMARY_BASE = 'https://api.703070.xyz';
export const FALLBACK_BASE = 'https://voice-chat-api.kleshnya-dimon.workers.dev';
export const GITHUB_OWNER = 'ujujkm337';
export const GITHUB_REPO = '703070-desktop';
export const DESKTOP_MODEL = 'auto';
