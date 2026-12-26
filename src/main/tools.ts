import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import {
  MAX_OUTPUT_CHARS,
  MAX_READ_BYTES,
  MAX_WRITE_BYTES,
  assessCommand,
  truncateChars,
} from '../shared/tools';
import type { TreeNode } from '../shared/types';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-electron',
  '.next',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  '.turbo',
  '.idea',
  '.vscode',
]);

export function assertProjectRoot(root: string): string {
  const resolved = path.resolve(root);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Папка проекта не найдена: ${resolved}`);
  }
  if (!stat.isDirectory()) throw new Error(`Это не папка: ${resolved}`);
  return resolved;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/** Разрешает только пути внутри проекта; абсолютный путь допустим, только если он внутри. */
export function safeResolve(rootInput: string, relInput: string): string {
  const root = assertProjectRoot(rootInput);
  const rel = String(relInput ?? '').trim();
  let target: string;
  if (!rel || rel === '.') target = root;
  else if (path.isAbsolute(rel)) target = path.resolve(rel);
  else target = path.resolve(root, rel);
  if (!isInside(root, target)) {
    throw new Error(`Путь вне проекта запрещён: ${relInput}`);
  }
  return target;
}

export function listTree(rootInput: string, maxDepth = 5, maxEntries = 600): TreeNode[] {
  const root = assertProjectRoot(rootInput);
  let count = 0;
  const walk = (dir: string, relBase: string, depth: number, isRoot = false): TreeNode[] => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (isRoot) {
        throw new Error(`Не удалось прочитать папку проекта: ${err instanceof Error ? err.message : String(err)}`);
      }
      return [];
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const nodes: TreeNode[] = [];
    for (const entry of entries) {
      if (count >= maxEntries) break;
      if (entry.name.startsWith('.') && entry.name !== '.env.example') {
        // Скрытые служебные папки вроде .git не показываем; обычные dotfiles пропускаем тоже,
        // чтобы дерево не тонуло в мусоре.
        if (entry.isDirectory()) continue;
        if (IGNORED_DIRS.has(entry.name)) continue;
      }
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      count += 1;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const node: TreeNode = { name: entry.name, rel, type: 'dir' };
        if (depth < maxDepth) node.children = walk(path.join(dir, entry.name), rel, depth + 1);
        nodes.push(node);
      } else if (entry.isFile()) {
        let size: number | undefined;
        try {
          size = fs.statSync(path.join(dir, entry.name)).size;
        } catch {
          size = undefined;
        }
        nodes.push({ name: entry.name, rel, type: 'file', size });
      }
    }
    return nodes;
  };
  return walk(root, '', 0, true);
}

export interface FileListing {
  path: string;
  type: 'dir' | 'file';
  size?: number;
}

export function listFilesTool(rootInput: string, relInput = ''): FileListing[] {
  const dir = safeResolve(rootInput, relInput);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Не удалось прочитать папку ${relInput || '.'}: ${String(err)}`);
  }
  return entries
    .filter((e) => !(e.isDirectory() && IGNORED_DIRS.has(e.name)))
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 300)
    .map((e) => {
      const out: FileListing = {
        path: relInput ? `${String(relInput).replace(/\/+$/, '')}/${e.name}` : e.name,
        type: e.isDirectory() ? 'dir' : 'file',
      };
      if (e.isFile()) {
        try {
          out.size = fs.statSync(path.join(dir, e.name)).size;
        } catch {
          // ignore
        }
      }
      return out;
    });
}

function looksBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

export interface ReadResult {
  path: string;
  /** Путь относительно проекта (как ввёл вызывающий, нормализованный к '/') */
  rel: string;
  content: string;
  size: number;
  exists: boolean;
}

export function readFileTool(rootInput: string, relInput: string): ReadResult {
  const target = safeResolve(rootInput, relInput);
  const root = assertProjectRoot(rootInput);
  const rel = path.relative(root, target).split(path.sep).join('/');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    return { path: target, rel, content: '', size: 0, exists: false };
  }
  if (!stat.isFile()) throw new Error(`Это не файл: ${relInput}`);
  if (stat.size > MAX_READ_BYTES) {
    throw new Error(
      `Файл слишком большой для чтения (${stat.size} байт, лимит ${MAX_READ_BYTES}). Открой его во внешнем редакторе.`,
    );
  }
  const buffer = fs.readFileSync(target);
  if (looksBinary(buffer)) throw new Error(`Файл выглядит как бинарный и не будет прочитан как текст: ${relInput}`);
  return { path: target, rel, content: buffer.toString('utf8'), size: stat.size, exists: true };
}

