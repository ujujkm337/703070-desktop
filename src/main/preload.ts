import { contextBridge, ipcRenderer } from 'electron';
import type {
  AuthBeginInfo,
  AuthStatusInfo,
  ChatFinalResult,
  ChatStreamEvent,
  DesktopState,
  HealthInfo,
  LlmMessage,
  PickedAttachment,
  TreeNode,
  UpdateInfo,
} from '../shared/types';

export interface ProjectInfo {
  path: string | null;
  tree: TreeNode[];
}

export interface MainSettingsInfo {
  preferredBase: string | null;
  lastProjectPath: string | null;
  encryptedStorage: boolean;
  appVersion: string;
  platform: string;
  arch: string;
  customBase: string | null;
}

export interface ReadToolResult {
  rel: string;
  content: string;
  size: number;
  exists: boolean;
}

export interface SearchToolResult {
  path: string;
  line: number;
  text: string;
}

export interface ListToolResult {
  path: string;
  type: 'dir' | 'file';
  size?: number;
}

export interface WriteToolResult {
  rel: string;
  size: number;
  created: boolean;
}

export interface RunToolResult {
  exitCode: number | null;
  signal: string | null;
  output: string;
  truncated: boolean;
  durationMs: number;
}

export interface AuthEvent {
  type: 'progress' | 'loggedIn' | 'error' | 'expired' | 'cancelled';
  message?: string;
  username?: string;
  hasGatewayKey?: boolean;
  encryptedStorage?: boolean;
}

export interface VerifyResult {
  fileName: string;
  hash: string;
  expected: string | null;
  match: boolean | null;
}

export interface DesktopApi {
  getSettings(): Promise<MainSettingsInfo>;
  setPreferredBase(base: string | null): Promise<MainSettingsInfo>;
  setApiMode(mode: 'auto' | 'primary' | 'fallback'): Promise<void>;
  authStatus(): Promise<AuthStatusInfo>;
  authBegin(): Promise<AuthBeginInfo>;
  authCancel(): Promise<void>;
  authLogout(): Promise<void>;
  authEnsureKey(): Promise<boolean>;
  openExternal(url: string): Promise<boolean>;
  healthCheck(): Promise<HealthInfo>;
  projectCurrent(): Promise<ProjectInfo>;
  projectChoose(): Promise<ProjectInfo | null>;
  projectOpenPath(path: string): Promise<ProjectInfo>;
  projectTree(): Promise<ProjectInfo>;
  toolRead(rel: string): Promise<ReadToolResult>;
  toolList(rel?: string): Promise<ListToolResult[]>;
  toolSearch(query: string): Promise<SearchToolResult[]>;
  toolWrite(rel: string, content: string): Promise<WriteToolResult>;
  toolRun(command: string, dangerConfirmed: boolean): Promise<RunToolResult>;
  pickAttachments(): Promise<PickedAttachment[]>;
  chatStart(streamId: string, messages: LlmMessage[]): Promise<ChatFinalResult>;
  chatCancel(streamId: string): Promise<void>;
  updateCheck(): Promise<UpdateInfo>;
  updateVerifyFile(): Promise<VerifyResult | null>;
  remoteStateGet(): Promise<Record<string, unknown>>;
  remoteStatePut(state: DesktopState): Promise<Record<string, unknown>>;
  onChatEvent(cb: (ev: ChatStreamEvent) => void): () => void;
  onAuthEvent(cb: (ev: AuthEvent) => void): () => void;
}

const api: DesktopApi = {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setPreferredBase: (base) => ipcRenderer.invoke('settings:setPreferredBase', base),
  setApiMode: (mode) => ipcRenderer.invoke('settings:setApiMode', mode),
  authStatus: () => ipcRenderer.invoke('auth:status'),
  authBegin: () => ipcRenderer.invoke('auth:begin'),
  authCancel: () => ipcRenderer.invoke('auth:cancel'),
  authLogout: () => ipcRenderer.invoke('auth:logout'),
  authEnsureKey: () => ipcRenderer.invoke('auth:ensureKey'),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  healthCheck: () => ipcRenderer.invoke('health:check'),
  projectCurrent: () => ipcRenderer.invoke('project:current'),
  projectChoose: () => ipcRenderer.invoke('project:choose'),
  projectOpenPath: (path) => ipcRenderer.invoke('project:openPath', path),
  projectTree: () => ipcRenderer.invoke('project:tree'),
  toolRead: (rel) => ipcRenderer.invoke('tools:read', rel),
  toolList: (rel) => ipcRenderer.invoke('tools:list', rel || ''),
  toolSearch: (query) => ipcRenderer.invoke('tools:search', query),
  toolWrite: (rel, content) => ipcRenderer.invoke('tools:write', { path: rel, content }),
  toolRun: (command, dangerConfirmed) => ipcRenderer.invoke('tools:run', { command, dangerConfirmed }),
  pickAttachments: () => ipcRenderer.invoke('attachments:pick'),
  chatStart: (streamId, messages) => ipcRenderer.invoke('chat:start', { streamId, messages }),
  chatCancel: (streamId) => ipcRenderer.invoke('chat:cancel', streamId),
  updateCheck: () => ipcRenderer.invoke('update:check'),
  updateVerifyFile: () => ipcRenderer.invoke('update:verifyFile'),
  remoteStateGet: () => ipcRenderer.invoke('state:getRemote'),
  remoteStatePut: (state) => ipcRenderer.invoke('state:putRemote', state),
  onChatEvent: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, ev: ChatStreamEvent) => cb(ev);
    ipcRenderer.on('chat:event', handler);
    return () => ipcRenderer.removeListener('chat:event', handler);
  },
  onAuthEvent: (cb) => {
    const handler = (_e: Electron.IpcRendererEvent, ev: AuthEvent) => cb(ev);
    ipcRenderer.on('auth:event', handler);
    return () => ipcRenderer.removeListener('auth:event', handler);
  },
};

contextBridge.exposeInMainWorld('desktop', api);
