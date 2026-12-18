// Read-only material ledger overview: compact 8-column layout, fact labels,
// allocation chips, filters, and chip-to-drawer navigation. No writes.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.TEST_URL || 'http://127.0.0.1:8767';
const PRODUCTION = BASE === 'http://127.0.0.1:8766';
const PROD = 'D:/DSH_workspace/通信工程流程管理平台';
const CDP = 'http://127.0.0.1:9225';
const EXPECTED_BROWSER = process.env.EXPECTED_BROWSER || '6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const output = PRODUCTION ? PROD : path.join(ROOT, 'test-artifacts/materials-ledger');
const report = {status: 'running', url: BASE, mode: PRODUCTION ? 'production' : 'fixture', checks: [], business_writes: [], external_requests: [], uncaught_exceptions: []};
let ws, session, target, next = 0;
const calls = new Map();
const check = (ok, label, detail) => { if (!ok) throw Error('CHECK FAILED ' + label + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); report.checks.push(label); console.log('PASS ' + label); };
const get = async route => { const r = await fetch(BASE + route, {cache: 'no-store'}); if (!r.ok) throw Error(route + ' ' + r.status); return r.json(); };
const send = (method, params = {}, sid = session) => new Promise((resolve, reject) => { const id = ++next, timer = setTimeout(() => { calls.delete(id); reject(Error('CDP timeout ' + method)); }, 18000); calls.set(id, {resolve, reject, timer}); ws.send(JSON.stringify({id, method, params, ...(sid ? {sessionId: sid} : {})})); });
const ev = async expression => { const r = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true}); if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails)); return r.result?.value; };
const wait = async (fn, label) => { const end = Date.now() + 20000; while (Date.now() < end) { if (await fn()) return; await new Promise(r => setTimeout(r, 80)); } throw Error('Timeout ' + label); };
const click = s => ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.focus({preventScroll:true});e.click();})()`);
const screenshot = async name => { await fs.mkdir(output, {recursive: true}); const r = await send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false}); await fs.writeFile(path.join(output, name), Buffer.from(r.data, 'base64')); };

try {
  const boot = await get('/api/bootstrap');
  const material = await get('/api/materials/bootstrap');
  const version = await fetch(CDP + '/json/version').then(r => r.json());
  if (!version.webSocketDebuggerUrl.endsWith('/' + EXPECTED_BROWSER)) throw Error('Dedicated Chrome browser UUID changed');
  ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, {once: true}); ws.addEventListener('error', reject, {once: true}); });
  ws.addEventListener('message', event => { const m = JSON.parse(event.data); if (m.id) { const c = calls.get(m.id); if (c) { clearTimeout(c.timer); calls.delete(m.id); m.error ? c.reject(Error(JSON.stringify(m.error))) : c.resolve(m.result || {}); } } else if (m.sessionId === session) { if (m.method === 'Runtime.exceptionThrown') report.uncaught_exceptions.push(m.params.exceptionDetails); if (m.method === 'Network.requestWillBeSent') { const r = m.params.request; if (!['GET', 'HEAD'].includes(r.method)) report.business_writes.push({method: r.method, url: r.url}); if (/^https?:/.test(r.url) && new URL(r.url).origin !== BASE) report.external_requests.push(r.url); } } });
  target = (await send('Target.createTarget', {url: 'about:blank'}, null)).targetId;
  session = (await send('Target.attachToTarget', {targetId: target, flatten: true}, null)).sessionId;
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride', {width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false});
  await send('Page.navigate', {url: BASE});
  await wait(() => ev("!!document.querySelector('button[data-view=materials]')"), 'shell');
  await click('button[data-view=materials]');
  await wait(() => ev(`document.querySelectorAll('tbody[data-material-document]').length===${material.documents.length}`), 'all documents');

  check(await ev("[...document.querySelectorAll('.material-table thead th')].map(h=>h.textContent.trim()).join('|')") === '状态|单号 / 来源|物料 / 规格|数量|分配|日期|工程类型|操作', 'eight agreed ledger headers');
  check(await ev("document.querySelectorAll('tbody[data-material-document]').length") === material.documents.length, 'every document renders one tbody');
  check(await ev("document.documentElement.scrollWidth<=innerWidth+1"), 'no page overflow at 1600px');

  const rows = await ev("document.querySelectorAll('.material-ledger-row').length");
  check(rows === material.documents.reduce((n, d) => n + Math.max(1, (d.lines || []).length), 0), 'one ledger row per material line');

  const rendered = await ev(`Object.fromEntries([...document.querySelectorAll('tbody[data-material-document]')].map(g=>[g.dataset.materialDocument,{number:g.querySelector('.record-name')?.textContent.trim()||'',type:g.querySelector('[data-testid=material-document-type]')?.textContent.trim()||'',status:g.querySelector('[data-testid=material-document-status]')?.textContent.trim()||'',date:g.querySelector('.ledger-date-stack')?.textContent||'',chips:[...g.querySelectorAll('.ledger-alloc-chip')].map(c=>({count:Number(c.dataset.siteCount),text:c.textContent.trim(),title:c.title}))}]))`);
  const failures = [];
  for (const doc of material.documents) {
    const r = rendered[doc.id];
    if (!r) { failures.push(doc.id + ':missing'); continue; }
    if (doc.number && r.number !== doc.number) failures.push(doc.id + ':number');
    if (doc.date && !r.date.includes(doc.date)) failures.push(doc.id + ':date');
    const allocated = (doc.lines || []).filter(l => (l.allocations || []).length).length;
    if (r.chips.filter(c => c.count > 0).length < allocated) failures.push(doc.id + ':chip count');
  }
  check(failures.length === 0, 'document number, date and allocation chips preserve ledger facts', failures.slice(0, 6));

  const selected = material.documents.find(d => (d.lines || []).some(l => (l.allocations || []).length));
  const chipSelector = `[data-material-document="${selected.id}"] .ledger-alloc-chip:not(.is-empty)`;
  await click(chipSelector);
  await wait(() => ev("document.querySelector('#material-drawer').open"), 'drawer from chip');
  await wait(() => ev("!document.querySelector('#material-allocation-popover').hidden"), 'popover from chip');
  check(await ev("document.querySelector('#material-title').textContent.trim().length>0"), 'drawer title shows the document identity');
  check(await ev("document.querySelectorAll('#material-allocation-popover [data-allocation-id]').length>0"), 'allocation popover lists the line allocations');
  await click('[data-material-action=close-allocation]');
  await click('#material-drawer [data-material-action=close]');
  await wait(() => ev("!document.querySelector('#material-drawer').open"), 'drawer closed');

  const channel = 'pms';
  await ev(`(()=>{const s=document.querySelector('#material-channel-filter');s.value=${JSON.stringify(channel)};s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await new Promise(r => setTimeout(r, 250));
  check(await ev("document.querySelectorAll('tbody[data-material-document]').length") === material.documents.filter(d => d.channel === channel).length, 'channel filter counts documents');
  await ev("(()=>{const s=document.querySelector('#material-channel-filter');s.value='all';s.dispatchEvent(new Event('change',{bubbles:true}));})()");

  await send('Emulation.setDeviceMetricsOverride', {width: 1280, height: 900, deviceScaleFactor: 1, mobile: false});
  check(await ev("document.documentElement.scrollWidth<=innerWidth+1"), 'no page overflow at 1280px');
  check(await ev("document.querySelector('.material-ledger-wrap').scrollWidth>document.querySelector('.material-ledger-wrap').clientWidth"), 'ledger scrolls internally at 1280px');
  await screenshot('物资台账_精简列.png');

  check(report.business_writes.length === 0, 'read-only ledger inspection makes zero writes', report.business_writes);
  check(report.external_requests.length === 0, 'no external requests');
  check(report.uncaught_exceptions.length === 0, 'no uncaught browser exceptions');
  report.status = 'passed';
  report.verified_at = new Date().toISOString();
  report.documents = material.documents.length;
  report.material_lines = material.documents.reduce((n, d) => n + (d.lines || []).length, 0);
  await fs.mkdir(output, {recursive: true});
  await fs.writeFile(path.join(output, PRODUCTION ? 'production.json' : 'fixture.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({status: report.status, checks: report.checks.length, documents: report.documents, writes: report.business_writes.length, external: report.external_requests.length, errors: report.uncaught_exceptions.length}, null, 2));
} finally {
  if (target) await send('Target.closeTarget', {targetId: target}, null).catch(() => {});
  ws?.close();
}
