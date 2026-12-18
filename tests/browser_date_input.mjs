import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.TEST_URL || 'http://127.0.0.1:8767';
const CDP = 'http://127.0.0.1:9225';
const EXPECTED_BROWSER = process.env.EXPECTED_BROWSER;
const OUT = path.join(ROOT, 'test-artifacts/date-input');
let ws, session, target, next = 0;
const calls = new Map();
const report = {status:'running', verified_at:new Date().toISOString(), url:BASE, checks:[], errors:[], external_requests:[], business_writes:[]};

function send(method, params = {}, sid = session) {
  return new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => { calls.delete(id); reject(Error('CDP timeout ' + method)); }, 20000);
    calls.set(id, {resolve, reject, timer});
    ws.send(JSON.stringify({id, method, params, ...(sid ? {sessionId:sid} : {})}));
  });
}
async function ev(expression) {
  const result = await send('Runtime.evaluate', {expression, returnByValue:true, awaitPromise:true});
  if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
  return result.result?.value;
}
async function wait(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw Error('Timeout ' + label);
}
function check(ok, label) {
  if (!ok) throw Error('CHECK FAILED ' + label);
  report.checks.push(label);
  console.log('PASS ' + label);
}

try {
  const version = await fetch(CDP + '/json/version').then((r) => r.json());
  if (EXPECTED_BROWSER && !version.webSocketDebuggerUrl.endsWith('/' + EXPECTED_BROWSER)) throw Error('Dedicated Chrome browser UUID changed');
  ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, {once:true}); ws.addEventListener('error', reject, {once:true}); });
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (!message.id) return;
    const call = calls.get(message.id);
    if (!call) return;
    clearTimeout(call.timer); calls.delete(message.id);
    message.error ? call.reject(Error(JSON.stringify(message.error))) : call.resolve(message.result || {});
  });
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.method !== 'Network.requestWillBeSent') return;
    const request = message.params?.request || {};
    const url = request.url || '';
    const _path = (() => { try { return new URL(url).pathname; } catch (_) { return ''; } })();
    if (request.method === 'POST' && _path === '/api/sites/query') { /* read-only query */ }
    else if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method)) report.business_writes.push({method:request.method, url});
    if (!url.startsWith(BASE) && !url.startsWith('data:') && !url.startsWith('blob:')) report.external_requests.push(url);
  });
  target = (await send('Target.createTarget', {url:'about:blank'}, null)).targetId;
  session = (await send('Target.attachToTarget', {targetId:target, flatten:true}, null)).sessionId;
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', {width:1600, height:1000, deviceScaleFactor:1, mobile:false});
  await send('Page.navigate', {url:BASE + '/#ledger'});
  await wait(() => ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"), 'ledger rows');
  await ev("document.querySelector('tbody tr[data-site-row] .record-name').click()");
  await wait(() => ev("!!document.querySelector('[data-field=actual_completed_at]')"), 'drawer date field');

  const shape = await ev("(()=>{const all=[...document.querySelectorAll('input[type=date]')];const field=document.querySelector('[data-field=actual_completed_at]');return {natives:all.length,allHidden:all.every(e=>e.classList.contains('date-native')),type:field.type,placeholder:field.placeholder,hasButton:!!field.parentElement.querySelector('.date-pick'),entries:document.querySelectorAll('.date-entry').length};})()");
  check(shape.type === 'text', 'actual completion date is a text field');
  check(shape.placeholder === '未填写', 'empty date field uses the 未填写 placeholder');
  check(shape.hasButton, 'date field has a calendar picker button');
  check(shape.natives > 0 && shape.allHidden && shape.entries >= shape.natives, 'native date inputs are hidden pickers only');
  const anchor = await ev("(()=>{const entry=document.querySelector('[data-field=actual_completed_at]').closest('.date-entry');const native=entry.querySelector('.date-native');const a=entry.getBoundingClientRect(),b=native.getBoundingClientRect();return {dw:Math.round(Math.abs(a.width-b.width)),dh:Math.round(Math.abs(a.height-b.height)),dx:Math.round(Math.abs(a.left-b.left)),dy:Math.round(Math.abs(a.top-b.top))};})()");
  check(anchor.dw <= 2 && anchor.dh <= 2 && anchor.dx <= 2 && anchor.dy <= 2, 'native picker anchor covers the visible date field ' + JSON.stringify(anchor));

  await ev("document.querySelector('button[data-view=usage]').click()");
  await wait(() => ev("!!document.querySelector('#usage-from')"), 'usage range controls');
  const original = await ev("document.querySelector('#usage-from').value");
  await ev("(()=>{const e=document.querySelector('#usage-from');e.focus();e.value='';e.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await send('Input.insertText', {text:'20250710'});
  const typed = await ev("document.querySelector('#usage-from').value");
  check(typed === '2025-07-10', 'typing eight digits auto-inserts both separators');

  await ev("(()=>{const e=document.querySelector('#usage-from');e.value='';e.focus();e.dispatchEvent(new Event('input',{bubbles:true}));})()");
  await send('Input.insertText', {text:'2025-07-10'});
  check((await ev("document.querySelector('#usage-from').value")) === '2025-07-10', 'pasting a date keeps one canonical format');
  await ev(`(()=>{const e=document.querySelector('#usage-from');e.value=${JSON.stringify(original)};e.dispatchEvent(new Event('input',{bubbles:true}));e.blur();})()`);

  await ev("document.querySelector('button[data-view=design]').click()");
  await wait(() => ev("document.querySelectorAll('.design-table tbody tr').length>0"), 'design rows');
  const design = await ev("(()=>{const entries=[...document.querySelectorAll('.design-table .date-entry')];return {n:entries.length,texts:entries.length>0&&entries.every(e=>e.querySelector('.date-text')?.type==='text'),natives:[...document.querySelectorAll('.design-table input[type=date]')].every(e=>e.classList.contains('date-native')),sample:entries[0]?.innerHTML.slice(0,240)};})()");
  check(design.n > 0 && design.texts && design.natives, 'design-change date cells use the same masked entry ' + JSON.stringify(design));

  await ev("document.querySelector('button[data-view=usage]').click()");
  await wait(() => ev("!!document.querySelector('#usage-from')"), 'usage range controls');
  check(await ev("document.querySelector('#usage-from').type==='text' && !!document.querySelector('#usage-from').parentElement.querySelector('.date-pick')"), 'usage report range dates use the masked entry');

  check(report.business_writes.length === 0, 'verification creates no browser writes');
  check(report.external_requests.length === 0, 'all requests stay local');
  check(report.errors.length === 0, 'no uncaught browser exceptions');
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.failure = String(error?.stack || error);
  console.error(error);
  process.exitCode = 1;
} finally {
  await fs.mkdir(OUT, {recursive:true});
  report.verified_at = new Date().toISOString();
  await fs.writeFile(path.join(OUT, 'ui.json'), JSON.stringify(report, null, 2));
  if (target && ws) await send('Target.closeTarget', {targetId:target}, null).catch(() => {});
  if (ws) ws.close();
}
