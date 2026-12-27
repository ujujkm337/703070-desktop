// Windows-E2E на GitHub Actions (windows-latest): настоящий Electron-процесс
// приложения против локального мок-шлюза в режиме holdopen (finish+[DONE],
// сокет открыт, только :ping). Проверяет: device-login через UI, отправку
// сообщения и ГАСНУНИЕ стриминга после [DONE] без закрытия сокета — тот самый
// сценарий «СТРИМИНГ… навсегда».
// Запуск: node scripts/windows-e2e.mjs   (нужен playwright-core, в CI ставится --no-save)
// ВАЖНО: никаких page.evaluate/waitForFunction — CSP приложения (script-src 'self')
// запрещает eval в главном мире. Только locator-API (изолированный utility-world).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.MOCK_PORT || 8787);
const MODE = process.env.MOCK_MODE || 'holdopen';
const BASE = `http://127.0.0.1:${PORT}`;
const log = (m) => console.log(`[e2e] ${m}`);

let mockOut = '';
const mock = spawn(process.execPath, [path.join(root, 'scripts/mock-gateway.mjs')], {
  env: { ...process.env, MOCK_PORT: String(PORT), MOCK_MODE: MODE },
  stdio: ['ignore', 'pipe', 'pipe'],
});
mock.stdout.on('data', (d) => { mockOut += d; process.stdout.write(`[mock] ${d}`); });
mock.stderr.on('data', (d) => { mockOut += d; process.stderr.write(`[mock-err] ${d}`); });

async function waitMockReady() {
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    if (mockOut.includes('MOCK_READY')) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('mock не поднялся:\n' + mockOut);
}

let electronApp = null;
let failed = false;
try {
  await waitMockReady();
  const { _electron: electron } = await import('playwright-core');
  const electronPath = require('electron');
  log(`launch electron: ${electronPath} args=[.] mode=${MODE}`);
  electronApp = await electron.launch({
    executablePath: electronPath,
    args: ['.'],
    cwd: root,
    timeout: 90000,
    env: { ...process.env, AGENT_API_URL: BASE },
  });
  const page = await electronApp.firstWindow();
  page.on('console', (msg) => log(`page console ${msg.type()}: ${msg.text().slice(0, 200)}`));
  page.on('pageerror', (err) => log(`pageerror: ${String(err).slice(0, 300)}`));
  await page.waitForLoadState('load').catch(() => undefined);

  // 1) Вход: приложение само показывает модалку; жмём «Начать вход».
  const loginBtn = page.getByRole('button', { name: 'Начать вход' });
  await loginBtn.waitFor({ state: 'visible', timeout: 30000 });
  await loginBtn.click();
  log('clicked Начать вход, жду approved…');
  // Модалка закрывается при loggedIn (showLogin && !loggedIn).
  await page.locator('.modal-card').waitFor({ state: 'detached', timeout: 40000 });
  log('logged in (modal gone)');

  // 2) Отправляем сообщение.
  const box = page.locator('textarea').first();
  await box.waitFor({ state: 'visible', timeout: 15000 });
  await box.fill('Здарова');
  await box.press('Enter');
  log('message sent, жду завершения стрима…');

  // 3) Ответ пришёл И стрим погас И кнопка снова «Отправить» (не «Стоп»).
  const t0 = Date.now();
  let elapsed = -1;
  while (Date.now() - t0 < 25000) {
    const hasAnswer = (await page.getByText('Всё завершается по [DONE]').count()) > 0;
    const streamingCount = await page.locator('.streaming-ind').count();
    const stopCount = await page.getByRole('button', { name: 'Стоп' }).count();
    log(`poll t=${Date.now() - t0}ms answer=${hasAnswer} streaming=${streamingCount} stop=${stopCount}`);
    if (hasAnswer && streamingCount === 0 && stopCount === 0) {
      elapsed = Date.now() - t0;
      break;
    }
    await page.waitForTimeout(500);
  }
  if (elapsed < 0) throw new Error('стрим не завершился за 25с при открытом сокете (holdopen)');
  log(`stream finished in ${elapsed}ms (mode=${MODE})`);
  if (!mockOut.includes('MOCK_CHAT')) throw new Error('мок не получил ни одного chat-запроса');
  await page.screenshot({ path: 'e2e-final.png' });
  writeFileSync('e2e-result.txt', `OK mode=${MODE} elapsedMs=${elapsed}\n${mockOut}`);
  log('WINDOWS_E2E_OK');
} catch (err) {
  failed = true;
  console.error('[e2e] FAIL:', err && err.stack ? err.stack : err);
  try {
    if (electronApp) {
      const page = electronApp.windows()[0];
      if (page) {
        await page.screenshot({ path: 'e2e-failure.png' }).catch(() => undefined);
        const text = await page.locator('body').innerText().then((x) => x.slice(0, 4000)).catch(() => '');
        writeFileSync('e2e-failure.txt', text);
      }
    }
  } catch { /* ignore */ }
  writeFileSync('e2e-result.txt', `FAIL mode=${MODE}\n${String(err)}\n--- mock log ---\n${mockOut}`);
} finally {
  try { if (electronApp) await electronApp.close(); } catch { /* ignore */ }
  try { mock.kill(); } catch { /* ignore */ }
}
process.exit(failed ? 1 : 0);
