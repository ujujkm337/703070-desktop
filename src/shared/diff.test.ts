import { describe, expect, it } from 'vitest';
import { unifiedDiff } from './diff';

describe('unifiedDiff', () => {
  it('одинаковые тексты — без изменений', () => {
    expect(unifiedDiff('a\nb\n', 'a\nb\n', 'x.txt')).toContain('без изменений');
  });

  it('добавление строки для нового файла', () => {
    const diff = unifiedDiff('', 'hello\nworld\n', 'new.txt');
    expect(diff).toContain('--- new.txt (было)');
    expect(diff).toContain('+++ new.txt (станет)');
    expect(diff).toContain('+hello');
    expect(diff).toContain('+world');
  });

  it('замена, удаление и контекст', () => {
    const before = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'].join('\n') + '\n';
    const after = ['one', 'two', '3', 'four', 'five', 'six', 'seven'].join('\n') + '\n';
    const diff = unifiedDiff(before, after, 'a.txt');
    expect(diff).toContain('-three');
    expect(diff).toContain('+3');
    expect(diff).toContain(' two');
    expect(diff).toContain(' four');
    expect(diff).toContain('@@');
    // далёкая строка seven не должна попадать в hunk с контекстом 3
    expect(diff).not.toContain(' seven');
  });

  it('чистый CRLF не создаёт ложный diff', () => {
    const diff = unifiedDiff('a\r\nb\r\n', 'a\nb\n', 'x.txt');
    expect(diff).toContain('без изменений');
  });
});
