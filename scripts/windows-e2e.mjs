// Windows-E2E на GitHub Actions (windows-latest): настоящий Electron-процесс
// приложения против локального мок-шлюза. Три фазы:
//  1) holdopen — finish+[DONE] при открытом сокете: стрим гаснет по терминалу.
//  2) stall — контент пошёл и поток замер навсегда (только :ping): клиент
//     обязан сам завершить частичный ответ (~20 с) с плашкой обрыва и кнопкой
//     «Продолжить ответ», а не висеть в «СТРИМИНГ…».
//  3) segmented — длинный ответ шлюз режет на части (703070_xfer), клиент
//     прозрачно добирает сегменты через /v1/chat/segment и показывает всё.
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
const BASE = `http://127.0.0.1:${PORT}`;
const log = (m) => console.log(`[e2e] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let mock = null;
let phaseOut = '';
let allMockOut = '';
function startMock(mode) {
  phaseOut = '';
  mock = spawn(process.execPath, [path.join(root, 'scripts/mock-gateway.mjs')], {
    env: { ...process.env, MOCK_PORT: String(PORT), MOCK_MODE: mode },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  mock.stdout.on('data', (d) => { phaseOut += d; allMockOut += d; process.stdout.write(`[mock:${mode}] ${d}`); });
  mock.stderr.on('data', (d) => { phaseOut += d; allMockOut += d; process.stderr.write(`[mock:${mode}-err] ${d}`); });
  return mock;
}
async function waitMockReady() {
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    if (phaseOut.includes('MOCK_READY')) return;
    await sleep(200);
  }
  throw new Error('mock не поднялся:\n' + phaseOut);
}
async function stopMock() {
  try { if (mock) mock.kill(); } catch { /* ignore */ }
  await sleep(600);
}

let electronApp = null;
let failed = false;
const resultLines = [];
try {
  startMock('holdopen');
  await waitMockReady();
  const { _electron: electron } = await import('playwright-core');
  const electronPath = require('electron');
  log(`launch electron: ${electronPath} args=[.]`);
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

  // --- Вход: приложение само показывает модалку; жмём «Начать вход». ---
  const loginBtn = page.getByRole('button', { name: 'Начать вход' });
  await loginBtn.waitFor({ state: 'visible', timeout: 30000 });
  await loginBtn.click();
  log('clicked Начать вход, жду approved…');
  await page.locator('.modal-card').waitFor({ state: 'detached', timeout: 40000 });
  log('logged in (modal gone)');

  const box = page.locator('textarea').first();
  await box.waitFor({ state: 'visible', timeout: 15000 });

  async function pollUntil(label, timeoutMs, check) {
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < timeoutMs) {
      last = await check();
      log(`poll[${label}] t=${Date.now() - t0}ms ${JSON.stringify(last)}`);
      if (last.ok) return Date.now() - t0;
      await page.waitForTimeout(500);
    }
    throw new Error(`таймаут фазы ${label}: ${JSON.stringify(last)}`);
  }

  // --- Фаза 1: holdopen (финал + [DONE], сокет открыт) ---
  await box.fill('Здарова');
  await box.press('Enter');
  log('phase1 sent, жду гашения стрима по [DONE]…');
  const elapsed1 = await pollUntil('holdopen', 25000, async () => {
    const hasAnswer = (await page.getByText('Всё завершается по [DONE]').count()) > 0;
    const streamingCount = await page.locator('.streaming-ind').count();
    const stopCount = await page.getByRole('button', { name: 'Стоп' }).count();
    return { ok: hasAnswer && streamingCount === 0 && stopCount === 0, hasAnswer, streamingCount, stopCount };
  });
  if (!phaseOut.includes('MOCK_CHAT')) throw new Error('мок не получил chat-запрос (phase1)');
  await page.screenshot({ path: 'e2e-final.png' });
  resultLines.push(`OK phase=holdopen elapsedMs=${elapsed1}`);
  log(`phase1 done in ${elapsed1}ms`);

  // --- Фаза 2: stall (контент, затем вечное молчание с :ping) ---
  await stopMock();
  startMock('stall');
  await waitMockReady();
  await box.fill('проверка зависания');
  await box.press('Enter');
  log('phase2 sent, жду stall-complete (~20с)…');
  const elapsed2 = await pollUntil('stall', 45000, async () => {
    const hasPartial = (await page.getByText('Ответ обрывается на середине').count()) > 0;
    const streamingCount = await page.locator('.streaming-ind').count();
    const stopCount = await page.getByRole('button', { name: 'Стоп' }).count();
    const hasContinue = (await page.getByRole('button', { name: 'Продолжить ответ' }).count()) > 0;
    return { ok: hasPartial && streamingCount === 0 && stopCount === 0 && hasContinue, hasPartial, streamingCount, stopCount, hasContinue };
  });
  if (!phaseOut.includes('MOCK_CHAT')) throw new Error('мок не получил chat-запрос (phase2)');
  await page.screenshot({ path: 'e2e-stall.png' });
  resultLines.push(`OK phase=stall elapsedMs=${elapsed2}`);
  log(`phase2 done in ${elapsed2}ms`);

  // --- Фаза 3: segmented (первый сегмент + остаток отдельным запросом) ---
  await stopMock();
  startMock('segmented');
  await waitMockReady();
  await box.fill('проверка сегментов');
  await box.press('Enter');
  log('phase3 sent, жду сборку сегментов…');
  const elapsed3 = await pollUntil('segmented', 30000, async () => {
    const hasPart1 = (await page.getByText('Первая часть ответа.').count()) > 0;
    const hasPart2 = (await page.getByText('Сегменты собраны полностью.').count()) > 0;
    const streamingCount = await page.locator('.streaming-ind').count();
    const stopCount = await page.getByRole('button', { name: 'Стоп' }).count();
    return { ok: hasPart1 && hasPart2 && streamingCount === 0 && stopCount === 0, hasPart1, hasPart2, streamingCount, stopCount };
  });
  if (!phaseOut.includes('/v1/chat/segment')) throw new Error('клиент не запросил /v1/chat/segment (phase3)');
  await page.screenshot({ path: 'e2e-segmented.png' });
  resultLines.push(`OK phase=segmented elapsedMs=${elapsed3}`);
  log(`phase3 done in ${elapsed3}ms`);

  writeFileSync('e2e-result.txt', resultLines.join('\n') + '\n--- mock log ---\n' + allMockOut);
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
  writeFileSync('e2e-result.txt', resultLines.join('\n') + `\nFAIL\n${String(err)}\n--- mock log ---\n${allMockOut}`);
} finally {
  try { if (electronApp) await electronApp.close(); } catch { /* ignore */ }
  await stopMock();
}
process.exit(failed ? 1 : 0);
