import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BROWSER_BASE || 'http://127.0.0.1:8767';
const CHROME = 'http://127.0.0.1:9225';
const EXPECTED = (process.env.EXPECTED_BROWSER || '').trim();
let passed = 0;
function check(ok, name, detail = '') {
  if (!ok) throw new Error(`FAIL ${name}${detail ? ` (${detail})` : ''}`);
  passed += 1;
  console.log(`PASS ${name}`);
}
async function json(url) { return (await fetch(url)).json(); }

const tabs = await json(`${CHROME}/json/list`);
const page = tabs.find((item) => item.type === 'page' && (!EXPECTED || item.id === EXPECTED)) || tabs.find((item) => item.type === 'page');
if (!page) throw new Error('No Chrome page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve) => { ws.onopen = resolve; });
let nextId = 0;
const pending = new Map();
const events = [];
const waiters = [];
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    message.error ? reject(message.error) : resolve(message.result);
    return;
  }
  if (!message.method) return;
  events.push(message);
  for (const waiter of [...waiters]) {
    if (waiter.predicate(message)) {
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(message);
    }
  }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
};
const waitEvent = (predicate, timeout = 12000) => new Promise((resolve, reject) => {
  const existing = events.find(predicate);
  if (existing) return resolve(existing);
  const waiter = { predicate, resolve };
  waiters.push(waiter);
  setTimeout(() => {
    const index = waiters.indexOf(waiter);
    if (index >= 0) waiters.splice(index, 1);
    reject(new Error('timeout waiting for event'));
  }, timeout);
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await send('Page.enable');
await send('Runtime.enable');
await send('Fetch.enable', { patterns: [{ urlPattern: '*api/bootstrap*', requestStage: 'Request' }] });
await send('Page.navigate', { url: `${BASE}/?shell=1&boot-test=1` });
const paused = await waitEvent((message) => message.method === 'Fetch.requestPaused');
await sleep(450);
const early = await evaluate(`(() => ({
  navCount: document.querySelector('[data-view="ledger"] .nav-count')?.textContent || '',
  shell: !!document.querySelector('.shell-loading'),
  text: document.querySelector('#main-content')?.innerText || '',
  footer: document.querySelector('#footer-meta')?.textContent || '',
  shellRequest: performance.getEntriesByType('resource').some((entry) => entry.name.includes('/api/shell'))
}))()`);
check(early.shell, 'shell skeleton is visible before bootstrap returns');
check(early.shellRequest, 'shell endpoint requested');
check(Number(early.navCount) > 0, 'sidebar count rendered from shell');
check(early.text.includes('正在读取站点数据'), 'shell loading text visible');
check(early.footer.includes('外壳已加载'), 'footer marks shell state');

await send('Fetch.continueRequest', { requestId: paused.params.requestId });
await send('Fetch.disable');
await evaluate("document.querySelector('[data-view=\"ledger\"]')?.click()");
const rowDeadline = Date.now() + 8000;
while (Date.now() < rowDeadline) {
  if (await evaluate("document.querySelectorAll('.site-ledger-table tbody tr').length > 0")) break;
  await sleep(200);
}
const full = await evaluate(`(() => ({
  rows: document.querySelectorAll('.site-ledger-table tbody tr').length,
  shell: !!document.querySelector('.shell-loading'),
  shellCount: document.querySelector('[data-view="ledger"] .nav-count')?.textContent || ''
}))()`);
check(full.rows > 0, 'full bootstrap replaces shell with ledger rows');
check(!full.shell, 'shell skeleton removed after bootstrap');
check(Number(full.shellCount) > 0, 'full count visible');

await send('Page.navigate', { url: `${BASE}/?shell=0&boot-test=2` });
const legacyDeadline = Date.now() + 8000;
while (Date.now() < legacyDeadline) {
  if (await evaluate("document.querySelectorAll('tr').length > 0")) break;
  await sleep(200);
}
const legacy = await evaluate(`(() => ({
  rows: document.querySelectorAll('tr').length,
  shell: !!document.querySelector('.shell-loading'),
  shellRequest: performance.getEntriesByType('resource').some((entry) => entry.name.includes('/api/shell'))
}))()`);
check(!legacy.shellRequest, 'shell=0 skips shell request');
check(!legacy.shell, 'shell=0 keeps legacy loading path');
check(legacy.rows > 0, 'legacy path renders data');

const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
fs.mkdirSync('test-artifacts', { recursive: true });
fs.writeFileSync(path.join('test-artifacts', 'shell-legacy.png'), Buffer.from(shot.data, 'base64'));
console.log(`=== shell boot: ${passed} checks ===`);
ws.close();