export interface SearchHit {
  path: string;
  line: number;
  text: string;
}

export function searchFilesTool(rootInput: string, queryInput: string): SearchHit[] {
  const root = assertProjectRoot(rootInput);
  const query = String(queryInput || '').trim().toLowerCase();
  if (!query) throw new Error('Пустой поисковый запрос.');
  if (query.length > 200) throw new Error('Запрос слишком длинный (максимум 200 символов).');
  const hits: SearchHit[] = [];
  let scanned = 0;
  const walk = (dir: string, relBase: string): void => {
    if (hits.length >= 80 || scanned >= 2000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (hits.length >= 80 || scanned >= 2000) return;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
          walk(path.join(dir, entry.name), relBase ? `${relBase}/${entry.name}` : entry.name);
        }
      } else if (entry.isFile()) {
        const full = path.join(dir, entry.name);
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          continue;
        }
        if (size > MAX_READ_BYTES) continue;
        scanned += 1;
        let buffer: Buffer;
        try {
          buffer = fs.readFileSync(full);
        } catch {
          continue;
        }
        if (looksBinary(buffer)) continue;
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        const lines = buffer.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < 80; i += 1) {
          if (lines[i].toLowerCase().includes(query)) {
            hits.push({ path: rel, line: i + 1, text: lines[i].trim().slice(0, 220) });
          }
        }
      }
    }
  };
  walk(root, '');
  return hits;
}

export interface WriteResult {
  path: string;
  rel: string;
  size: number;
  created: boolean;
}

/** Запись — только после подтверждения diff в UI (вызывающий код это гарантирует); здесь лимит размера и атомарная запись. */
export function writeFileTool(rootInput: string, relInput: string, contentInput: string): WriteResult {
  const target = safeResolve(rootInput, relInput);
  const root = assertProjectRoot(rootInput);
  const rel = path.relative(root, target).split(path.sep).join('/');
  if (!rel || rel.endsWith('/')) throw new Error('Не указан файл для записи.');
  const content = String(contentInput ?? '');
  const byteLen = Buffer.byteLength(content, 'utf8');
  if (byteLen > MAX_WRITE_BYTES) {
    throw new Error(`Слишком большой файл для записи (${byteLen} байт, лимит ${MAX_WRITE_BYTES}).`);
  }
  const existed = fs.existsSync(target);
  if (existed && fs.statSync(target).isDirectory()) throw new Error(`Это папка, а не файл: ${relInput}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.703070-tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, target);
  return { path: target, rel, size: byteLen, created: !existed };
}

export interface RunResult {
  exitCode: number | null;
  signal: string | null;
  output: string;
  truncated: boolean;
  durationMs: number;
}

/**
 * Shell-команда в папке проекта. Blocked-команды запрещены всегда,
 * dangerous требуют dangerConfirmed=true (renderer просил ввести YES).
 */
export function runCommandTool(
  rootInput: string,
  commandInput: string,
  opts: { dangerConfirmed?: boolean; timeoutMs?: number } = {},
): Promise<RunResult> {
  const root = assertProjectRoot(rootInput);
  const command = String(commandInput || '').trim();
  const assessment = assessCommand(command);
  if (assessment.level === 'blocked') {
    return Promise.reject(new Error(`Запрещено: ${assessment.reason || 'опасная команда'}. Агент не выполнит это ни при каких условиях.`));
  }
  if (assessment.level === 'dangerous' && !opts.dangerConfirmed) {
    return Promise.reject(
      new Error(`Опасная команда (${assessment.reason}). Нужно явное подтверждение пользователя с вводом YES.`),
    );
  }
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 1000 ? opts.timeoutMs : 120_000;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      cwd: root,
      env: { ...process.env, CI: '1' },
      windowsHide: true,
    });
    let output = '';
    let total = 0;
    let truncated = false;
    const append = (chunk: Buffer | string) => {
      const text = String(chunk);
      total += text.length;
      if (output.length < MAX_OUTPUT_CHARS * 2) {
        output += text;
      }
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500).unref?.();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Не удалось запустить команду: ${String(err)}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const trimmed = truncateChars(output, MAX_OUTPUT_CHARS);
      resolve({
        exitCode: code,
        signal: signal ? String(signal) : null,
        output: trimmed,
        truncated: truncated || total > MAX_OUTPUT_CHARS,
        durationMs: Date.now() - started,
      });
    });
  });
}
