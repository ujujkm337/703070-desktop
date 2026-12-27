import * as fs from 'node:fs';
import * as path from 'node:path';
import { app, BrowserWindow, Menu, dialog, ipcMain, safeStorage, session, shell } from 'electron';
import {
  ApiClient,
  customBaseFromEnv,
  sha256File,
  type AbortLike,
  type ApiMode,
  type DeviceStartInfo,
} from './net';
import {
  clearSecrets,
  encryptionAvailable,
  loadLocalSettings,
  loadSecrets,
  saveLocalSettings,
  saveSecrets,
} from './store';
import {
  assertProjectRoot,
  listFilesTool,
  listTree,
  readFileTool,
  runCommandTool,
  searchFilesTool,
  writeFileTool,
} from './tools';
import { HttpRequestError, explainNetworkError } from '../shared/errors';
import type {
  AuthBeginInfo,
  AuthStatusInfo,
  ChatStreamEvent,
  DesktopState,
  HealthInfo,
  LlmMessage,
  PickedAttachment,
  UpdateInfo,
} from '../shared/types';
import type { AuthEvent, MainSettingsInfo, ProjectInfo } from './preload';

const APP_NAME = '703070-desktop';
const DEV_URL = process.env.DESKTOP_DEV_URL || '';

let mainWindow: BrowserWindow | null = null;
let currentProject: string | null = null;
let loginState: { cancelled: boolean } | null = null;
const activeStreams = new Map<string, AbortController>();

function userAgent(): string {
  return `${APP_NAME}/${app.getVersion()}`;
}

function persistPreferredBase(base: string | null): void {
  const settings = loadLocalSettings();
  settings.preferredBase = base;
  saveLocalSettings(settings);
}

function streamDebug(line: string): void {
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'stream-debug.log');
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
    try {
      if (fs.statSync(file).size > 512 * 1024) {
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(-256 * 1024), 'utf8');
      }
    } catch {
      // ignore
    }
  } catch {
    // ignore
  }
}

const apiClient = new ApiClient({
  onDebug: (line) => streamDebug(line),
  customBase: customBaseFromEnv(),
  preferredBase: loadLocalSettings().preferredBase,
  userAgent: userAgent(),
  onPreferredBase: (base) => persistPreferredBase(base),
});

function sendAuthEvent(ev: AuthEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('auth:event', ev);
  }
}

function sendChatEvent(ev: ChatStreamEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('chat:event', ev);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openExternalSafe(url: string): Promise<boolean> {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    await shell.openExternal(url);
    return true;
  } catch {
    return false;
  }
}

function validProjectOrNull(p: string | null): string | null {
  if (!p) return null;
  try {
    return assertProjectRoot(p);
  } catch {
    return null;
  }
}

function projectInfo(): ProjectInfo {
  if (!currentProject) return { path: null, tree: [] };
  try {
    return { path: currentProject, tree: listTree(currentProject) };
  } catch {
    currentProject = null;
    return { path: null, tree: [] };
  }
}

function requireProject(): string {
  if (!currentProject) throw new Error('Сначала открой папку проекта (кнопка «Открыть проект»).');
  return assertProjectRoot(currentProject);
}

function settingsInfo(): MainSettingsInfo {
  const local = loadLocalSettings();
  return {
    preferredBase: apiClient.bases[0] || local.preferredBase,
    lastProjectPath: currentProject,
    encryptedStorage: encryptionAvailable(),
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    customBase: customBaseFromEnv(),
  };
}

async function fetchUsername(token: string): Promise<string | null> {
  try {
    const me = await apiClient.getMe(token);
    if (me.status === 200 && me.data) {
      const user = (me.data as Record<string, unknown>).user as Record<string, unknown> | undefined;
      if (user && typeof user.username === 'string') return user.username;
    }
  } catch {
    // имя не критично для входа
  }
  return null;
}

async function ensureGatewayKey(token: string): Promise<string | null> {
  try {
    return await apiClient.getGatewayKey(token);
  } catch {
    return null;
  }
}

