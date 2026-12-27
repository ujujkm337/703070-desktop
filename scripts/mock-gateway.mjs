// Локальный мок шлюза 703070 для Windows-E2E (node scripts/mock-gateway.mjs)
// Режимы стрима: holdopen (по умолчанию) — finish+[DONE], сокет ОТКРЫТ (:ping);
// normal — finish+[DONE] и закрытие; stall — контент и вечная тишина;
// segmented — первый сегмент + маркер 703070_xfer, остаток через /v1/chat/segment.
// Задаётся env MOCK_MODE, порт MOCK_PORT.
import http from 'node:http';

const PORT = Number(process.env.MOCK_PORT || 8787);
const MODE = process.env.MOCK_MODE || 'holdopen';
const KEY = process.env.MOCK_KEY || 'agk_test_windows_smoke';
let chatCount = 0;

function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) });
  res.end(b);
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch { /* ignore */ }
    const url = req.url || '';
    console.log(`MOCK_REQ ${req.method} ${url}`);
    if (url.startsWith('/agent')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>mock device page</body></html>');
      return;
    }
    if (url.startsWith('/api/register')) {
      return json(res, 201, { token: 'wt-test', user: { username: parsed.username || 'tester' } });
    }
    if (url.startsWith('/api/agent/device/') && url.endsWith('/poll')) {
      // pollLoop в main.ts ждёт именно status:'approved' + access_token
      return json(res, 200, { status: 'approved', access_token: 'at-test' });
    }
    if (url.includes('/approve')) return json(res, 200, { ok: true });
    if (url.startsWith('/api/agent/device')) {
      return json(res, 200, {
        device_code: 'dc1',
        user_code: 'WXYZ-2345',
        verification_url: `http://127.0.0.1:${PORT}/agent?code=WXYZ-2345`,
        expires_in: 600,
        interval: 1,
      });
    }
    if (url.startsWith('/api/agent/key')) return json(res, 200, { key: KEY });
    if (url.startsWith('/api/agent/me')) {
      // main.ts читает me.data.user.username — поэтому вложенный user
      return json(res, 200, { ok: true, user: { username: 'tester' } });
    }
    if (url.startsWith('/api/agent/logout')) return json(res, 200, { ok: true });
    if (url.startsWith('/api/desktop/state')) return json(res, 200, { ok: true, state: null });
    if (url.startsWith('/api/health') || url.startsWith('/health')) return json(res, 200, { ok: true });
    if (url.startsWith('/v1/models')) return json(res, 200, { data: [{ id: 'mock-1' }] });
    if (url.startsWith('/v1/chat/segment')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Сегменты собраны полностью.' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (url.startsWith('/v1/chat/completions')) {
      chatCount += 1;
      console.log(`MOCK_CHAT count=${chatCount} mode=${MODE}`);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (MODE === 'segmented') {
        res.write(': connected\n\n');
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Первая часть ответа. ' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ '703070_xfer': 'mockseg1234567890abcdef:1:2' })}\n\n`);
        res.end();
        return;
      }
      if (MODE === 'stall') {
        // Контент пошёл — и тишина навсегда: ни finish, ни [DONE], ни EOF,
        // только :ping. Клиент обязан сам завершить частичный ответ (stall).
        res.write(': connected\n\n');
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Ответ обрывается на середине, дальше тишина' }, finish_reason: null }] })}\n\n`);
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { clearInterval(ping); } }, 200);
        req.on('close', () => clearInterval(ping));
        return;
      }
      res.write(': connected\n\n');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Здарова! Готов к работе по Windows-тесту. ' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Всё завершается по [DONE].' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      if (MODE === 'holdopen') {
        // Сокет держим открытым и шлём только :ping — клиент обязан
        // финализироваться по [DONE], не дожидаясь EOF.
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { clearInterval(ping); } }, 200);
        req.on('close', () => clearInterval(ping));
        return;
      }
      res.end();
      return;
    }
    return json(res, 404, { error: 'not found: ' + url });
  });
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`MOCK_READY port=${PORT} mode=${MODE} key=${KEY}`);
});
