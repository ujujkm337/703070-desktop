import { describe, expect, it } from 'vitest';
import {
  HttpRequestError,
  cleanErrorMessage,
  explainNetworkError,
  toUserErrorMessage,
} from './errors';

describe('cleanErrorMessage', () => {
  it('снимает IPC-обёртку Electron и Error:', () => {
    expect(
      cleanErrorMessage("Error invoking remote method 'chat:start': Error: Таймаут: сервер не ответил вовремя."),
    ).toBe('Таймаут: сервер не ответил вовремя.');
  });

  it('распутывает двойную обёртку «Сеть недоступна: Error: Таймаут:»', () => {
    const raw =
      "Error invoking remote method 'chat:start': Error: Сеть недоступна: Error: Таймаут: сервер не ответил вовремя. В РФ путь до api.703070.xyz иногда режется";
    const cleaned = cleanErrorMessage(raw);
    expect(cleaned.startsWith('Таймаут:')).toBe(true);
    expect(cleaned).not.toContain('Error');
    expect(cleaned).not.toContain('Сеть недоступна:');
  });
});

describe('explainNetworkError идемпотентна', () => {
  it('повторный вызов не оборачивает текст ещё раз', () => {
    const once = explainNetworkError(new Error('connect ETIMEDOUT 93.184.216.34:443'));
    expect(once.startsWith('Таймаут:')).toBe(true);
    const twice = explainNetworkError(new Error(once));
    expect(twice).toBe(once);
  });

  it('IPC-обёрнутый таймаут объясняется один раз', () => {
    const wrapped = new Error(
      "Error invoking remote method 'chat:start': Error: timeout after 90000ms for https://api.703070.xyz/v1/chat/completions",
    );
    const text = explainNetworkError(wrapped);
    expect(text.startsWith('Таймаут:')).toBe(true);
    expect(text).not.toContain('Error invoking');
    expect(text).not.toContain('Сеть недоступна:');
  });
});

describe('toUserErrorMessage', () => {
  it('сообщение state:putRemote с 404 приходит чистым', () => {
    const err = new Error(
      "Error invoking remote method 'state:putRemote': Error: Сервер вернул 404 при сохранении состояния.",
    );
    expect(toUserErrorMessage(err)).toBe('Сервер вернул 404 при сохранении состояния.');
  });

  it('прикладную (не сетевую) ошибку не оборачивает в «Сеть недоступна»', () => {
    expect(toUserErrorMessage(new Error('Что-то случилось с файлом на диске'))).toBe(
      'Что-то случилось с файлом на диске',
    );
  });

  it('сетевой код объясняет по-русски', () => {
    const text = toUserErrorMessage(new Error('socket hang up'));
    expect(text.startsWith('Соединение сброшено')).toBe(true);
  });

  it('abort превращается в нейтральный текст остановки', () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    expect(toUserErrorMessage(err)).toBe('Генерация остановлена пользователем.');
  });

  it('HttpRequestError отдаёт свой русский текст', () => {
    const err = new HttpRequestError(429, JSON.stringify({ error: 'slow down' }));
    const text = toUserErrorMessage(err);
    expect(text.startsWith('Лимит запросов (429)')).toBe(true);
  });
});