async function authStatus(): Promise<AuthStatusInfo> {
  const secrets = loadSecrets();
  const encrypted = encryptionAvailable();
  if (!secrets) {
    return { loggedIn: false, username: null, base: null, hasGatewayKey: false, encryptedStorage: encrypted };
  }
  try {
    const me = await apiClient.getMe(secrets.token);
    if (me.status === 200 && me.data) {
      const user = (me.data as Record<string, unknown>).user as Record<string, unknown> | undefined;
      return {
        loggedIn: true,
        username: user && typeof user.username === 'string' ? user.username : null,
        base: me.base,
        hasGatewayKey: Boolean(secrets.gatewayKey),
        encryptedStorage: secrets.encrypted,
      };
    }
    if (me.status === 401) {
      clearSecrets();
      return {
        loggedIn: false,
        username: null,
        base: me.base,
        hasGatewayKey: false,
        encryptedStorage: secrets.encrypted,
        reason: 'Сессия истекла или была отозвана (401). Войди заново.',
      };
    }
    return {
      loggedIn: false,
      username: null,
      base: me.base,
      hasGatewayKey: Boolean(secrets.gatewayKey),
      encryptedStorage: secrets.encrypted,
      reason: `Сервер ответил ${me.status}. Попробуй позже или войди заново.`,
    };
  } catch (err) {
    // Сеть недоступна: токен не трогаем, UI покажет офлайн-состояние и кнопку повтора.
    return {
      loggedIn: false,
      username: null,
      base: null,
      hasGatewayKey: Boolean(secrets.gatewayKey),
      encryptedStorage: secrets.encrypted,
      reason: explainNetworkError(err),
    };
  }
}

async function pollLoop(
  state: { cancelled: boolean },
  info: DeviceStartInfo,
): Promise<void> {
  const deadline = Date.now() + Math.min(info.expiresIn, 600) * 1000;
  const intervalMs = Math.max(1500, (info.interval || 2) * 1000);
  while (!state.cancelled && Date.now() < deadline) {
    // Сон с проверкой отмены каждые 400 мс
    const until = Date.now() + intervalMs;
    while (!state.cancelled && Date.now() < until) {
      await sleep(Math.min(400, Math.max(50, until - Date.now())));
    }
    if (state.cancelled) return;
    try {
      const data = await apiClient.devicePoll(info.base, info.deviceCode);
      const status = String(data.status || '');
      if (status === 'pending') {
        sendAuthEvent({ type: 'progress', message: 'Ожидаем подтверждения в браузере…' });
        continue;
      }
      if (status === 'approved') {
        const token = String(data.access_token || data.token || '');
        if (!token) {
          sendAuthEvent({ type: 'error', message: 'Сервер подтвердил вход, но не вернул токен.' });
          return;
        }
        // Сразу сохраняем токен, ключ подтянем следом
        saveSecrets(token, loadSecrets()?.gatewayKey ?? null);
        const username = await fetchUsername(token);
        const key = await ensureGatewayKey(token);
        if (key) saveSecrets(token, key);
        const secrets = loadSecrets();
        sendAuthEvent({
          type: 'loggedIn',
          username: username || undefined,
          hasGatewayKey: Boolean(key),
          encryptedStorage: secrets ? secrets.encrypted : false,
        });
        return;
      }
      if (status === 'expired' || status === 'denied') {
        sendAuthEvent({
          type: status === 'denied' ? 'error' : 'expired',
          message: status === 'denied' ? 'Вход был отклонён на странице подтверждения.' : 'Код входа истёк. Запроси новый.',
        });
        return;
      }
      sendAuthEvent({ type: 'progress', message: `Статус входа: ${status || '…'}` });
    } catch (err) {
      if (!state.cancelled) {
        sendAuthEvent({
          type: 'progress',
          message: `Не могу опросить сервер (${explainNetworkError(err)}) — продолжаю…`,
        });
      }
    }
  }
  if (!state.cancelled) {
    sendAuthEvent({ type: 'expired', message: 'Код входа истёк. Запроси новый.' });
  }
}

function expectedAssetName(): string | null {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === 'win32') return '703070-desktop-windows-x64-setup.exe';
  if (platform === 'darwin') return '703070-desktop-macos-universal.dmg';
  if (platform === 'linux') return `703070-desktop-linux-${arch === 'arm64' ? 'arm64' : 'x64'}.AppImage`;
  return null;
}

