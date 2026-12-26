// Общие типы протокола LLM, инструментов и локально хранимых чатов.
// Этот модуль не импортирует Node/Electron: его используют и main, и renderer.

export type LlmRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCallFunction {
  name: string;
  arguments: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: ToolCallFunction;
}

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ImagePart {
  type: 'image_url';
  image_url: { url: string };
}

export type ContentPart = TextPart | ImagePart;

export interface LlmMessage {
  role: LlmRole;
  content: string | ContentPart[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, { type: string; description: string; enum?: string[] }>;
      required: string[];
      additionalProperties: false;
    };
  };
}

export type ToolStatus = 'running' | 'done' | 'error' | 'denied';

export interface ToolEvent {
  /** id вызова инструмента у модели или локальный id */
  id: string;
  name: string;
  argsText: string;
  status: ToolStatus;
  /** Короткий результат/ошибка для карточки (может быть обрезан) */
  resultPreview?: string;
  /** Полный вывод команды или результат (до лимита рендера) */
  resultText?: string;
  command?: string;
  diff?: string;
  path?: string;
}

export interface AttachmentMeta {
  name: string;
  kind: 'image' | 'text';
  size: number;
}

export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  toolEvents?: ToolEvent[];
  attachments?: AttachmentMeta[];
  createdAt: number;
  error?: string;
  stopped?: boolean;
  interrupted?: boolean;
}

export interface StoredChat {
  id: string;
  title: string;
  messages: StoredMessage[];
  createdAt: number;
  updatedAt: number;
}

export type ThemeName = 'light' | 'dark';

export interface DesktopSettings {
  theme: ThemeName;
  /** auto — сам выбирает рабочий хост; primary/fallback фиксируют порядок */
  apiMode: 'auto' | 'primary' | 'fallback';
  model: 'auto';
}

export const DEFAULT_SETTINGS: DesktopSettings = {
  theme: 'light',
  apiMode: 'auto',
  model: 'auto',
};

/**
 * Состояние, которое синхронизируется в аккаунт через /api/desktop/state.
 * Картинки-вложения не храним здесь data-URL'ами (только метаданные),
 * чтобы состояние влезало в лимит KV 900 КБ.
 */
export interface DesktopState {
  version: 1;
  chats: StoredChat[];
  activeId: string | null;
  settings: DesktopSettings;
  projectPath: string | null;
  updatedAt: number;
}

export interface TreeNode {
  name: string;
  /** Путь относительно корня проекта, для корня '' */
  rel: string;
  type: 'dir' | 'file';
  size?: number;
  children?: TreeNode[];
}

export interface PickedAttachment {
  name: string;
  kind: 'image' | 'text';
  size: number;
  mime: string;
  /** data: URL для картинок */
  dataUrl?: string;
  /** Текст для текстовых файлов */
  text?: string;
}

export interface AuthBeginInfo {
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
  base: string;
  opened: boolean;
}

export interface AuthStatusInfo {
  loggedIn: boolean;
  username: string | null;
  base: string | null;
  hasGatewayKey: boolean;
  encryptedStorage: boolean;
  reason?: string;
}

export interface HealthInfo {
  ok: boolean;
  base: string | null;
  tried: string[];
  error?: string;
}

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string | null;
  available: boolean;
  htmlUrl: string | null;
  assetName: string | null;
  assetUrl: string | null;
  checksumsUrl: string | null;
  error?: string;
}

export type ChatStreamEvent =
  | { streamId: string; type: 'chunk'; payload: unknown }
  | { streamId: string; type: 'status'; message: string }
  | { streamId: string; type: 'error'; message: string }
  | { streamId: string; type: 'done' };

export interface ChatFinalResult {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
}

export interface ConfirmWriteRequest {
  kind: 'write';
  path: string;
  diff: string;
  isNew: boolean;
}

export interface ConfirmCommandRequest {
  kind: 'command';
  command: string;
  cwd: string;
  dangerous: boolean;
  reason?: string;
}

export type ConfirmRequest = ConfirmWriteRequest | ConfirmCommandRequest;
