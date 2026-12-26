import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  listFilesTool,
  listTree,
  readFileTool,
  runCommandTool,
  safeResolve,
  searchFilesTool,
  writeFileTool,
} from './tools';

let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-tools-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.txt'), 'hello TODO world\nsecond line\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# Demo\n');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'junk.txt'), 'TODO in deps\n');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('project tools', () => {
  it('read/list/search внутри проекта, node_modules пропущен в поиске', () => {
    expect(readFileTool(root, 'src/a.txt').content).toContain('TODO');
    expect(readFileTool(root, 'missing.txt').exists).toBe(false);
    const files = listFilesTool(root, '').map((f) => f.path);
    expect(files).toContain('README.md');
    expect(files).not.toContain('node_modules');
    const hits = searchFilesTool(root, 'todo');
    expect(hits).toEqual([{ path: 'src/a.txt', line: 1, text: 'hello TODO world' }]);
  });

  it('дерево не показывает node_modules', () => {
    const tree = listTree(root);
    const names = JSON.stringify(tree);
    expect(names).toContain('README.md');
    expect(names).not.toContain('node_modules');
  });

  it('write создаёт файл с подпапками и перезаписывает', () => {
    const first = writeFileTool(root, 'deep/nested/new.txt', 'abc');
    expect(first.created).toBe(true);
    expect(fs.readFileSync(path.join(root, 'deep/nested/new.txt'), 'utf8')).toBe('abc');
    const second = writeFileTool(root, 'deep/nested/new.txt', 'xyz');
    expect(second.created).toBe(false);
    expect(readFileTool(root, 'deep/nested/new.txt').content).toBe('xyz');
  });

  it('выход за пределы проекта запрещён', () => {
    expect(() => safeResolve(root, '../outside.txt')).toThrow(/вне проекта/);
    expect(() => readFileTool(root, '../../etc/passwd')).toThrow(/вне проекта/);
    expect(() => writeFileTool(root, '../evil.txt', 'x')).toThrow(/вне проекта/);
    expect(fs.existsSync(path.join(os.tmpdir(), 'evil.txt'))).toBe(false);
  });

  it('run_command выполняет безопасную команду и показывает вывод', async () => {
    const res = await runCommandTool(root, `${JSON.stringify(process.execPath)} -e "console.log(12345)"`);
    expect(res.exitCode).toBe(0);
    expect(res.output).toContain('12345');
  });

  it('run_command блокирует разрушительную и требует подтверждения для опасной', async () => {
    await expect(runCommandTool(root, 'rm -rf /')).rejects.toThrow(/Запрещено/);
    await expect(runCommandTool(root, 'rm -f some-file.txt')).rejects.toThrow(/Опасная команда/);
  });
});

describe('listTree: корни папок', () => {
  it('пустая папка даёт пустое дерево, а не ошибку', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-empty-'));
    try {
      expect(listTree(dir)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('нечитаемый корень бросает понятную ошибку вместо тихого []', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-noread-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hi');
    fs.chmodSync(dir, 0o000);
    try {
      expect(() => listTree(dir)).toThrow(/Не удалось прочитать папку проекта/);
    } finally {
      fs.chmodSync(dir, 0o755);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