async function updateCheck(): Promise<UpdateInfo> {
  const currentVersion = app.getVersion();
  const apiUrl = 'https://api.github.com/repos/ujujkm337/703070-desktop/releases/latest';
  try {
    const res = await apiClient.fetchJsonAbsolute<Record<string, unknown>>(apiUrl, 15_000);
    if (res.status !== 200 || !res.data) {
      return {
        currentVersion,
        latestVersion: null,
        available: false,
        htmlUrl: null,
        assetName: null,
        assetUrl: null,
        checksumsUrl: null,
        error: `GitHub ответил ${res.status}. Проверь сеть и попробуй позже.`,
      };
    }
    const tag = String(res.data.tag_name || '').replace(/^v/, '');
    const assets = (Array.isArray(res.data.assets) ? res.data.assets : []) as Record<string, unknown>[];
    const want = expectedAssetName();
    let asset = want ? assets.find((a) => String(a.name) === want) : undefined;
    if (!asset && platformIs('win')) asset = assets.find((a) => /windows.*setup/i.test(String(a.name)));
    if (!asset) asset = assets.find((a) => String(a.name) === want);
    const latest = tag || null;
    const available = latest ? compareVersions(latest, currentVersion) > 0 : false;
    return {
      currentVersion,
      latestVersion: latest,
      available,
      htmlUrl: typeof res.data.html_url === 'string' ? res.data.html_url : null,
      assetName: asset ? String(asset.name) : null,
      assetUrl: asset && typeof asset.browser_download_url === 'string' ? String(asset.browser_download_url) : null,
      checksumsUrl: 'https://github.com/ujujkm337/703070-desktop/releases/latest/download/checksums.txt',
    };
  } catch (err) {
    return {
      currentVersion,
      latestVersion: null,
      available: false,
      htmlUrl: null,
      assetName: null,
      assetUrl: null,
      checksumsUrl: null,
      error: explainNetworkError(err),
    };
  }
}

