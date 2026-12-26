import type { ToolDefinition } from './types';

// Лимиты безопасности: те же порядки, что у CLI 703070.
export const MAX_READ_BYTES = 512 * 1024;
export const MAX_WRITE_BYTES = 1024 * 1024;
export const MAX_OUTPUT_CHARS = 30 * 1024;
export const MAX_TOOL_RESULT_CHARS = 12 * 1024;

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Прочитать текстовый файл внутри проекта. Путь — относительный от корня проекта. Лимит 512 КиБ.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Относительный путь к файлу' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'Показать файлы и папки проекта (или подпапки, если указан path).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Относительный путь папки (необязательно)' },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description:
        'Найти подстроку (без учёта регистра) во всех текстовых файлах проекта. Возвращает пути и строки.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Что искать' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        'Создать или полностью перезаписать текстовый файл внутри проекта. Пользователь увидит diff и подтвердит запись.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Относительный путь к файлу' },
          content: { type: 'string', description: 'Полное новое содержимое файла' },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        'Выполнить shell-команду в папке проекта. Пользователь увидит команду и подтвердит запуск. Опасные команды требуют ввода YES.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Команда shell' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
];

export const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.function.name);

export type DangerLevel = 'safe' | 'dangerous' | 'blocked';

export interface DangerAssessment {
  level: DangerLevel;
  reason?: string;
}

const BLOCKED_PATTERNS: { re: RegExp; reason: string }[] = [
  { re: /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--no-preserve-root)\b[^|;&]*\s(\/(\s|$)|~(\s|$|\/)|\$HOME(\s|$|\/))/i, reason: 'rm -rf корня системы или домашнего каталога' },
  { re: /\brm\s+-[a-z]*r/i, reason: 'рекурсивное удаление (rm -r)' },
  { re: /\bmkfs\b/i, reason: 'форматирование файловой системы (mkfs)' },
  { re: /\bdd\b[^|;&]*\bof=\/dev\//i, reason: 'запись на блочное устройство через dd' },
  { re: />\s*\/dev\/(sd|hd|nvme|disk)/i, reason: 'запись напрямую на диск' },
  { re: /\b(shutdown|reboot|halt|poweroff|init)\b/i, reason: 'выключение/перезагрузка машины' },
  { re: /(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh|fish)\b/i, reason: 'скачивание и выполнение чужого скрипта пайпом' },
  { re: /\b(chmod|chown)\b[^|;&]*\s-R\b[^|;&]*\s(\/(\s|$)|~(\s|$))/i, reason: 'рекурсивная смена прав на корневую/home папку' },
  { re: /\bformat\b[^|;&]*[a-z]:/i, reason: 'форматирование диска (format)' },
  { re: /:\(\)\s*\{\s*:\|:&/i, reason: 'fork-бомба' },
  { re: /\brm\s+-[a-z]*f\b[^|;&]*\s\/\s*$/i, reason: 'удаление корня (rm ... /)' },
];

const DANGEROUS_PATTERNS: { re: RegExp; reason: string }[] = [
  { re: /\brm\b/i, reason: 'удаление файлов (rm)' },
  { re: /\bsudo\b/i, reason: 'команда от имени администратора (sudo)' },
  { re: /\b(chmod|chown)\b/i, reason: 'смена прав/владельца файлов' },
  { re: /\b(killall|pkill|kill)\b/i, reason: 'завершение процессов' },
  { re: /\bsystemctl\b/i, reason: 'управление службами (systemctl)' },
  { re: /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|checkout\s+\.|restore\s+\.)/i, reason: 'git-команда, отменяющая локальные изменения' },
  { re: /\bgit\s+push\b.*--force/i, reason: 'force-push в git' },
  { re: /\b(npm\s+publish|yarn\s+npm\s+publish|pnpm\s+publish)\b/i, reason: 'публикация пакета' },
  { re: />\s*~?\/?(\.ssh|\.config)/i, reason: 'запись в ~/.ssh или ~/.config' },
  { re: /\b(crontab|at)\b/i, reason: 'планировщик задач (crontab/at)' },
  { re: /\breg\s+(add|delete)\b/i, reason: 'изменение реестра Windows' },
  { re: /\bRemove-Item\b[^|;&]*-(Recurse|Force)/i, reason: 'удаление файлов PowerShell' },
  { re: /\bdel\b[^|;&]*\/[sq]/i, reason: 'удаление файлов Windows (del /s|/q)' },
  { re: /\b(shred|wipefs)\b/i, reason: 'безвозвратное уничтожение данных' },
];

/**
 * Оценка команды: blocked — нельзя ни при каких условиях (main всё равно
 * перепроверит), dangerous — только после ввода пользователем YES,
 * safe — обычное подтверждение в UI.
 */
export function assessCommand(command: string): DangerAssessment {
  const cmd = String(command || '').trim();
  if (!cmd) return { level: 'blocked', reason: 'пустая команда' };
  for (const p of BLOCKED_PATTERNS) {
    if (p.re.test(cmd)) return { level: 'blocked', reason: p.reason };
  }
  for (const p of DANGEROUS_PATTERNS) {
    if (p.re.test(cmd)) return { level: 'dangerous', reason: p.reason };
  }
  return { level: 'safe' };
}

export function truncateChars(text: string, max: number): string {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  if (max < 80) return s.slice(0, Math.max(0, max));
  const marker = `\n… [вывод обрезан: пропущено ${s.length - max} символов] …\n`;
  const available = max - marker.length;
  if (available < 20) return s.slice(0, max);
  const head = Math.floor(available * 0.65);
  const tail = available - head;
  return `${s.slice(0, head)}${marker}${tail > 0 ? s.slice(-tail) : ''}`;
}
