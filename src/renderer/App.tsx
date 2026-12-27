import React, { useCallback, useEffect, useRef, useState } from 'react';
import RichText from './markdown';
import { LiveAccumulator, StreamInterruptedError, runAgentLoop, type StreamPartial } from './agent';
import { unifiedDiff } from '../shared/diff';
import { toUserErrorMessage } from '../shared/errors';
import { assessCommand, truncateChars } from '../shared/tools';
import { FALLBACK_BASE, PRIMARY_BASE } from '../shared/api';
import type {
  AuthBeginInfo,
  AuthStatusInfo,
  ChatFinalResult,
  DesktopSettings,
  DesktopState,
  HealthInfo,
  LlmMessage,
  PickedAttachment,
  StoredChat,
  StoredMessage,
  ThemeName,
  ToolEvent,
  TreeNode,
  UpdateInfo,
} from '../shared/types';
import { DEFAULT_SETTINGS } from '../shared/types';
import type { MainSettingsInfo, ProjectInfo, ReadToolResult, VerifyResult } from '../main/preload';

const LOCAL_KEY = '703070-desktop-state-v1';
const MAX_HISTORY_MESSAGES = 30;

function makeId(prefix: string): string {
  const rand = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

function emptyChat(): StoredChat {
  const now = Date.now();
  return { id: makeId('chat'), title: 'Новый чат', messages: [], createdAt: now, updatedAt: now };
}

interface LocalSnapshot {
  savedAt: number;
  state: {
    chats: StoredChat[];
    activeId: string | null;
    settings: DesktopSettings;
    projectPath: string | null;
  };
}

function loadLocal(): LocalSnapshot {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as LocalSnapshot;
      if (parsed && parsed.state && Array.isArray(parsed.state.chats)) {
        const chats = parsed.state.chats.filter(
          (c): c is StoredChat => Boolean(c && typeof c.id === 'string' && Array.isArray(c.messages)),
        );
        if (chats.length > 0) {
          return {
            savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
            state: {
              chats,
              activeId: typeof parsed.state.activeId === 'string' ? parsed.state.activeId : chats[0].id,
              settings: { ...DEFAULT_SETTINGS, ...(parsed.state.settings || {}) },
              projectPath: parsed.state.projectPath || null,
            },
          };
        }
      }
    }
  } catch {
    // повреждённый локальный стейт — начнём с чистого
  }
  const chat = emptyChat();
  return {
    savedAt: 0,
    state: { chats: [chat], activeId: chat.id, settings: { ...DEFAULT_SETTINGS }, projectPath: null },
  };
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString('ru-RU', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function formatSize(bytes?: number): string {
  if (typeof bytes !== 'number') return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function hostLabel(base: string | null): string {
  if (!base) return '—';
  try {
    return new URL(base).hostname;
  } catch {
    return base;
  }
}

function baseKindLabel(base: string | null): string {
  if (!base) return 'нет соединения';
  if (base === PRIMARY_BASE) return 'основной хост';
  if (base === FALLBACK_BASE) return 'запасной хост workers.dev';
  return 'свой хост';
}

function sanitizeForSync(chats: StoredChat[]): StoredChat[] {
  return chats.map((chat) => ({
    ...chat,
    messages: chat.messages.map((m) => ({
      ...m,
      toolEvents: m.toolEvents?.map((ev) => ({
        ...ev,
        resultPreview: ev.resultPreview ? truncateChars(ev.resultPreview, 1500) : undefined,
        resultText: undefined,
        diff: ev.diff ? truncateChars(ev.diff, 3000) : undefined,
      })),
    })),
  }));
}

function flattenTree(nodes: TreeNode[], limit = 220): string[] {
  const out: string[] = [];
  const walk = (list: TreeNode[]): void => {
    for (const node of list) {
      if (out.length >= limit) return;
      out.push(node.type === 'dir' ? `${node.rel}/` : node.rel);
      if (node.children) walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

function argString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  return typeof v === 'string' ? v : v == null ? '' : String(v);
}

interface WriteConfirmState {
  path: string;
  diff: string;
  isNew: boolean;
  resolve: (v: boolean) => void;
}

interface CommandConfirmState {
  command: string;
  cwd: string;
  dangerous: boolean;
  reason?: string;
  resolve: (v: boolean) => void;
}

function TreeView({
  nodes,
  depth,
  selectedRel,
  onFile,
}: {
  nodes: TreeNode[];
  depth: number;
  selectedRel: string | null;
  onFile: (rel: string) => void;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const initial = new Set<string>();
    const collect = (list: TreeNode[], d: number) => {
      if (d > 1) return;
      for (const n of list) {
        if (n.type === 'dir') {
          initial.add(n.rel);
          if (n.children) collect(n.children, d + 1);
        }
      }
    };
    collect(nodes, 0);
    setExpanded(initial);
  }, [nodes]);

  const toggle = (rel: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(rel)) next.delete(rel);
      else next.add(rel);
      return next;
    });
  };

  return (
    <div>
      {nodes.map((node) => {
        const isDir = node.type === 'dir';
        const isOpen = expanded.has(node.rel);
        return (
          <div key={node.rel}>
            <div
              className={`tree-row ${selectedRel === node.rel ? 'selected' : ''}`}
              style={{ paddingLeft: `${6 + depth * 14}px` }}
              onClick={() => {
                if (isDir) toggle(node.rel);
                else onFile(node.rel);
              }}
              title={node.rel}
            >
              <span className="tree-toggle">{isDir ? (isOpen ? '▾' : '▸') : ''}</span>
              <span className="tree-kind">{isDir ? 'DIR' : 'FILE'}</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{node.name}</span>
              {!isDir && node.size != null ? (
                <span className="mono" style={{ fontSize: 9, color: 'var(--muted)', marginLeft: 'auto' }}>
                  {formatSize(node.size)}
                </span>
              ) : null}
            </div>
            {isDir && isOpen && node.children ? (
              <TreeView nodes={node.children} depth={depth + 1} selectedRel={selectedRel} onFile={onFile} />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export default function App() {
  const desktop = (typeof window !== 'undefined' ? window.desktop : undefined) as
    | import('../main/preload').DesktopApi
    | undefined;

  const initialLocalRef = useRef<LocalSnapshot | null>(null);
  if (!initialLocalRef.current) initialLocalRef.current = loadLocal();
  const initialLocal = initialLocalRef.current;

  const [settings, setSettings] = useState<DesktopSettings>(initialLocal.state.settings);
  const [chats, setChats] = useState<StoredChat[]>(initialLocal.state.chats);
  const [activeId, setActiveId] = useState<string | null>(initialLocal.state.activeId);
  const [projectPath, setProjectPath] = useState<string | null>(initialLocal.state.projectPath);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [treeVersion, setTreeVersion] = useState(0);

  const [auth, setAuth] = useState<AuthStatusInfo | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [mainInfo, setMainInfo] = useState<MainSettingsInfo | null>(null);
  const [conn, setConn] = useState<HealthInfo | null>(null);
  const [connChecking, setConnChecking] = useState(false);

  const [input, setInput] = useState('');
  const [composerAttachments, setComposerAttachments] = useState<PickedAttachment[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [streamNote, setStreamNote] = useState('');
  const [waitSec, setWaitSec] = useState(0);
  const [preview, setPreview] = useState<ReadToolResult | null>(null);

  const [showLogin, setShowLogin] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showInspector, setShowInspector] = useState(true);
  const [loginInfo, setLoginInfo] = useState<AuthBeginInfo | null>(null);
  const [loginProgress, setLoginProgress] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [logoutArmed, setLogoutArmed] = useState(false);

  const [writeConfirm, setWriteConfirm] = useState<WriteConfirmState | null>(null);
  const [commandConfirm, setCommandConfirm] = useState<CommandConfirmState | null>(null);
  const [dangerText, setDangerText] = useState('');

  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [verifyInfo, setVerifyInfo] = useState<VerifyResult | null>(null);
  const [verifyBusy, setVerifyBusy] = useState(false);

  const chatsRef = useRef(chats);
  const activeIdRef = useRef(activeId);
  const settingsRef = useRef(settings);
  const projectPathRef = useRef(projectPath);
  const authRef = useRef<AuthStatusInfo | null>(null);
  const localSavedAtRef = useRef(initialLocal.savedAt);
  const remoteReadyRef = useRef(false);
  const autoLoginShownRef = useRef(false);
  const abortRef = useRef(false);
  const currentStreamIdRef = useRef<string | null>(null);
  const currentAssistantIdRef = useRef<string | null>(null);
  const attachmentDataRef = useRef<Map<string, PickedAttachment[]>>(new Map());
  const projectDirtyRef = useRef(false);
  const syncFailRef = useRef(0);
  const syncRetryAtRef = useRef(0);
  const syncRetryTimerRef = useRef<number | null>(null);

  const messagesRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    chatsRef.current = chats;
  }, [chats]);
  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  useEffect(() => {
    projectPathRef.current = projectPath;
  }, [projectPath]);
  useEffect(() => {
    authRef.current = auth;
  }, [auth]);

  // тема
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
  }, [settings.theme]);

  // локальное сохранение
  useEffect(() => {
    if (!desktop) return;
    const savedAt = Date.now();
    localSavedAtRef.current = savedAt;
    try {
      const snapshot: LocalSnapshot = {
        savedAt,
        state: { chats, activeId, settings, projectPath },
      };
      localStorage.setItem(LOCAL_KEY, JSON.stringify(snapshot));
    } catch {
      // localStorage переполнен — чаты живут в памяти и в аккаунте
    }
  }, [chats, activeId, settings, projectPath, desktop]);

  const showToast = useCallback((text: string) => {
    setToast(text);
    window.setTimeout(() => setToast((cur) => (cur === text ? null : cur)), 3600);
  }, []);

  const buildStateSnapshot = useCallback((): DesktopState => ({
    version: 1,
    chats: sanitizeForSync(chatsRef.current),
    activeId: activeIdRef.current,
    settings: settingsRef.current,
    projectPath: projectPathRef.current,
    updatedAt: Date.now(),
  }), []);

  const pushRemote = useCallback(async (): Promise<void> => {
    if (!desktop || !authRef.current?.loggedIn) return;
    try {
      const res = await desktop.remoteStatePut(buildStateSnapshot());
      const updatedAt = res.updatedAt;
      if (typeof updatedAt === 'number') localSavedAtRef.current = updatedAt;
      syncFailRef.current = 0;
      if (syncRetryTimerRef.current !== null) {
        window.clearTimeout(syncRetryTimerRef.current);
        syncRetryTimerRef.current = null;
      }
      setSyncError(null);
    } catch (err) {
      syncFailRef.current += 1;
      const delay = Math.min(120_000, 4000 * 2 ** Math.min(5, syncFailRef.current));
      syncRetryAtRef.current = Date.now() + delay;
      setSyncError(`${toUserErrorMessage(err)} (повтор через ${Math.round(delay / 1000)} с)`);
      if (syncRetryTimerRef.current !== null) window.clearTimeout(syncRetryTimerRef.current);
      syncRetryTimerRef.current = window.setTimeout(() => {
        syncRetryTimerRef.current = null;
        void pushRemote();
      }, delay);
    }
  }, [desktop, buildStateSnapshot]);


  const pullRemote = useCallback(async (): Promise<void> => {
    if (!desktop || !authRef.current?.loggedIn) return;
    remoteReadyRef.current = false;
    try {
      const data = await desktop.remoteStateGet();
      const remote = data.state as DesktopState | undefined;
      if (remote && Array.isArray(remote.chats) && remote.chats.length > 0) {
        if ((remote.updatedAt || 0) >= localSavedAtRef.current) {
          setChats(remote.chats);
          if (remote.activeId) setActiveId(remote.activeId);
          if (remote.settings) setSettings({ ...DEFAULT_SETTINGS, ...remote.settings });
          if (typeof remote.updatedAt === 'number') localSavedAtRef.current = remote.updatedAt;
          if (remote.projectPath) {
            try {
              const info = await desktop.projectOpenPath(remote.projectPath);
              setProjectPath(info.path);
              setTree(info.tree);
              setTreeVersion((v) => v + 1);
            } catch {
              // папка с другого устройства на этой машине может не существовать
            }
          }
        } else {
          await pushRemote();
        }
      } else {
        await pushRemote();
      }
      remoteReadyRef.current = true;
    } catch (err) {
      remoteReadyRef.current = true;
      setSyncError(toUserErrorMessage(err));
    }
  }, [desktop, pushRemote]);

  // debounce-синхронизация в аккаунт (с backoff при ошибках, чтобы не спамить сервер)
  useEffect(() => {
    if (!auth?.loggedIn || !remoteReadyRef.current) return;
    const now = Date.now();
    const retryWait = syncRetryAtRef.current > now ? syncRetryAtRef.current - now : 0;
    const wait = Math.min(120_000, Math.max(1500, retryWait));
    const timer = window.setTimeout(() => {
      void pushRemote();
    }, wait);
    return () => window.clearTimeout(timer);
  }, [chats, activeId, settings, projectPath, auth, pushRemote]);


  const checkHealth = useCallback(async (): Promise<HealthInfo | null> => {
    if (!desktop) return null;
    setConnChecking(true);
    try {
      const info = await desktop.healthCheck();
      setConn(info);
      return info;
    } catch (err) {
      const info: HealthInfo = {
        ok: false,
        base: null,
        tried: [],
        error: toUserErrorMessage(err),
      };
      setConn(info);
      return info;
    } finally {
      setConnChecking(false);
    }
  }, [desktop]);

  const refreshProjectInfo = useCallback(
    async (info: ProjectInfo): Promise<void> => {
      setProjectPath(info.path);
      setTree(info.tree);
      setTreeVersion((v) => v + 1);
    },
    [],
  );

  // первичная загрузка
  useEffect(() => {
    if (!desktop) return;
    let cancelled = false;
    void (async () => {
      try {
        const info = await desktop.getSettings();
        if (cancelled) return;
        setMainInfo(info);
        await desktop.setApiMode(settingsRef.current.apiMode).catch(() => undefined);
        const project = await desktop.projectCurrent().catch(() => null);
        if (project && !cancelled) void refreshProjectInfo(project);
      } catch {
        // настройки main не критичны для UI
      }
      void checkHealth();
      try {
        const status = await desktop.authStatus();
        if (cancelled) return;
        authRef.current = status;
        setAuth(status);
        setAuthChecked(true);
        if (status.loggedIn) {
          if (!status.hasGatewayKey) {
            const got = await desktop.authEnsureKey().catch(() => false);
            if (got && !cancelled) {
              setAuth((prev) => (prev ? { ...prev, hasGatewayKey: true } : prev));
              if (authRef.current) authRef.current = { ...authRef.current, hasGatewayKey: true };
            }
          }
          void pullRemote();
        }
      } catch (err) {
        if (!cancelled) {
          setAuthChecked(true);
          setBanner(toUserErrorMessage(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop]);

  // события логина из main
  useEffect(() => {
    if (!desktop) return;
    const off = desktop.onAuthEvent((ev) => {
      if (ev.type === 'progress') {
        setLoginProgress(ev.message || '');
      } else if (ev.type === 'loggedIn') {
        const status: AuthStatusInfo = {
          loggedIn: true,
          username: ev.username || null,
          base: loginInfo?.base || null,
          hasGatewayKey: Boolean(ev.hasGatewayKey),
          encryptedStorage: Boolean(ev.encryptedStorage),
        };
        authRef.current = status;
        setAuth(status);
        setLoginInfo(null);
        setShowLogin(false);
        setLoginBusy(false);
        setLoginProgress('');
        showToast(status.username ? `Вход выполнен: ${status.username}` : 'Вход выполнен');
        void pullRemote();
      } else if (ev.type === 'error') {
        setLoginProgress(ev.message || 'Ошибка входа.');
        setLoginBusy(false);
      } else if (ev.type === 'expired') {
        setLoginProgress(ev.message || 'Код истёк. Запроси новый.');
        setLoginBusy(false);
      } else if (ev.type === 'cancelled') {
        setLoginBusy(false);
      }
    });
    return off;
    // loginInfo намеренно читаем «свежим» через замыкание события; зависимость не нужна
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop, pullRemote, showToast]);

  // автопоказ входа при первом запуске без аккаунта
  useEffect(() => {
    if (authChecked && auth && !auth.loggedIn && !autoLoginShownRef.current) {
      autoLoginShownRef.current = true;
      setShowLogin(true);
    }
  }, [authChecked, auth]);

  // автопрокрутка сообщений
  const activeChat = chats.find((c) => c.id === activeId) || chats[0] || null;
  const activeMessages = activeChat?.messages || [];
  const lastMessageLen = activeMessages.length
    ? (activeMessages[activeMessages.length - 1].content || '').length +
      (activeMessages[activeMessages.length - 1].toolEvents?.length || 0)
    : 0;
  useEffect(() => {
    const el = messagesRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 220;
    if (nearBottom || !streaming) el.scrollTop = el.scrollHeight;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, activeMessages.length, lastMessageLen, streaming]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(160, Math.max(52, ta.scrollHeight))}px`;
  }, [input]);

  useEffect(() => {
    if (commandConfirm) setDangerText('');
  }, [commandConfirm]);

  useEffect(() => {
    if (!streaming) {
      setWaitSec(0);
      return undefined;
    }
    const t = window.setInterval(() => setWaitSec((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [streaming]);

  if (!desktop) {
    return (
      <div className="fatal">
        <div className="fatal-card">
          <div className="empty-logo">
            703070<span className="dot">.</span>
          </div>
          <p>
            Это окно открыто в обычном браузере. Десктопное приложение работает через Electron —
            запусти <span className="mono">npm run dev:electron</span> или установи собранный
            релиз с GitHub.
          </p>
        </div>
      </div>
    );
  }

  const loggedIn = Boolean(auth?.loggedIn);

  function updateChatMessages(chatId: string, updater: (msgs: StoredMessage[]) => StoredMessage[]): void {
    setChats((prev) =>
      prev.map((c) =>
        c.id === chatId ? { ...c, messages: updater(c.messages), updatedAt: Date.now() } : c,
      ),
    );
  }

  function updateAssistant(partial: (m: StoredMessage) => StoredMessage): void {
    const chatId = activeIdRef.current;
    const assistantId = currentAssistantIdRef.current;
    if (!chatId || !assistantId) return;
    updateChatMessages(chatId, (msgs) =>
      msgs.map((m) => (m.id === assistantId ? partial(m) : m)),
    );
  }

  function appendToolEvent(ev: ToolEvent): void {
    updateAssistant((m) => ({ ...m, toolEvents: [...(m.toolEvents || []), ev] }));
  }

  function patchToolEvent(id: string, patch: Partial<ToolEvent>): void {
    updateAssistant((m) => ({
      ...m,
      toolEvents: (m.toolEvents || []).map((e) => (e.id === id ? { ...e, ...patch } : e)),
    }));
  }

  function askWriteConfirm(req: Omit<WriteConfirmState, 'resolve'>): Promise<boolean> {
    return new Promise((resolve) => {
      setWriteConfirm({ ...req, resolve });
    });
  }

  function askCommandConfirm(req: Omit<CommandConfirmState, 'resolve'>): Promise<boolean> {
    return new Promise((resolve) => {
      setCommandConfirm({ ...req, resolve });
    });
  }

  function buildSystemPrompt(): string {
    const project = projectPathRef.current;
    const fileNames = flattenTree(tree, 220);
    return [
      'Ты — 703070, десктопный ИИ-агент для программирования. Отвечай на русском языке, если пользователь не попросил иначе.',
      project
        ? `Рабочая папка проекта: ${project}`
        : 'Папка проекта не открыта. Ты можешь отвечать на вопросы, но инструменты файлов и команд не сработают, пока пользователь не откроет проект.',
      fileNames.length
        ? `Файлы проекта (первые ${fileNames.length}):\n${fileNames.join('\n')}`
        : 'Список файлов проекта пуст или папка не открыта.',
      'Правила: чтобы узнать содержимое файла, используй read_file/search_files, не выдумывай код. Для записи используй write_file — пользователь увидит diff и подтвердит. Команды shell (run_command) тоже подтверждаются пользователем. После инструментов дай короткий итоговый ответ на русском и код в fenced-блоках с языком.',
    ].join('\n\n');
  }

  function buildUserLlmContent(msg: StoredMessage): string | import('../shared/types').ContentPart[] {
    const picked = attachmentDataRef.current.get(msg.id) || [];
    let text = msg.content;
    const images: PickedAttachment[] = [];
    for (const meta of msg.attachments || []) {
      const found = picked.find((p) => p.name === meta.name && p.kind === meta.kind);
      if (!found) {
        text += `\n[файл «${meta.name}» прикреплён ранее и больше недоступен в этой сессии]`;
      } else if (found.kind === 'text') {
        text += `\n\n--- Прикреплённый файл: ${meta.name} ---\n${truncateChars(found.text || '', 20_000)}`;
      } else if (found.dataUrl) {
        images.push(found);
        text += `\n[изображение «${meta.name}» приложено к этому сообщению]`;
      }
    }
    if (images.length === 0) return text;
    return [
      { type: 'text', text },
      ...images.map((img) => ({
        type: 'image_url' as const,
        image_url: { url: img.dataUrl || '' },
      })),
    ];
  }

  function historyToLlm(chat: StoredChat, opts: { excludeId?: string } = {}): LlmMessage[] {
    const recent = chat.messages.slice(-MAX_HISTORY_MESSAGES);
    const out: LlmMessage[] = [];
    for (const m of recent) {
      if (opts.excludeId && m.id === opts.excludeId) continue;
      if (m.role === 'user') {
        out.push({ role: 'user', content: buildUserLlmContent(m) });
      } else {
        // Оборванные и неудавшиеся ответы не попадают в контекст: иначе тексты
        // ошибок уезжают провайдеру как будто это настоящие реплики ассистента.
        if (m.interrupted) continue;
        if (m.error && !m.stopped) continue;
        if (!m.content && !m.stopped) continue;
        out.push({
          role: 'assistant',
          content: m.content ? m.content : null,
        });
      }
    }
    return out;
  }


  async function beginLogin(): Promise<void> {
    setLoginBusy(true);
    setLoginProgress('Запрашиваем одноразовый код входа у сервера…');
    try {
      const info = await desktop!.authBegin();
      setLoginInfo(info);
      setLoginProgress(
        info.opened
          ? 'Открыли браузер со страницей входа. Если окно не открылось — открой ссылку ниже вручную.'
          : 'Браузер не открылся автоматически — скопируй ссылку ниже в браузер.',
      );
    } catch (err) {
      setLoginBusy(false);
      setLoginProgress('');
      setBanner(toUserErrorMessage(err));
    }
  }

  async function cancelLogin(): Promise<void> {
    await desktop!.authCancel().catch(() => undefined);
    setLoginInfo(null);
    setLoginBusy(false);
    setLoginProgress('');
  }

  async function doLogout(): Promise<void> {
    setLogoutArmed(false);
    await desktop!.authLogout().catch(() => undefined);
    remoteReadyRef.current = false;
    const status: AuthStatusInfo = {
      loggedIn: false,
      username: null,
      base: null,
      hasGatewayKey: false,
      encryptedStorage: auth?.encryptedStorage || false,
      reason: 'Вышел из аккаунта на этом устройстве. Локальные чаты остались на диске.',
    };
    authRef.current = status;
    setAuth(status);
    setShowSettings(false);
    autoLoginShownRef.current = true;
    setShowLogin(true);
    showToast('Выполнен выход. Токен устройства отозван на сервере.');
  }

  function newChat(): void {
    if (streaming) return;
    const chat = emptyChat();
    setChats((prev) => [chat, ...prev]);
    setActiveId(chat.id);
    setPreview(null);
  }

  function deleteChat(id: string): void {
    if (streaming) return;
    setChats((prev) => {
      const next = prev.filter((c) => c.id !== id);
      const result = next.length > 0 ? next : [emptyChat()];
      if (activeIdRef.current === id) setActiveId(result[0].id);
      return result;
    });
  }

  async function chooseProject(): Promise<void> {
    try {
      const info = await desktop!.projectChoose();
      if (!info) return;
      await refreshProjectInfo(info);
      setPreview(null);
      showToast(info.path ? `Проект открыт: ${info.path}` : 'Проект закрыт');
    } catch (err) {
      setBanner(toUserErrorMessage(err));
    }
  }

  async function refreshTree(): Promise<void> {
    try {
      const info = await desktop!.projectTree();
      await refreshProjectInfo(info);
    } catch (err) {
      setBanner(toUserErrorMessage(err));
    }
  }

  async function pickComposerAttachments(): Promise<void> {
    try {
      const picked = await desktop!.pickAttachments();
      if (picked.length > 0) setComposerAttachments((prev) => [...prev, ...picked]);
    } catch (err) {
      setBanner(toUserErrorMessage(err));
    }
  }

  async function openPreview(rel: string): Promise<void> {
    try {
      const res = await desktop!.toolRead(rel);
      setPreview(res);
    } catch (err) {
      setBanner(toUserErrorMessage(err));
    }
  }

  async function streamViaIpc(
    messages: LlmMessage[],
    onDelta: (d: { content: string; reasoning: string }) => void,
    onStatus?: (note: string) => void,
  ): Promise<ChatFinalResult> {
    const streamId = makeId('stream');
    currentStreamIdRef.current = streamId;
    const acc = new LiveAccumulator();
    // Renderer-side watchdog: even if the main process / IPC / provider hangs
    // without emitting anything, the UI must leave "СТРИМИНГ…" and offer
    // "Продолжить ответ" with whatever text already arrived.
    // Ждём первый токен не дольше, чем main-процесс (180 с): до прогресса
    // молчание — это ещё не зависший поток, а медленный провайдер. После
    // первого прогресса тишина >25 с означает зависание (основной сторож в
    // main срабатывает на 20 с; этот — страховка от зависшего IPC/процесса).
    const FIRST_WATCHDOG_MS = 190_000;
    const STREAM_IDLE_WATCHDOG_MS = 25_000;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let sawProgress = false;
    let armIdle: () => void = () => {};
    const watchdogPromise = new Promise<never>((_, reject) => {
      armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          const err = new Error('Поток не отвечает — принудительно завершаю частичный ответ.') as Error & {
            name: string;
            partial?: { content: string; reasoning: string };
          };
          err.name = 'StreamWatchdogError';
          err.partial = { content: acc.content, reasoning: acc.reasoning };
          try {
            if (currentStreamIdRef.current === streamId) void desktop?.chatCancel(streamId);
          } catch {
            // ignore
          }
          reject(err);
        }, sawProgress ? STREAM_IDLE_WATCHDOG_MS : FIRST_WATCHDOG_MS);
      };
      armIdle();
    });
    const off = desktop!.onChatEvent((ev) => {
      if (ev.streamId !== streamId) return;
      if (ev.type === 'status') {
        onStatus?.(ev.message);
        return;
      }
      if (ev.type !== 'chunk') return;
      const delta = acc.applyChunk(ev.payload);
      let hasToolCalls = false;
      try {
        hasToolCalls = JSON.stringify(ev.payload).includes('"tool_calls"');
      } catch {
        hasToolCalls = false;
      }
      if (delta.content || delta.reasoning || hasToolCalls) {
        sawProgress = true;
      }
      // Любой чанк от main (включая служебный маркер сегмента) — признак
      // живого канала: сторож не должен рубить сборку длинного ответа.
      armIdle();
      if (delta.content || delta.reasoning) onDelta(delta);
    });
    try {
      const finalRaw = await Promise.race([desktop!.chatStart(streamId, messages), watchdogPromise]);
      return acc.finish(finalRaw);
    } catch (err) {
      // Текст до обрыва живёт в аккумуляторе рендерера — пробрасываем его наверх,
      // чтобы UI показал частичный ответ и кнопку «Продолжить».
      const partial = { content: acc.content, reasoning: acc.reasoning };
      const aborted = err instanceof Error && err.name === 'AbortError';
      if (!aborted && (partial.content || partial.reasoning) && err && typeof err === 'object') {
        (err as { partial?: typeof partial }).partial = partial;
      }
      throw err;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      off();
      if (currentStreamIdRef.current === streamId) currentStreamIdRef.current = null;
    }
  }


  async function executeToolFromModel(
    name: string,
    args: Record<string, unknown>,
    callId: string,
  ): Promise<string> {
    const argsText = truncateChars(JSON.stringify(args), 600);
    appendToolEvent({ id: callId, name, argsText, status: 'running' });
    const finish = (status: ToolEvent['status'], result: string, extra?: Partial<ToolEvent>) => {
      patchToolEvent(callId, {
        status,
        resultPreview: truncateChars(result, 6000),
        ...extra,
      });
    };
    try {
      if (name === 'read_file') {
        const rel = argString(args, 'path');
        const res = await desktop!.toolRead(rel);
        if (!res.exists) {
          finish('error', `Файл не найден: ${rel}`);
          return JSON.stringify({ error: `Файл не найден: ${rel}` });
        }
        finish('done', res.content.slice(0, 6000));
        return JSON.stringify({ path: res.rel, content: res.content });
      }
      if (name === 'list_files') {
        const rel = argString(args, 'path');
        const list = await desktop!.toolList(rel);
        const text = JSON.stringify(list);
        finish('done', text.slice(0, 6000));
        return text;
      }
      if (name === 'search_files') {
        const query = argString(args, 'query');
        const hits = await desktop!.toolSearch(query);
        const text = hits.length
          ? hits.map((h) => `${h.path}:${h.line}: ${h.text}`).join('\n')
          : `Ничего не найдено по запросу «${query}».`;
        finish('done', text.slice(0, 6000));
        return text;
      }
      if (name === 'write_file') {
        const rel = argString(args, 'path');
        const content = typeof args.content === 'string' ? args.content : '';
        const root = projectPathRef.current;
        if (!root) {
          finish('denied', 'Папка проекта не открыта.');
          return JSON.stringify({ error: 'Сначала открой папку проекта.' });
        }
        let current = '';
        let exists = false;
        try {
          const existing = await desktop!.toolRead(rel);
          current = existing.content;
          exists = existing.exists;
        } catch (err) {
          const message = toUserErrorMessage(err);
          finish('error', message);
          return JSON.stringify({ error: message });
        }
        const diff = unifiedDiff(current, content, rel);
        const confirmed = await askWriteConfirm({ path: rel, diff: truncateChars(diff, 60_000), isNew: !exists });
        if (!confirmed) {
          finish('denied', 'Пользователь отклонил запись после просмотра diff.', { diff: truncateChars(diff, 8000), path: rel });
          return JSON.stringify({ error: 'Пользователь отклонил запись файла после просмотра diff. Не повторяй ту же запись без изменений.' });
        }
        const res = await desktop!.toolWrite(rel, content);
        projectDirtyRef.current = true;
        finish('done', `${res.created ? 'Создан' : 'Обновлён'} файл ${res.rel} (${formatSize(res.size)})`, {
          diff: truncateChars(diff, 8000),
          path: res.rel,
        });
        return JSON.stringify({ ok: true, path: res.rel, size: res.size, created: res.created });
      }
      if (name === 'run_command') {
        const command = argString(args, 'command');
        const root = projectPathRef.current;
        if (!root) {
          finish('denied', 'Папка проекта не открыта.', { command });
          return JSON.stringify({ error: 'Сначала открой папку проекта.' });
        }
        const assessment = assessCommand(command);
        if (assessment.level === 'blocked') {
          finish('denied', `Запрещено: ${assessment.reason || 'опасная команда'}`, { command });
          return JSON.stringify({ error: `Команда запрещена: ${assessment.reason || 'опасно'}. Предложи безопасную альтернативу.` });
        }
        const confirmed = await askCommandConfirm({
          command,
          cwd: root,
          dangerous: assessment.level === 'dangerous',
          reason: assessment.reason,
        });
        if (!confirmed) {
          finish('denied', 'Пользователь отклонил запуск команды.', { command });
          return JSON.stringify({ error: 'Пользователь отклонил запуск команды.' });
        }
        const res = await desktop!.toolRun(command, assessment.level === 'dangerous');
        const text = `exit_code=${res.exitCode ?? '—'}${res.signal ? ` signal=${res.signal}` : ''} duration_ms=${res.durationMs}\n${res.output}`;
        finish(res.exitCode === 0 ? 'done' : 'error', text, { command });
        return text;
      }
      finish('error', `Неизвестный инструмент: ${name}`);
      return JSON.stringify({ error: `Неизвестный инструмент: ${name}` });
    } catch (err) {
      const message = toUserErrorMessage(err);
      finish('error', message);
      return JSON.stringify({ error: message });
    }
  }

  function chatById(chatId: string): StoredChat | undefined {
    return chatsRef.current.find((c) => c.id === chatId);
  }

  async function runGeneration(
    chatId: string,
    assistantMsgId: string,
    llmMessages: LlmMessage[],
    opts: { appendToExisting?: boolean; autoResumes?: number } = {},
  ): Promise<void> {
    abortRef.current = false;
    projectDirtyRef.current = false;
    currentAssistantIdRef.current = assistantMsgId;
    setStreaming(true);
    setStreamNote('');
    // Что именно этот запуск дописал в сообщение живыми дельтами — по этому
    // хвосту в финале отрезаем базу, чтобы не задвоить текст (append-режим).
    let appendedContent = '';
    let appendedReasoning = '';
    let lastDeltaAt = Date.now();
    const stallTimer = setInterval(() => {
      if (abortRef.current) return;
      const idleSec = Math.floor((Date.now() - lastDeltaAt) / 1000);
      if (idleSec >= 10) {
        setStreamNote(
          `Нет новых данных ${idleSec} с — поток замер: ответ скоро завершится по полученному тексту…`,
        );
      }
    }, 1000);
    try {
      const result = await runAgentLoop(llmMessages, {
        onDelta: (d) => {
          lastDeltaAt = Date.now();
          if (d.content || d.reasoning) setStreamNote('');
          appendedContent += d.content;
          appendedReasoning += d.reasoning;
          updateAssistant((m) => ({
            ...m,
            content: m.content + d.content,
            reasoning: (m.reasoning || '') + d.reasoning,
          }));
        },
        streamChat: (messages, onDelta) =>
          streamViaIpc(messages, onDelta, (note) => setStreamNote(note)),
        executeTool: (name, args, call) => executeToolFromModel(name, args, call.id),
        isAborted: () => abortRef.current,
      });
      updateAssistant((m) => {
        let content: string;
        let reasoning: string | undefined;
        if (opts.appendToExisting) {
          // База = текущее сообщение без хвоста этого запуска (дельты уже в нём).
          const base = appendedContent && m.content.endsWith(appendedContent)
            ? m.content.slice(0, m.content.length - appendedContent.length)
            : m.content;
          content = base + (result.content || appendedContent);
          const rBase = appendedReasoning && (m.reasoning || '').endsWith(appendedReasoning)
            ? (m.reasoning || '').slice(0, (m.reasoning || '').length - appendedReasoning.length)
            : m.reasoning || '';
          reasoning = rBase + (result.reasoning || appendedReasoning);
        } else {
          content = result.content || m.content;
          reasoning = result.reasoning || m.reasoning;
        }
        if (result.notice) content += `\n\n${result.notice}`;
        if (!content.trim() && (m.toolEvents?.length || 0) > 0) {
          content = 'Готово — см. карточки инструментов выше.';
        }
        return {
          ...m,
          content,
          reasoning,
          error: undefined,
          interrupted: result.incomplete ? true : undefined,
          stopped: undefined,
        };
      });
      if (result.incomplete) {
        showToast('Поток замер посреди ответа — он завершён по уже полученному тексту. Кнопка «Продолжить ответ» допишет остаток.');
      }
    } catch (err) {
      const aborted = abortRef.current || (err instanceof Error && err.name === 'AbortError');
      if (aborted) {
        updateAssistant((m) => ({ ...m, stopped: true, error: undefined, interrupted: undefined }));
      } else if (
        err instanceof StreamInterruptedError ||
        (err instanceof Error && err.name === 'StreamWatchdogError')
      ) {
        const errPartial = (err as { partial?: StreamPartial }).partial;
        const partialText = errPartial?.content || '';
        const partialReasoning = errPartial?.reasoning || '';
        const resumesLeft = opts.autoResumes ?? 2;
        if (partialText.trim() && resumesLeft > 0 && !abortRef.current) {
          // Обрыв посреди ответа (соединение/провайдер) — не останавливаемся:
          // фиксируем уже полученный текст и сразу продолжаем генерацию с него
          // в тот же бабл. Повторяем до двух раз; дальше — ручная кнопка.
          updateAssistant((m) => ({
            ...m,
            content: m.content || partialText,
            reasoning: m.reasoning || partialReasoning,
            interrupted: undefined,
            error: undefined,
          }));
          setStreamNote('Соединение оборвалось — автоматически продолжаю ответ…');
          const contMessages: LlmMessage[] = [
            ...llmMessages,
            { role: 'assistant', content: partialText },
            {
              role: 'user',
              content:
                'Продолжи ответ ровно с места обрыва: без повторов уже написанного и без упоминания обрыва.',
            },
          ];
          clearInterval(stallTimer);
          await runGeneration(chatId, assistantMsgId, contMessages, {
            appendToExisting: true,
            autoResumes: resumesLeft - 1,
          });
          return;
        }
        updateAssistant((m) => ({
          ...m,
          content: m.content || partialText,
          reasoning: m.reasoning || partialReasoning,
          interrupted: true,
          error: undefined,
        }));
        showToast(
          opts.autoResumes === 0
            ? 'Соединение оборвалось даже после автоматических продолжений. Текст до обрыва сохранён — кнопка «Продолжить ответ» под сообщением.'
            : 'Соединение оборвалось посреди ответа. Текст до обрыва сохранён — кнопка «Продолжить ответ» под сообщением.',
        );
      } else {
        updateAssistant((m) => ({ ...m, error: toUserErrorMessage(err) }));
      }
    } finally {
      clearInterval(stallTimer);
      setStreaming(false);
      setStreamNote('');
      currentAssistantIdRef.current = null;
      if (projectDirtyRef.current) {
        projectDirtyRef.current = false;
        void refreshTree();
      }
    }
  }

  async function sendMessage(directText?: string): Promise<void> {
    if (!desktop || streaming) return;
    const text = (directText ?? input).trim();
    const attachments = composerAttachments;
    if (!text && attachments.length === 0) return;
    if (!authRef.current?.loggedIn && !authRef.current?.hasGatewayKey) {
      // Без входа шлюз пускает анонимно (40/мин), но сначала предложим нормальный вход.
      // Если пользователь закрыл окно входа — не мешаем и шлём анонимно.
      if (!autoLoginShownRef.current) {
        setShowLogin(true);
        return;
      }
    }

    const chatId = activeIdRef.current || activeChat?.id;
    if (!chatId || !activeChat) return;

    const userMsg: StoredMessage = {
      id: makeId('msg'),
      role: 'user',
      content: text || 'Прикреплённые файлы — посмотри ниже.',
      attachments: attachments.map((a) => ({ name: a.name, kind: a.kind, size: a.size })),
      createdAt: Date.now(),
    };
    if (attachments.length > 0) {
      attachmentDataRef.current.set(userMsg.id, attachments);
    }
    const assistantMsg: StoredMessage = {
      id: makeId('msg'),
      role: 'assistant',
      content: '',
      toolEvents: [],
      createdAt: Date.now(),
    };

    const chatWithUser: StoredChat = {
      ...activeChat,
      title:
        activeChat.title === 'Новый чат' && text ? text.split('\n')[0].slice(0, 48) || text.slice(0, 48) : activeChat.title,
      messages: [...activeChat.messages, userMsg],
      updatedAt: Date.now(),
    };
    setChats((prev) =>
      prev.map((c) => (c.id === chatId ? { ...chatWithUser, messages: [...chatWithUser.messages, assistantMsg] } : c)),
    );
    setInput('');
    setComposerAttachments([]);

    const llmMessages: LlmMessage[] = [
      { role: 'system', content: buildSystemPrompt() },
      ...historyToLlm(chatWithUser),
    ];
    await runGeneration(chatId, assistantMsg.id, llmMessages);
  }

  function retryGeneration(msgId: string): void {
    if (streaming) return;
    const chatId = activeIdRef.current;
    const chat = chatId ? chatById(chatId) : undefined;
    if (!chatId || !chat) return;
    updateChatMessages(chatId, (msgs) =>
      msgs.map((m) =>
        m.id === msgId
          ? { ...m, error: undefined, interrupted: undefined, stopped: undefined, content: '', reasoning: undefined, toolEvents: [] }
          : m,
      ),
    );
    const llmMessages: LlmMessage[] = [
      { role: 'system', content: buildSystemPrompt() },
      ...historyToLlm(chat, { excludeId: msgId }),
    ];
    void runGeneration(chatId, msgId, llmMessages);
  }

  function continueGeneration(msgId: string): void {
    if (streaming) return;
    const chatId = activeIdRef.current;
    const chat = chatId ? chatById(chatId) : undefined;
    const target = chat?.messages.find((m) => m.id === msgId);
    if (!chatId || !chat || !target) return;
    const partial = target.content || '';
    updateChatMessages(chatId, (msgs) =>
      msgs.map((m) => (m.id === msgId ? { ...m, interrupted: undefined, error: undefined, stopped: undefined } : m)),
    );
    const llmMessages: LlmMessage[] = [
      { role: 'system', content: buildSystemPrompt() },
      ...historyToLlm(chat, { excludeId: msgId }),
      {
        role: 'user',
        content: `Твой предыдущий ответ оборвался из-за обрыва соединения. Вот его начало:\n\n${partial}\n\nПродолжи ответ ровно с места обрыва: без повторов уже написанного и без упоминания обрыва.`,
      },
    ];
    void runGeneration(chatId, msgId, llmMessages, { appendToExisting: true });
  }


  function stopGeneration(): void {
    abortRef.current = true;
    const streamId = currentStreamIdRef.current;
    if (streamId) void desktop!.chatCancel(streamId).catch(() => undefined);
    // Если стрим сейчас на подтверждении инструмента, агент остановится после закрытия модалки.
  }

  async function setTheme(theme: ThemeName): Promise<void> {
    setSettings((prev) => ({ ...prev, theme }));
  }

  async function setApiMode(mode: DesktopSettings['apiMode']): Promise<void> {
    setSettings((prev) => ({ ...prev, apiMode: mode }));
    try {
      await desktop!.setApiMode(mode);
      if (mode === 'primary') await desktop!.setPreferredBase(PRIMARY_BASE);
      if (mode === 'fallback') await desktop!.setPreferredBase(FALLBACK_BASE);
      if (mode === 'auto') await desktop!.setPreferredBase(null);
      const info = await desktop!.getSettings();
      setMainInfo(info);
      await checkHealth();
    } catch (err) {
      setBanner(toUserErrorMessage(err));
    }
  }

  async function resetPreferredBase(): Promise<void> {
    try {
      await desktop!.setPreferredBase(null);
      const info = await desktop!.getSettings();
      setMainInfo(info);
      await checkHealth();
      showToast('Сохранённый хост сброшен — при следующем запросе выберем рабочий автоматически.');
    } catch (err) {
      setBanner(toUserErrorMessage(err));
    }
  }

  async function doUpdateCheck(): Promise<void> {
    setUpdateBusy(true);
    try {
      const info = await desktop!.updateCheck();
      setUpdateInfo(info);
      if (info.error) setBanner(info.error);
      else if (info.available) showToast(`Доступно обновление ${info.latestVersion}`);
      else showToast('Установлена последняя версия.');
    } catch (err) {
      setBanner(toUserErrorMessage(err));
    } finally {
      setUpdateBusy(false);
    }
  }

  async function doVerifyFile(): Promise<void> {
    setVerifyBusy(true);
    setVerifyInfo(null);
    try {
      const res = await desktop!.updateVerifyFile();
      setVerifyInfo(res);
    } catch (err) {
      setBanner(toUserErrorMessage(err));
    } finally {
      setVerifyBusy(false);
    }
  }

  const connLabel = connChecking
    ? 'проверка…'
    : conn?.ok
      ? `${hostLabel(conn.base)} · OK`
      : conn
        ? 'нет соединения'
        : '…';
  const projectBaseName = projectPath ? projectPath.split(/[\\/]/).filter(Boolean).pop() || projectPath : null;
  const suggestionPrompts = [
    'Объясни структуру этого проекта',
    'Найди в проекте TODO и FIXME',
    'Предложи, как улучшить этот проект',
  ];

  return (
    <div className={`app ${showInspector ? '' : 'no-inspector'}`}>
      {/* ------- сайдбар ------- */}
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-logo">
            703070<span className="dot">.</span>
          </div>
          <div className="brand-sub">Desktop agent · api.703070.xyz</div>
        </div>

        <div className="side-section">
          <div className="side-label">Аккаунт</div>
          {!authChecked ? (
            <div className="account-note">Проверка входа…</div>
          ) : loggedIn ? (
            <>
              <div className="account-name">{auth?.username || 'Аккаунт 703070'}</div>
              <div className="account-note">
                {auth?.encryptedStorage ? 'Токен хранится в хранилище ОС' : 'Токен в файле с правами 0600'}
                {syncError ? ` · синхронизация: ${syncError}` : ' · чаты синхронизируются'}
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <button type="button" className="btn small" onClick={() => setShowSettings(true)}>
                  Настройки
                </button>
                <button type="button" className="btn small ghost" onClick={() => setShowLogin(true)}>
                  Сменить аккаунт
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="account-note">
                {auth?.reason || 'Войди, чтобы чаты хранились в аккаунте и модель работала без анонимного лимита 40/мин.'}
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn primary small"
                  onClick={() => {
                    autoLoginShownRef.current = true;
                    setShowLogin(true);
                  }}
                >
                  Войти
                </button>
                <button type="button" className="btn small" onClick={() => void checkHealth()}>
                  Проверить сеть
                </button>
              </div>
            </>
          )}
        </div>

        <div className="side-section" style={{ paddingBottom: 4 }}>
          <button type="button" className="btn dark full" onClick={newChat} disabled={streaming}>
            + Новый чат
          </button>
        </div>

        <div className="chat-list" aria-label="Чаты">
          <div className="side-label" style={{ paddingLeft: 6 }}>
            Чаты{loggedIn ? ' · в аккаунте' : ' · на этом устройстве'}
          </div>
          {chats.map((chat) => (
            <div
              key={chat.id}
              className={`chat-item ${chat.id === activeChat?.id ? 'active' : ''}`}
              onClick={() => {
                if (!streaming) {
                  setActiveId(chat.id);
                  setPreview(null);
                }
              }}
            >
              <div className="chat-item-main">
                <div className="chat-item-title">{chat.title || 'Без названия'}</div>
                <div className="chat-item-meta">
                  {formatTime(chat.updatedAt)} · {chat.messages.length} сообщ.
                </div>
              </div>
              <button
                type="button"
                className="chat-delete"
                title="Удалить чат"
                disabled={streaming}
                onClick={(e) => {
                  e.stopPropagation();
                  deleteChat(chat.id);
                }}
              >
                ×
              </button>
            </div>
          ))}
        </div>

        <div className="sidebar-foot">
          <div className="row spread">
            <span className="mono" style={{ fontSize: 9, color: 'var(--muted)' }}>
              ТЕМА · МОДЕЛЬ AUTO
            </span>
            <button
              type="button"
              className="btn small ghost"
              onClick={() => void setTheme(settings.theme === 'dark' ? 'light' : 'dark')}
            >
              {settings.theme === 'dark' ? 'Светлая' : 'Тёмная'}
            </button>
          </div>
          <div className="row spread">
            <span className="mono" style={{ fontSize: 9, color: 'var(--muted)' }}>
              V{mainInfo?.appVersion || '0.1.1'}
            </span>
            <button type="button" className="btn small ghost" onClick={() => setShowSettings(true)}>
              Настройки
            </button>
          </div>
        </div>
      </aside>

      {/* ------- центр ------- */}
      <section className="main">
        <header className="topbar">
          {projectPath ? (
            <button
              type="button"
              className="btn small"
              onClick={() => setShowInspector((v) => !v)}
              title={projectPath}
            >
              {projectBaseName}
            </button>
          ) : (
            <button type="button" className="btn small primary" onClick={() => void chooseProject()}>
              Открыть проект
            </button>
          )}
          <span className="topbar-title">{activeChat?.title || '703070 desktop'}</span>
          <div className="topbar-spacer" />
          {updateInfo?.available ? (
            <button type="button" className="update-pill" onClick={() => setShowSettings(true)}>
              ↑ v{updateInfo.latestVersion}
            </button>
          ) : null}
          <button type="button" className="conn-pill" onClick={() => void checkHealth()} title="Проверить соединение и хост">
            <span
              className={`conn-dot ${connChecking ? 'checking' : conn?.ok ? 'ok' : conn ? 'bad' : ''}`}
            />
            {connLabel}
          </button>
          <button type="button" className="icon-btn" title="Настройки" onClick={() => setShowSettings(true)}>
            ⚙
          </button>
        </header>

        {banner ? (
          <div className="error-banner">
            <span>{banner}</span>
            <button type="button" className="mini-btn" onClick={() => setBanner(null)}>
              Закрыть
            </button>
          </div>
        ) : null}

        <div className="messages" ref={messagesRef}>
          <div className="messages-inner">
            {activeMessages.length === 0 ? (
              <div className="empty-state">
                <div className="empty-logo">
                  703070<span className="dot">.</span>
                </div>
                <div className="empty-sub">десктопный агент для программирования</div>
                <p className="empty-text">
                  {projectPath
                    ? 'Проект открыт справа. Спрашивай про код, проси правки или команды — изменения файлов и запуск команд я покажу заранее и ничего не сделаю без твоего подтверждения.'
                    : 'Открой папку проекта, и агент сможет читать файлы, искать по коду, предлагать правки с diff и выполнять команды — всё с твоего подтверждения.'}
                </p>
                <div className="suggestions">
                  {suggestionPrompts.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className="btn small"
                      onClick={() => {
                        setInput(s);
                        textareaRef.current?.focus();
                      }}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              activeMessages.map((msg) => (
                <div key={msg.id} className={`msg-row ${msg.role}`}>
                  <div className="msg-avatar">{msg.role === 'user' ? 'ВЫ' : '070'}</div>
                  <div className="msg-body">
                    <div className="msg-head">
                      <span className="msg-author">{msg.role === 'user' ? 'Вы' : '703070'}</span>
                      <span className="msg-time">{formatTime(msg.createdAt)}</span>
                    </div>
                    {msg.attachments && msg.attachments.length > 0 ? (
                      <div className="attach-chips">
                        {msg.attachments.map((a, i) => (
                          <span key={i} className="attach-chip">
                            {a.kind === 'image' ? 'IMG' : 'TXT'} {a.name} · {formatSize(a.size)}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {msg.reasoning ? (
                      <details className="reasoning-box">
                        <summary>Рассуждения модели</summary>
                        <div className="reasoning-text">{msg.reasoning}</div>
                      </details>
                    ) : null}
                    {msg.content ? (
                      <div className="msg-content">
                        <RichText text={msg.content} />
                      </div>
                    ) : streaming && msg.role === 'assistant' && msg.id === currentAssistantIdRef.current ? (
                      <div className="msg-content" style={{ color: 'var(--muted)' }}>
                        {streamNote || (waitSec >= 3 ? `Модель думает… ${waitSec} с` : 'Модель думает…')}
                      </div>
                    ) : null}
                    {streaming && msg.role === 'assistant' && msg.id === currentAssistantIdRef.current && streamNote ? (
                      <div className="msg-notice mono" style={{ marginTop: 6, fontSize: 12 }}>{streamNote}</div>
                    ) : null}
                    {(msg.toolEvents || []).map((ev) => (
                      <div key={ev.id} className="tool-card">
                        <div className="tool-card-head">
                          <span className="tool-name">{ev.name}</span>
                          {ev.path ? <span style={{ color: 'var(--muted)' }}>{ev.path}</span> : null}
                          <span className={`tool-status ${ev.status}`}>
                            {ev.status === 'running'
                              ? 'Выполняется'
                              : ev.status === 'done'
                                ? 'Готово'
                                : ev.status === 'denied'
                                  ? 'Отклонено'
                                  : 'Ошибка'}
                          </span>
                        </div>
                        {ev.command ? <pre style={{ borderBottom: '1px solid var(--line-soft)' }}>$ {ev.command}</pre> : null}
                        {ev.resultPreview ? <pre>{ev.resultPreview}</pre> : null}
                        {ev.diff ? (
                          <details>
                            <summary>Diff изменений</summary>
                            <pre>{ev.diff}</pre>
                          </details>
                        ) : null}
                      </div>
                    ))}
                    {streaming && msg.role === 'assistant' && msg.id === currentAssistantIdRef.current ? (
                      <span className="streaming-ind">
                        <span className="dot3" />
                        <span className="dot3" />
                        <span className="dot3" />
                        &nbsp;стриминг…
                      </span>
                    ) : null}
                    {msg.stopped ? (
                      <div className="msg-notice">Генерация остановлена пользователем. Написанное выше при желании можно дополнить следующим сообщением.</div>
                    ) : null}
                    {msg.interrupted ? (
                      <div className="msg-notice warn">
                        <span>Соединение оборвалось посреди ответа — сохранён текст до обрыва.</span>
                        <button type="button" className="mini-btn" onClick={() => continueGeneration(msg.id)} disabled={streaming}>
                          Продолжить ответ
                        </button>
                      </div>
                    ) : null}
                    {msg.error ? (
                      <div className="msg-error">
                        <span>{msg.error}</span>
                        {msg.role === 'assistant' ? (
                          <button type="button" className="mini-btn" onClick={() => retryGeneration(msg.id)} disabled={streaming}>
                            Повторить
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="composer-wrap">
          <div className="composer">
            {composerAttachments.length > 0 ? (
              <div className="attach-chips">
                {composerAttachments.map((a, i) => (
                  <span key={`${a.name}-${i}`} className="attach-chip">
                    {a.kind === 'image' ? 'IMG' : 'TXT'} {a.name} · {formatSize(a.size)}
                    <button
                      type="button"
                      title="Убрать"
                      onClick={() => setComposerAttachments((prev) => prev.filter((_, j) => j !== i))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              value={input}
              placeholder={
                projectPath
                  ? 'Спроси про проект или попроси что-то изменить…'
                  : 'Сообщение агенту…'
              }
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void sendMessage();
                }
              }}
            />
            <div className="composer-bar">
              <button type="button" className="btn small ghost" onClick={() => void pickComposerAttachments()} disabled={streaming}>
                Прикрепить
              </button>
              <span className="composer-hint">
                ENTER — отправить · SHIFT+ENTER — новая строка · модель auto · стрим · {projectPath ? 'проект открыт' : 'без проекта'}
              </span>
              {streaming ? (
                <button type="button" className="btn primary" onClick={stopGeneration}>
                  Стоп
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  disabled={!input.trim() && composerAttachments.length === 0}
                  onClick={() => void sendMessage()}
                >
                  Отправить
                </button>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* ------- инспектор ------- */}
      {showInspector ? (
        <aside className="inspector">
          <div className="inspector-head">
            <span className="side-label" style={{ margin: 0 }}>
              Проект
            </span>
            <div className="topbar-spacer" />
            {projectPath ? (
              <>
                <button type="button" className="btn small ghost" onClick={() => void refreshTree()}>
                  Обновить
                </button>
                <button type="button" className="btn small" onClick={() => void chooseProject()}>
                  Другой
                </button>
              </>
            ) : null}
          </div>
          {!projectPath ? (
            <div className="inspector-empty">
              Папка проекта не открыта.
              <br />
              <br />
              <button type="button" className="btn primary full" onClick={() => void chooseProject()}>
                Открыть проект
              </button>
              <p style={{ marginTop: 12 }}>
                Агент будет работать только внутри выбранной папки: чтение, поиск, запись файлов и
                команды — с подтверждением.
              </p>
            </div>
          ) : (
            <>
              <div className="inspector-path">{projectPath}</div>
              <div className="file-tree" key={`${projectPath}-${treeVersion}`}>
                {tree.length > 0 ? (
                  <TreeView nodes={tree} depth={0} selectedRel={preview?.rel || null} onFile={(rel) => void openPreview(rel)} />
                ) : (
                  <div className="inspector-empty">В этой папке пока нет файлов. Попроси агента создать первый файл в чате — например: «Создай README.md с описанием проекта».</div>
                )}
              </div>
              {preview ? (
                <div className="preview-box">
                  <div className="preview-head">
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {preview.rel}
                    </span>
                    <span style={{ color: 'var(--muted)', fontWeight: 400 }}>{formatSize(preview.size)}</span>
                    <span style={{ flex: 1 }} />
                    <button type="button" className="mini-btn" onClick={() => setPreview(null)}>
                      Закрыть
                    </button>
                  </div>
                  <pre>{preview.exists ? preview.content || '(пустой файл)' : '(файл не найден)'}</pre>
                </div>
              ) : null}
            </>
          )}
        </aside>
      ) : null}

      {/* ------- модалка входа ------- */}
      {showLogin && !loggedIn ? (
        <div className="modal-overlay">
          <div className="modal-card">
            <div className="modal-head">
              <div>
                <div className="modal-title">Вход в 703070</div>
                <div className="modal-sub">device code · один раз · дальше без входа</div>
              </div>
              <span style={{ flex: 1 }} />
              <button
                type="button"
                className="icon-btn"
                title="Закрыть"
                onClick={() => {
                  setShowLogin(false);
                  setLoginDismissedState(true);
                }}
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              <p style={{ marginTop: 0 }}>
                Нажми «Начать вход»: приложение запросит одноразовый код и откроет страницу
                подтверждения в браузере. Войди или зарегистрируйся там существующим аккаунтом
                703070 — сюда возвращаться не нужно, токен придёт сам.
              </p>
              {auth?.reason ? <p style={{ color: 'var(--muted)', fontSize: 12 }}>{auth.reason}</p> : null}
              {loginInfo ? (
                <>
                  <div className="field-label">Ссылка для входа (уже содержит код)</div>
                  <div className="login-link-box">{loginInfo.verificationUrl}</div>
                  <div className="field-label">Код, если страница попросит ввести вручную</div>
                  <div className="login-code">{loginInfo.userCode}</div>
                  <div className="row">
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => void desktop!.openExternal(loginInfo.verificationUrl)}
                    >
                      Открыть в браузере
                    </button>
                    <button
                      type="button"
                      className="btn small ghost"
                      onClick={() => {
                        void navigator.clipboard.writeText(loginInfo.verificationUrl).then(() => showToast('Ссылка скопирована'));
                      }}
                    >
                      Копировать ссылку
                    </button>
                    <span className="mono" style={{ fontSize: 10, color: 'var(--muted)' }}>
                      через {hostLabel(loginInfo.base)}
                    </span>
                  </div>
                </>
              ) : null}
              {loginProgress ? (
                <p className="mono" style={{ fontSize: 11.5, marginTop: 14, overflowWrap: 'anywhere' }}>
                  {loginProgress}
                </p>
              ) : null}
              <p className="mono" style={{ fontSize: 10, color: 'var(--muted)', marginTop: 14 }}>
                Если api.703070.xyz с твоей сети недоступен, приложение само переключится на
                voice-chat-api.kleshnya-dimon.workers.dev — аккаунт и ключи те же.
              </p>
            </div>
            <div className="modal-foot">
              {!loginInfo ? (
                <button type="button" className="btn primary" disabled={loginBusy} onClick={() => void beginLogin()}>
                  {loginBusy ? 'Запрашиваем код…' : 'Начать вход'}
                </button>
              ) : (
                <>
                  <button type="button" className="btn ghost" onClick={() => void cancelLogin()}>
                    Отмена
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setLoginInfo(null);
                      void beginLogin();
                    }}
                  >
                    Новый код
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  setShowLogin(false);
                  setLoginDismissedState(true);
                }}
              >
                Позже
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* ------- модалка настроек ------- */}
      {showSettings ? (
        <div className="modal-overlay" onClick={() => setShowSettings(false)}>
          <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <div>
                <div className="modal-title">Настройки</div>
                <div className="modal-sub">703070 desktop · без телеметрии</div>
              </div>
              <span style={{ flex: 1 }} />
              <button type="button" className="icon-btn" title="Закрыть" onClick={() => setShowSettings(false)}>
                ×
              </button>
            </div>
            <div className="modal-body">
              <div className="settings-section">
                <h4>Аккаунт</h4>
                {loggedIn ? (
                  <>
                    <div className="kv-row">
                      <span className="k">Пользователь</span>
                      <span>{auth?.username || '—'}</span>
                    </div>
                    <div className="kv-row">
                      <span className="k">Gateway-ключ</span>
                      <span>{auth?.hasGatewayKey ? 'сохранён на устройстве' : 'не получен — нажми кнопку ниже'}</span>
                    </div>
                    <div className="kv-row">
                      <span className="k">Хранение токена</span>
                      <span>{auth?.encryptedStorage ? 'хранилище ОС (safeStorage)' : 'файл 0600 (safeStorage недоступен)'}</span>
                    </div>
                    <div className="row" style={{ marginTop: 10 }}>
                      {!auth?.hasGatewayKey ? (
                        <button
                          type="button"
                          className="btn small"
                          onClick={() => {
                            void desktop!
                              .authEnsureKey()
                              .then((ok) => {
                                if (ok) {
                                  setAuth((prev) => (prev ? { ...prev, hasGatewayKey: true } : prev));
                                  showToast('API-ключ получен и сохранён');
                                } else showToast('Не удалось получить ключ — проверь сеть');
                              })
                              .catch((err) => setBanner(toUserErrorMessage(err)));
                          }}
                        >
                          Получить API-ключ
                        </button>
                      ) : null}
                      {logoutArmed ? (
                        <>
                          <button type="button" className="btn primary small" onClick={() => void doLogout()}>
                            Точно выйти и отозвать токен?
                          </button>
                          <button type="button" className="btn small ghost" onClick={() => setLogoutArmed(false)}>
                            Отмена
                          </button>
                        </>
                      ) : (
                        <button type="button" className="btn small" onClick={() => setLogoutArmed(true)}>
                          Выйти из аккаунта
                        </button>
                      )}
                    </div>
                    <p style={{ marginTop: 10 }}>
                      Выход отзывает токен устройства на сервере и стирает ключ с этого компьютера.
                      Локальные чаты на диске остаются; синхронизация прекращается.
                    </p>
                  </>
                ) : (
                  <>
                    <p>Не выполнен вход. Чаты хранятся только на этом устройстве, запросы идут анонимно с лимитом шлюза.</p>
                    <button
                      type="button"
                      className="btn primary small"
                      onClick={() => {
                        setShowSettings(false);
                        setShowLogin(true);
                      }}
                    >
                      Войти
                    </button>
                  </>
                )}
              </div>

              <div className="settings-section">
                <h4>Сеть и хост API</h4>
                <p>
                  Основной путь: api.703070.xyz. Если он с твоей сети недоступен (РФ, мобильный
                  оператор, VPN режут соединения), приложение автоматически использует
                  voice-chat-api.kleshnya-dimon.workers.dev. Внутри — HTTP/1.1 и IPv4.
                </p>
                <div className="kv-row">
                  <span className="k">Сейчас работает</span>
                  <span>
                    {conn?.base ? `${conn.base} (${baseKindLabel(conn.base)})` : connChecking ? 'проверка…' : 'нет данных'}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="k">Задан вручную (env)</span>
                  <span>{mainInfo?.customBase || 'нет'}</span>
                </div>
                <label className="field-label" style={{ marginTop: 12 }}>
                  Порядок хостов
                </label>
                <select
                  className="select-input"
                  value={settings.apiMode}
                  disabled={Boolean(mainInfo?.customBase)}
                  onChange={(e) => void setApiMode(e.target.value as DesktopSettings['apiMode'])}
                >
                  <option value="auto">Авто: рабочий хост + fallback</option>
                  <option value="primary">Сначала api.703070.xyz</option>
                  <option value="fallback">Сначала workers.dev</option>
                </select>
                <div className="row" style={{ marginTop: 10 }}>
                  <button type="button" className="btn small" onClick={() => void checkHealth()}>
                    Проверить соединение
                  </button>
                  <button type="button" className="btn small ghost" onClick={() => void resetPreferredBase()}>
                    Сбросить сохранённый хост
                  </button>
                </div>
              </div>

              <div className="settings-section">
                <h4>Внешний вид</h4>
                <div className="kv-row">
                  <span className="k">Тема</span>
                  <span>
                    <button
                      type="button"
                      className={`btn small ${settings.theme === 'light' ? 'dark' : 'ghost'}`}
                      onClick={() => void setTheme('light')}
                    >
                      Светлая
                    </button>{' '}
                    <button
                      type="button"
                      className={`btn small ${settings.theme === 'dark' ? 'dark' : 'ghost'}`}
                      onClick={() => void setTheme('dark')}
                    >
                      Тёмная
                    </button>
                  </span>
                </div>
                <p style={{ marginTop: 8 }}>Paper Swiss: кремовый/чёрный/#e8442a, шрифты Manrope и JetBrains Mono лежат в приложении локально.</p>
              </div>

              <div className="settings-section">
                <h4>Обновления</h4>
                <p>
                  Проверяются с GitHub Releases ujujkm337/703070-desktop. Автоустановка не выполняется:
                  открой релиз, скачай файл под свою ОС и при желании сверь SHA-256 с checksums.txt.
                </p>
                <div className="kv-row">
                  <span className="k">Версия</span>
                  <span>
                    {mainInfo?.appVersion || '—'}
                    {updateInfo?.latestVersion ? ` · последняя ${updateInfo.latestVersion}` : ''}
                  </span>
                </div>
                {updateInfo?.available && updateInfo.assetUrl ? (
                  <p style={{ color: 'var(--accent)', fontWeight: 700 }}>
                    Доступна новая версия {updateInfo.latestVersion}. Файл: {updateInfo.assetName}
                  </p>
                ) : null}
                {updateInfo?.error ? <p style={{ color: 'var(--danger)' }}>{updateInfo.error}</p> : null}
                <div className="row" style={{ marginTop: 6 }}>
                  <button type="button" className="btn small" disabled={updateBusy} onClick={() => void doUpdateCheck()}>
                    {updateBusy ? 'Проверяем…' : 'Проверить обновления'}
                  </button>
                  {updateInfo?.assetUrl ? (
                    <button type="button" className="btn small primary" onClick={() => void desktop!.openExternal(updateInfo.assetUrl!)}>
                      Скачать {updateInfo.assetName}
                    </button>
                  ) : null}
                  {updateInfo?.htmlUrl ? (
                    <button type="button" className="btn small ghost" onClick={() => void desktop!.openExternal(updateInfo.htmlUrl!)}>
                      Открыть релиз
                    </button>
                  ) : null}
                  <button type="button" className="btn small ghost" disabled={verifyBusy} onClick={() => void doVerifyFile()}>
                    {verifyBusy ? 'Считаем хэш…' : 'Проверить SHA-256 файла'}
                  </button>
                </div>
                {verifyInfo ? (
                  <div style={{ marginTop: 12 }}>
                    <div className="kv-row">
                      <span className="k">Файл</span>
                      <span className="mono" style={{ fontSize: 11 }}>{verifyInfo.fileName}</span>
                    </div>
                    <div className="kv-row">
                      <span className="k">SHA-256</span>
                      <span className="mono" style={{ fontSize: 10, wordBreak: 'break-all' }}>{verifyInfo.hash}</span>
                    </div>
                    <div className="kv-row">
                      <span className="k">checksums.txt</span>
                      <span>
                        {verifyInfo.match === null
                          ? 'файл не найден в checksums.txt (или не удалось скачать список)'
                          : verifyInfo.match
                            ? 'СОВПАДАЕТ'
                            : 'НЕ СОВПАДАЕТ — не устанавливай этот файл'}
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="settings-section">
                <h4>Безопасность инструментов</h4>
                <p>
                  Чтение/поиск — только внутри папки проекта, лимит файла 512 КБ. Запись файла — после
                  просмотра diff. Команды — после подтверждения, опасные требуют ввод YES, заведомо
                  разрушительные (rm -rf /, dd на диск, pipe в shell и т.п.) запрещены полностью.
                  Токен входа не попадает в чаты и не синхронизируется.
                </p>
                <div className="kv-row">
                  <span className="k">Платформа</span>
                  <span>
                    {mainInfo?.platform || '—'} / {mainInfo?.arch || '—'}
                  </span>
                </div>
              </div>
            </div>
            <div className="modal-foot">
              <button type="button" className="btn dark" onClick={() => setShowSettings(false)}>
                Готово
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* ------- подтверждение записи ------- */}
      {writeConfirm ? (
        <div className="modal-overlay">
          <div className="modal-card wide">
            <div className="modal-head">
              <div>
                <div className="modal-title">{writeConfirm.isNew ? 'Создать файл?' : 'Изменить файл?'}</div>
                <div className="modal-sub mono" style={{ textTransform: 'none', letterSpacing: 0 }}>
                  {writeConfirm.path}
                </div>
              </div>
            </div>
            <div className="modal-body">
              <p style={{ marginTop: 0 }}>Агент предлагает эту запись. Проверь diff — файл изменится только после твоего подтверждения.</p>
              <div className="diff-view">{writeConfirm.diff}</div>
            </div>
            <div className="modal-foot">
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  writeConfirm.resolve(false);
                  setWriteConfirm(null);
                }}
              >
                Не записывать
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  writeConfirm.resolve(true);
                  setWriteConfirm(null);
                }}
              >
                Записать файл
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* ------- подтверждение команды ------- */}
      {commandConfirm ? (
        <div className="modal-overlay">
          <div className="modal-card wide">
            <div className="modal-head">
              <div>
                <div className="modal-title">Запустить команду?</div>
                <div className="modal-sub mono" style={{ textTransform: 'none', letterSpacing: 0 }}>
                  в папке проекта
                </div>
              </div>
            </div>
            <div className="modal-body">
              <div className="command-view">$ {commandConfirm.command}</div>
              <p className="mono" style={{ fontSize: 11, color: 'var(--muted)', overflowWrap: 'anywhere' }}>
                cwd: {commandConfirm.cwd}
              </p>
              {commandConfirm.dangerous ? (
                <>
                  <div className="danger-note">
                    Опасная команда{commandConfirm.reason ? `: ${commandConfirm.reason}` : ''}. Для запуска введи YES
                    большими буквами.
                  </div>
                  <input
                    className="yes-input"
                    value={dangerText}
                    onChange={(e) => setDangerText(e.target.value)}
                    placeholder="YES"
                    autoFocus
                  />
                </>
              ) : null}
            </div>
            <div className="modal-foot">
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  commandConfirm.resolve(false);
                  setCommandConfirm(null);
                }}
              >
                Не запускать
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={commandConfirm.dangerous && dangerText !== 'YES'}
                onClick={() => {
                  commandConfirm.resolve(true);
                  setCommandConfirm(null);
                }}
              >
                Запустить
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {toast ? <div className="toast">{toast}</div> : null}
    </div>
  );
}

function setLoginDismissedState(_v: boolean): void {
  // Закрытие окна входа не должно блокировать повторный показ при logout:
  // флагом управляет autoLoginShownRef в логике выше; здесь только сброс текста кода.
  void _v;
}