function platformIs(kind: 'win' | 'mac' | 'linux'): boolean {
  if (kind === 'win') return process.platform === 'win32';
  if (kind === 'mac') return process.platform === 'darwin';
  return process.platform === 'linux';
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

async function pickAttachments(): Promise<PickedAttachment[]> {
  const result = await dialog.showOpenDialog(mainWindow!, {
    title: 'Прикрепить файлы',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Картинки и текст', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'txt', 'md', 'json', 'log', 'csv'] },
      { name: 'Все файлы', extensions: ['*'] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return [];
  const out: PickedAttachment[] = [];
  for (const filePath of result.filePaths.slice(0, 6)) {
    const name = path.basename(filePath);
    const ext = path.extname(name).slice(1).toLowerCase();
    const stat = fs.statSync(filePath);
    if (IMAGE_MIME[ext]) {
      if (stat.size > 2 * 1024 * 1024) throw new Error(`Картинка «${name}» больше 2 МБ — прикрепи меньшую.`);
      const data = fs.readFileSync(filePath);
      out.push({
        name,
        kind: 'image',
        size: stat.size,
        mime: IMAGE_MIME[ext],
        dataUrl: `data:${IMAGE_MIME[ext]};base64,${data.toString('base64')}`,
      });
    } else {
      if (stat.size > 512 * 1024) throw new Error(`Текстовый файл «${name}» больше 512 КБ.`);
      const buffer = fs.readFileSync(filePath);
      if (buffer.includes(0)) throw new Error(`Файл «${name}» выглядит как бинарный, его нельзя прикрепить как текст.`);
      out.push({ name, kind: 'text', size: stat.size, mime: 'text/plain', text: buffer.toString('utf8') });
    }
  }
  return out;
}

function createWindow(): void {
  const iconCandidates = [
    path.join(__dirname, '../../build/icon.png'),
    path.join(process.resourcesPath || '', 'icon.png'),
    path.join(app.getAppPath(), 'build/icon.png'),
  ];
  const icon = iconCandidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    title: '703070 — агент для программирования',
    backgroundColor: '#f2efe7',
    icon: icon || undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalSafe(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const isApp =
      url.startsWith('file://') || (DEV_URL !== '' && url.startsWith(DEV_URL));
    if (!isApp) {
      event.preventDefault();
      void openExternalSafe(url);
    }
  });

  if (DEV_URL) {
    void mainWindow.loadURL(DEV_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, '../../dist/index.html'));
  }
}

function registerIpc(): void {
  ipcMain.handle('settings:get', () => settingsInfo());
  ipcMain.handle('settings:setPreferredBase', (_e, base: string | null) => {
    apiClient.setPreferredBase(typeof base === 'string' ? base : null);
    persistPreferredBase(typeof base === 'string' ? base : null);
    return settingsInfo();
  });
  ipcMain.handle('settings:setApiMode', (_e, mode: ApiMode) => {
    if (mode === 'auto' || mode === 'primary' || mode === 'fallback') apiClient.setApiMode(mode);
  });

  ipcMain.handle('auth:status', () => authStatus());
  ipcMain.handle('auth:begin', async (): Promise<AuthBeginInfo> => {
    if (loginState) loginState.cancelled = true;
    const platform = `${process.platform} desktop ${app.getVersion()}`;
    const info = await apiClient.deviceStart(platform);
    const opened = await openExternalSafe(info.verificationUrl);
    const state = { cancelled: false };
    loginState = state;
    void pollLoop(state, info);
    return {
      userCode: info.userCode,
      verificationUrl: info.verificationUrl,
      expiresIn: info.expiresIn,
      interval: info.interval,
      base: info.base,
      opened,
    };
  });
  ipcMain.handle('auth:cancel', () => {
    if (loginState) loginState.cancelled = true;
    loginState = null;
  });
  ipcMain.handle('auth:logout', async () => {
    if (loginState) loginState.cancelled = true;
    loginState = null;
    const secrets = loadSecrets();
    if (secrets) await apiClient.logout(secrets.token);
    clearSecrets();
  });
  ipcMain.handle('auth:ensureKey', async () => {
    const secrets = loadSecrets();
    if (!secrets) return false;
    const key = await ensureGatewayKey(secrets.token);
    if (key) {
      saveSecrets(secrets.token, key);
      return true;
    }
    return false;
  });

  ipcMain.handle('shell:openExternal', (_e, url: string) => openExternalSafe(String(url || '')));
  ipcMain.handle('health:check', async (): Promise<HealthInfo> => apiClient.health());

  ipcMain.handle('project:current', () => projectInfo());
  ipcMain.handle('project:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Выбрать папку проекта',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    currentProject = assertProjectRoot(result.filePaths[0]);
    const settings = loadLocalSettings();
    settings.lastProjectPath = currentProject;
    saveLocalSettings(settings);
    return projectInfo();
  });
  ipcMain.handle('project:openPath', (_e, p: string) => {
    currentProject = assertProjectRoot(String(p || ''));
    const settings = loadLocalSettings();
    settings.lastProjectPath = currentProject;
    saveLocalSettings(settings);
    return projectInfo();
  });
  ipcMain.handle('project:tree', () => projectInfo());

  ipcMain.handle('tools:read', (_e, rel: string) => {
    const r = readFileTool(requireProject(), String(rel || ''));
    return { rel: r.rel, content: r.content, size: r.size, exists: r.exists };
  });
  ipcMain.handle('tools:list', (_e, rel: string) => listFilesTool(requireProject(), String(rel || '')));
  ipcMain.handle('tools:search', (_e, query: string) => searchFilesTool(requireProject(), String(query || '')));
  ipcMain.handle('tools:write', (_e, args: { path: string; content: string }) => {
    const r = writeFileTool(requireProject(), String(args.path || ''), String(args.content ?? ''));
    return { rel: r.rel, size: r.size, created: r.created };
  });
  ipcMain.handle('tools:run', (_e, args: { command: string; dangerConfirmed: boolean }) =>
    runCommandTool(requireProject(), String(args.command || ''), {
      dangerConfirmed: Boolean(args.dangerConfirmed),
    }),
  );

  ipcMain.handle('attachments:pick', () => pickAttachments());

  ipcMain.handle('chat:start', async (_e, args: { streamId: string; messages: LlmMessage[] }) => {
    const streamId = String(args.streamId || '');
    const controller = new AbortController();
    activeStreams.set(streamId, controller);
    const secrets = loadSecrets();
    try {
      const final = await apiClient.chatStream({
        messages: args.messages,
        apiKey: secrets?.gatewayKey || undefined,
        signal: controller.signal as unknown as AbortLike,
        onChunk: (chunk) => sendChatEvent({ streamId, type: 'chunk', payload: chunk }),
        onStatus: (message) => sendChatEvent({ streamId, type: 'status', message }),
      });
      sendChatEvent({ streamId, type: 'done' });
      return final;
    } catch (err) {
      const abortErr = err as { name?: string };
      if (controller.signal.aborted || abortErr?.name === 'AbortError') {
        const e = new Error('Генерация остановлена пользователем');
        e.name = 'AbortError';
        throw e;
      }
      if (err instanceof HttpRequestError) throw new Error(err.message);
      throw new Error(explainNetworkError(err));
    } finally {
      activeStreams.delete(streamId);
    }
  });
  ipcMain.handle('chat:cancel', (_e, streamId: string) => {
    const c = activeStreams.get(String(streamId || ''));
    if (c) {
      try {
        c.abort();
      } catch {
        // ignore
      }
    }
  });

  ipcMain.handle('update:check', () => updateCheck());
  ipcMain.handle('update:verifyFile', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Выбрать скачанный файл для проверки SHA-256',
      properties: ['openFile'],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const filePath = result.filePaths[0];
    const fileName = path.basename(filePath);
    const hash = await sha256File(filePath);
    let expected: string | null = null;
    try {
      const sums = await apiClient.fetchTextAbsolute(
        'https://github.com/ujujkm337/703070-desktop/releases/latest/download/checksums.txt',
        15_000,
      );
      if (sums.status === 200) {
        for (const line of sums.text.split('\n')) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2 && parts[1].replace(/^\*/, '') === fileName) {
            expected = parts[0].toLowerCase();
            break;
          }
        }
      }
    } catch {
      // expected останется null — UI честно покажет только хэш файла
    }
    return { fileName, hash, expected, match: expected ? expected === hash : null };
  });

  ipcMain.handle('state:getRemote', async () => {
    const secrets = loadSecrets();
    if (!secrets) throw new Error('Сначала войди в аккаунт.');
    const res = await apiClient.desktopStateGet(secrets.token);
    if (res.status === 401) throw new Error('Сессия истекла (401). Войди заново.');
    if (res.status < 200 || res.status >= 300 || !res.data) {
      throw new Error(`Сервер вернул ${res.status} при загрузке состояния.`);
    }
    return res.data as Record<string, unknown>;
  });
  ipcMain.handle('state:putRemote', async (_e, state: DesktopState) => {
    const secrets = loadSecrets();
    if (!secrets) throw new Error('Сначала войди в аккаунт.');
    const res = await apiClient.desktopStatePut(secrets.token, state);
    if (res.status === 401) throw new Error('Сессия истекла (401). Войди заново.');
    if (res.status === 413) {
      throw new Error('Состояние чатов больше лимита сервера (~900 КБ). Удали старые чаты с длинными логами.');
    }
    if (res.status < 200 || res.status >= 300 || !res.data) {
      throw new Error(`Сервер вернул ${res.status} при сохранении состояния.`);
    }
    return res.data as Record<string, unknown>;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(() => {
  currentProject = validProjectOrNull(loadLocalSettings().lastProjectPath);
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: '703070',
          submenu: [
            { role: 'about' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        },
        {
          label: 'Правка',
          submenu: [
            { role: 'undo' },
            { role: 'redo' },
            { type: 'separator' },
            { role: 'cut' },
            { role: 'copy' },
            { role: 'paste' },
            { role: 'selectAll' },
          ],
        },
        { role: 'windowMenu' },
      ]),
    );
  } else {
    Menu.setApplicationMenu(null);
  }

  if (!DEV_URL) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'self'; form-action 'none'",
          ],
        },
      });
    });
  }

  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// safeStorage в некоторых Linux-окружениях без keyring недоступен — это нормально,
// store.ts честно откатится на файл 0600.
void safeStorage;
