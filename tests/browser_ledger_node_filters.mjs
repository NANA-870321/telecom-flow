// Run only after the existing server and CDP Chrome are ready. Never starts/stops either.
// PowerShell: $env:TEST_URL='http://127.0.0.1:8767' # or 8766 for real, read-only data
// & 'D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe' tests/browser_ledger_node_filters.mjs
// Fixture changes GET /api/bootstrap in this test's new tab only. ALL runs block writes/external requests.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROD = 'D:/DSH_workspace/通信工程流程管理平台';
const BASE = process.env.TEST_URL || 'http://127.0.0.1:8767';
const PRODUCTION = BASE === 'http://127.0.0.1:8766';
const OUTPUT = path.join(ROOT, 'test-artifacts/ledger-node-filters');
const EXPECTED_DB = PRODUCTION ? path.join(PROD, 'data/flow.sqlite3') : path.join(ROOT, 'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const CDP = 'http://127.0.0.1:9225';
const PAGE_SIZE = 40;
const STATUSES = ['all', 'pending', 'done', 'unknown', 'in_progress', 'not_started'];
const VALID = ['done', 'not_started', 'in_progress', 'unknown'];
const SUMMARY = ['all', 'done', 'pending', 'unknown'];
const LABELS = {done:'已完成', not_started:'未开始', in_progress:'办理中', unknown:'待核对'};
const report = {
  status:'running', started_at:new Date().toISOString(), url:BASE,
  mode:PRODUCTION ? 'production' : 'fixture', expected_db:EXPECTED_DB,
  checks:[], combinations:[], scenarios:[], requests:[], blocked_writes:[],
  external_requests:[], uncaught_exceptions:[], interception_errors:[]
};
let ws, session, target, next = 0, boot, payload, activeNodes;
const calls = new Map(), intercepting = new Set();
const json = JSON.stringify;
const equal = (a, b) => json(a) === json(b);
const normalized = (site, node) => VALID.includes(site.nodes?.[node]?.status) ? site.nodes[node].status : 'unknown';
const pending = status => status === 'not_started' || status === 'in_progress';
const dbKey = value => typeof value === 'string' && path.win32.isAbsolute(value) ? path.win32.normalize(value).toLowerCase() : '';
const digest = value => createHash('sha256').update(json({nodes:value.nodes, projects:value.projects, sites:value.sites})).digest('hex');

function check(ok, label, detail) {
  if (!ok) throw new Error(`CHECK FAILED: ${label}${detail === undefined ? '' : '\n' + json(detail)}`);
  report.checks.push(label);
  if (process.env.LEDGER_VERBOSE === '1' || report.checks.length % 100 === 0) console.log(`PASS ${report.checks.length}: ${label}`);
}
async function readBootstrap() {
  const url = BASE + '/api/bootstrap';
  report.requests.push({source:'node', method:'GET', url});
  const response = await fetch(url, {redirect:'error', cache:'no-store', signal:AbortSignal.timeout(12000)});
  if (!response.ok) throw new Error(`Bootstrap HTTP ${response.status}`);
  const data = await response.json();
  if (dbKey(data.meta?.db_path) !== dbKey(EXPECTED_DB)) throw new Error(`Wrong database: ${data.meta?.db_path}; required ${EXPECTED_DB}`);
  if (!Array.isArray(data.nodes) || !Array.isArray(data.sites) || !Array.isArray(data.projects) || !data.token) throw new Error('Incomplete bootstrap');
  return data;
}

function makeFixture(real) {
  const data = structuredClone(real);
  const template = real.sites[0] || {};
  data.projects = ['A', 'B'].map((letter, i) => ({...structuredClone(real.projects[i] || {}), id:'LF-PROJECT-' + letter, code:'LF-' + letter, name:'环节筛选测试项目' + letter}));
  data.sites = [];
  const raw = ['done', 'not_started', 'in_progress', 'unknown', '', 'invalid-status', null, undefined];
  for (let group = 0; group < 3; group++) {
    for (let i = 0; i < 48; i++) {
      const id = `LF-${group}-${String(i).padStart(2, '0')}`;
      const probe = i < 24 ? 'LF-PROBE' : 'LF-OTHER';
      const site = {...structuredClone(template), id, project_id:group < 2 ? data.projects[group].id : null,
        name:`${probe} 来源档案 ${id}`, code:`CODE-${id}`, type:i % 2 ? '管线' : '基站',
        actual_completed_at:i % 3 ? `2026-10-${String(i % 28 + 1).padStart(2, '0')}` : '',
        problem_status:['normal', 'problem', 'unknown'][i % 3], notes:i % 5 ? `档案备注 ${id}` : `LF-NOTE 独立备注 ${id}`,
        issues:[], attachments:[], nodes:{}};
      // Empty, null and omitted status properties are safe even in the old overview;
      // omit no node objects because that unrelated legacy matrix requires those objects.
      for (let n = 0; n < real.nodes.length; n++) {
        const node = real.nodes[n];
        const value = raw[(i + n * 3 + group) % raw.length];
        site.nodes[node.id] = {date:i % 3 ? `2026-11-${String((i + n) % 28 + 1).padStart(2, '0')}` : '', due_date:'', note:''};
        if (value !== undefined) site.nodes[node.id].status = value;
      }
      if (i === 0 || i === 1) {
        site.name = 'LF-PROBE 同一物理位置的两条来源档案';
        site.code = 'LF-SHARED-PHYSICAL';
      }
      if (i === 0) Object.assign(site.nodes, {
        safety:{status:'unknown', date:'', due_date:'', note:''},
        start:{status:'not_started', date:'2026-11-02', due_date:'', note:''},
        settlement:{status:'done', date:'2026-11-05', due_date:'', note:''}
      });
      if (i >= 44) {
        for (const node of real.nodes) site.nodes[node.id].status = node.id === 'installation' ? 'in_progress' : 'done';
        // Distinguish legacy aggregate semantics: a lone truthy invalid fact is
        // NOT old whole-workflow unknown; a lone empty fact IS. Neither is pending.
        if (i === 44) site.nodes.safety.status = 'invalid-status';
        if (i === 45) site.nodes.safety.status = '';
      }
      data.sites.push(site);
    }
  }
  return data;
}

// Node-side oracle: no application functions/state are read or invoked.
function baseScope({view='ledger', projects='all', keyword=''} = {}) {
  const needle = keyword.trim().toLocaleLowerCase();
  return payload.sites.filter(site => {
    if (view === 'unassigned' && site.project_id) return false;
    if (projects !== 'all' && !projects.includes(site.project_id || 'unassigned')) return false;
    const project = payload.projects.find(p => p.id === site.project_id);
    const name = project?.name || (site.project_id ? '项目待核对' : '未归属');
    return !needle || [site.name, site.code, site.id, name, site.type, site.notes].join(' ').toLocaleLowerCase().includes(needle);
  });
}
function expectedSites(scope, node, status) {
  return baseScope(scope).filter(site => {
    if (status === 'all') return true;
    if (node !== 'all') return status === 'pending' ? pending(normalized(site, node)) : normalized(site, node) === status;
    // Preserve OLD whole-workflow semantics, including falsy -> unknown and truthy
    // invalid values not counted as unknown. Only selected-node mode normalizes invalids.
    const states = activeNodes.map(n => site.nodes?.[n.id]?.status || 'unknown');
    if (status === 'done') return states.every(s => s === 'done');
    return status === 'pending' ? states.some(pending) : states.includes(status);
  });
}
function expectedSummary(scope, node) {
  const sites = baseScope(scope), states = sites.map(s => normalized(s, node));
  return {all:sites.length, done:states.filter(s => s === 'done').length,
    pending:states.filter(pending).length, unknown:states.filter(s => s === 'unknown').length};
}
function sourceCompanies(site) {
  return [...new Set((site.source_records || []).filter(r => r?.source === 'tasks')
    .map(r => r.record?.['施工单位']).filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
}
function stage(site, group) {
  const chain = activeNodes.filter(n => n.group === group);
  const node = chain.find(n => site.nodes?.[n.id]?.status !== 'done') || chain.at(-1);
  return {group, node:node?.id || '', status:normalized(site, node?.id)};
}

function send(method, params={}, sid=session) {
  return new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => {calls.delete(id); reject(new Error('CDP timeout ' + method));}, 18000);
    calls.set(id, {resolve, reject, timer});
    ws.send(json({id, method, params, ...(sid ? {sessionId:sid} : {})}));
  });
}
async function intercept(params) {
  const {requestId, request} = params;
  if (!['GET', 'HEAD'].includes(request.method)) {
    report.blocked_writes.push({method:request.method, url:request.url});
    await send('Fetch.fulfillRequest', {requestId, responseCode:405,
      responseHeaders:[{name:'Content-Type', value:'application/json'}],
      body:Buffer.from(json({error:'Read-only browser test blocked a business write'})).toString('base64')});
    return;
  }
  if (/^https?:/.test(request.url) && new URL(request.url).origin !== BASE) {
    report.external_requests.push({method:request.method, url:request.url, blocked:true});
    await send('Fetch.failRequest', {requestId, errorReason:'BlockedByClient'});
    return;
  }
  if (!PRODUCTION && request.method === 'GET' && new URL(request.url).pathname === '/api/bootstrap') {
    await send('Fetch.fulfillRequest', {requestId, responseCode:200,
      responseHeaders:[{name:'Content-Type', value:'application/json; charset=utf-8'}, {name:'Cache-Control', value:'no-store'}],
      body:Buffer.from(json(payload)).toString('base64')});
  } else await send('Fetch.continueRequest', {requestId});
}
async function connect() {
  const response = await fetch(CDP + '/json/version', {redirect:'error', signal:AbortSignal.timeout(10000)});
  if (!response.ok) throw new Error('CDP discovery HTTP ' + response.status);
  const version = await response.json();
  const endpoint = new URL(version.webSocketDebuggerUrl);
  if (!['127.0.0.1', 'localhost'].includes(endpoint.hostname) || endpoint.port !== '9225') throw new Error('Non-local CDP endpoint');
  report.browser = version.Browser;
  ws = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {ws.addEventListener('open', resolve, {once:true}); ws.addEventListener('error', reject, {once:true});});
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const call = calls.get(message.id);
      if (call) {clearTimeout(call.timer); calls.delete(message.id); message.error ? call.reject(new Error(json(message.error))) : call.resolve(message.result || {});}
    } else if (message.sessionId === session) {
      const p = message.params;
      if (message.method === 'Runtime.exceptionThrown') report.uncaught_exceptions.push(p.exceptionDetails);
      if (message.method === 'Network.requestWillBeSent') report.requests.push({source:'browser', method:p.request.method, url:p.request.url});
      if (message.method === 'Network.webSocketCreated' && !p.url.startsWith(BASE.replace('http:', 'ws:') + '/')) report.external_requests.push({method:'WEBSOCKET', url:p.url});
      if (message.method === 'Fetch.requestPaused') {
        const task = intercept(p).catch(error => {report.interception_errors.push(String(error));});
        intercepting.add(task);
        void task.finally(() => intercepting.delete(task));
      }
    }
  });
  target = (await send('Target.createTarget', {url:'about:blank'}, null)).targetId;
  session = (await send('Target.attachToTarget', {targetId:target, flatten:true}, null)).sessionId;
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', {cacheDisabled:true});
  await send('Network.setBypassServiceWorker', {bypass:true});
  // Enabled for PRODUCTION too: this is a prevention guard, not merely a post-hoc log.
  await send('Fetch.enable', {patterns:[{urlPattern:'*', requestStage:'Request'}]});
}
async function ev(expression) {
  const result = await send('Runtime.evaluate', {expression, returnByValue:true, awaitPromise:true});
  if (result.exceptionDetails) throw new Error(json(result.exceptionDetails));
  return result.result?.value;
}
async function waitFor(predicate, label, timeout=12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  throw new Error('Timeout: ' + label);
}
const click = selector => ev(`(()=>{const e=document.querySelector(${json(selector)});if(!e)throw Error('Missing '+${json(selector)});e.click();})()`);
const select = (selector, value) => ev(`(()=>{const e=document.querySelector(${json(selector)});if(!e)throw Error('Missing '+${json(selector)});e.focus({preventScroll:true});e.value=${json(value)};if(e.value!==${json(value)})throw Error('Missing select option');e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
async function keyword(value) {
  // Install the observer BEFORE input in the same CDP call: even immediate renders
  // cannot race this wait. Never rely on a count which may happen to stay unchanged.
  await ev(`(()=>{const old=document.querySelector('#keyword-filter');return new Promise((resolve,reject)=>{if(!old)return reject(Error('Missing keyword'));const timer=setTimeout(()=>{observer.disconnect();reject(Error('Keyword did not render'));},3000);const observer=new MutationObserver(()=>{if(document.querySelector('#keyword-filter')!==old){clearTimeout(timer);observer.disconnect();resolve(true);}});observer.observe(document.querySelector('#main-content'),{childList:true,subtree:true});old.focus({preventScroll:true});old.value=${json(value)};old.dispatchEvent(new Event('input',{bubbles:true}));});})()`);
}
async function key(keyName, code, virtualKey) {
  // Concurrent verification tabs must not steal OS/browser keyboard focus.
  await send('Page.bringToFront');
  // CDP does not infer Enter's text from its key name. Supply the native CR just
  // like a real keyboard/Puppeteer, otherwise Chrome may not activate a button.
  await send('Input.dispatchKeyEvent', {type:'keyDown', key:keyName, code, windowsVirtualKeyCode:virtualKey,
    ...(keyName === 'Enter' ? {text:'\r', unmodifiedText:'\r'} : {})});
  await send('Input.dispatchKeyEvent', {type:'keyUp', key:keyName, code, windowsVirtualKeyCode:virtualKey});
}
async function projects(ids) {
  await click('#project-filter');
  await waitFor(() => ev("!!document.querySelector('#project-picker')?.getClientRects().length"), 'project picker');
  await click('[data-project-action=clear]');
  for (const id of ids) await click(`input[data-project-option=${json(id)}]`);
  await key('Escape', 'Escape', 27);
  check(await ev("document.activeElement.id==='project-filter'&&!document.querySelector('#project-picker').getClientRects().length"), 'project picker Escape restores trigger focus');
}
async function navigate(view) {
  await click(`button[data-view=${view}]`);
  await waitFor(() => ev("!!document.querySelector('select#node-filter')&&!!document.querySelector('select#status-filter')"), view + ' node/status filters');
}

// This function is serialized into the page. It reads only the rendered DOM.
function domSnapshot() {
  const main = document.querySelector('#main-content');
  const pill = main.querySelector('.panel-titlebar .count-pill');
  const page = main.querySelector('.pagination .number')?.textContent.match(/(\d+)\s*\/\s*(\d+)/);
  const number = text => /^\s*[\d,，]+\s*$/.test(text || '') ? Number(text.replace(/[,，\s]/g, '')) : null;
  return {
    node:main.querySelector('#node-filter')?.value, status:main.querySelector('#status-filter')?.value,
    keyword:main.querySelector('#keyword-filter')?.value,
    total:number(pill?.textContent), page:page ? Number(page[1]) : null, pages:page ? Number(page[2]) : null,
    headers:[...main.querySelectorAll('.ledger-table thead th')].map(e => e.textContent.trim()),
    summary:[...main.querySelectorAll('.ledger-node-summary button[data-action=ledger-status]')].map(e => ({
      status:e.dataset.status, count:number(e.querySelector('[data-count-value]')?.textContent),
      valueElements:e.querySelectorAll('[data-count-value]').length, disabled:e.disabled,
      text:e.textContent.trim(), pressed:e.getAttribute('aria-pressed')
    })),
    summaryText:main.querySelector('.ledger-node-summary')?.textContent || '',
    text:main.textContent,
    rows:[...main.querySelectorAll('tbody tr[data-site-row]')].map(row => ({
      id:row.dataset.siteRow, cells:[...row.cells].map(e => e.textContent.trim()),
      type:row.querySelector('[data-testid=site-engineering-type]')?.textContent.trim(),
      company:row.querySelector('[data-testid=site-construction-company]')?.textContent.trim(),
      badges:[...row.querySelectorAll('[data-testid=ledger-node-status]')].map(e => ({node:e.dataset.node, status:e.dataset.status, text:e.textContent.trim(), cell:[...row.cells].indexOf(e.closest('td'))})),
      dates:[...row.querySelectorAll('[data-testid=ledger-node-date]')].map(e => ({text:e.textContent.trim(), cell:[...row.cells].indexOf(e.closest('td'))})),
      stages:[...row.querySelectorAll('[data-testid=workflow-stage]')].map(e => ({group:e.dataset.workflowGroup, node:e.dataset.node, status:e.dataset.status})),
      problem:row.querySelector('[data-testid=site-problem-flag]')?.dataset.problemStatus,
      notes:row.querySelector('[data-testid=site-ledger-notes]')?.textContent.trim()
    }))
  };
}
const snap = () => ev(`(${domSnapshot.toString()})()`);

function verifySnapshot(actual, scope, node, status, label, page=1) {
  const expected = expectedSites(scope, node, status);
  const expectedPage = expected.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  check(actual.node === node && actual.status === status, label + ': selected controls');
  check(actual.total === expected.length && actual.page === page && actual.pages === Math.max(1, Math.ceil(expected.length / PAGE_SIZE)), label + ': oracle total and 40-record pagination', {actual:{total:actual.total, page:actual.page, pages:actual.pages}, expected:expected.length});
  check(equal(actual.rows.map(r => r.id), expectedPage.map(s => s.id)), label + ': exact ordered page IDs', {actual:actual.rows.map(r => r.id), expected:expectedPage.map(s => s.id)});
  if (node === 'all') {
    check(actual.summary.length === 0 && /选.*(?:环节|节点)/.test(actual.summaryText || actual.text), label + ': all-node mode prompts selection, without four node counts');
    if (actual.rows.length) check(actual.headers.length === 14 && actual.headers[0] === '派单日期' && actual.headers[1] === '立项日期' && actual.headers[2] === '工程类型' && actual.headers[6] === '施工单位' && actual.headers[7] === '施工队长' && actual.headers[8] === '工程主线' && actual.headers[9] === '资源归档', label + ': original all-node headers');
  } else {
    const expectedCounts = expectedSummary(scope, node);
    check(equal(actual.summary.map(c => c.status).sort(), [...SUMMARY].sort()) && actual.summary.every(c => c.valueElements === 1 && c.count !== null && !c.disabled), label + ': four enabled, numeric count buttons');
    check(actual.summary.every(c => c.count === expectedCounts[c.status]) && expectedCounts.all === expectedCounts.done + expectedCounts.pending + expectedCounts.unknown, label + ': counts use baseScope, partition all=done+pending+unknown', {actual:actual.summary, expected:expectedCounts});
    if (actual.rows.length) {
      const n = activeNodes.find(n => n.id === node);
      check(actual.headers.length === 14 && actual.headers[0] === '派单日期' && actual.headers[1] === '立项日期' && actual.headers[2] === '工程类型' && actual.headers[6] === '施工单位' && actual.headers[7] === '施工队长' && [n.label, n.short].filter(Boolean).includes(actual.headers[8]) && actual.headers[9] === '办理日期', label + ': selected-node headers keep type third and source company seventh', actual.headers);
    }
  }
  const mistakes = [];
  for (let i = 0; i < actual.rows.length; i++) {
    const row = actual.rows[i], site = expectedPage[i];
    if (row.cells.length !== 14 || row.cells[0] !== (site.dispatch_date || '—') || row.cells[1] !== (site.initiation_date || '—') || row.type !== (typeof site.type === 'string' && site.type.trim() || '未填写') || row.cells[2] !== row.type || row.company !== (sourceCompanies(site).join('、') || '未填写') || row.cells[6] !== row.company || row.cells[10] !== (site.actual_completed_at || '—') || row.problem !== (['normal', 'problem', 'unknown'].includes(site.problem_status) ? site.problem_status : 'unknown') || row.notes !== (String(site.notes ?? '').trim() || '—')) mistakes.push(site.id + ': retained actual completion/problem/notes');
    if (node === 'all') {
      if (row.badges.length || row.dates.length || !equal(row.stages, ['main', 'resources'].map(group => stage(site, group)))) mistakes.push(site.id + ': original independent workflow badges');
    } else {
      if (row.stages.length || row.badges.length !== 1 || row.badges[0].node !== node || row.badges[0].status !== normalized(site, node) || !row.badges[0].text.includes(LABELS[normalized(site, node)]) || row.badges[0].cell !== 8 || row.dates.length !== 1 || row.dates[0].cell !== 9 || row.dates[0].text !== (site.nodes?.[node]?.date || '—')) mistakes.push(site.id + ': selected-node recorded status/date');
    }
  }
  check(!mistakes.length, label + ': every row preserves recorded facts and column placement', mistakes);
  report.scenarios.push({label, scope, node, status, total:expected.length, page, page_ids:actual.rows.map(r => r.id)});
  return actual;
}
async function verify(scope, node, status, label) {
  return verifySnapshot(await snap(), scope, node, status, label);
}

async function exhaustive(scope, label) {
  // 54 synchronous change events and DOM snapshots in ONE CDP call. No repeat
  // traversal of multi-page results: verify header + exact first-page IDs here;
  // all pages are covered once, and the narrowed matrix verifies full ID sets.
  const results = await ev(`(()=>{
    const read=${domSnapshot.toString()},results=[];
    const change=(id,value)=>{const e=document.getElementById(id);e.value=value;if(e.value!==value)throw Error('Missing '+id+' '+value);e.dispatchEvent(new Event('change',{bubbles:true}));};
    for(const node of ${json(activeNodes.map(n => n.id))}){
      change('node-filter',node);
      for(const status of ${json(STATUSES)}){change('status-filter',status);results.push(read());}
    }
    return results;
  })()`);
  check(results.length === activeNodes.length * STATUSES.length, label + ': complete ten-node × six-status matrix');
  for (const actual of results) {
    verifySnapshot(actual, scope, actual.node, actual.status, `${label}/${actual.node}/${actual.status}`);
    report.combinations.push({scope:label, node:actual.node, status:actual.status, total:actual.total,
      exact_full_id_set:actual.total <= PAGE_SIZE, ids:actual.rows.map(r => r.id), counts:Object.fromEntries(actual.summary.map(c => [c.status, c.count]))});
  }
  // Relational checks catch accidentally treating unknown as unfinished, even if
  // individual expected-ID checks above are later extended or refactored.
  for (const node of activeNodes) {
    const forNode = Object.fromEntries(results.filter(r => r.node === node.id).map(r => [r.status, r]));
    check(forNode.pending.total === forNode.not_started.total + forNode.in_progress.total && forNode.all.total === forNode.done.total + forNode.pending.total + forNode.unknown.total, `${label}/${node.id}: pending excludes unknown; full partition`);
    check(results.filter(r => r.node === node.id).every(r => equal(r.summary.map(c => [c.status, c.count]), forNode.all.summary.map(c => [c.status, c.count]))), `${label}/${node.id}: count strip is stable across all six statuses`);
  }
}
async function options(label) {
  const actual = await ev("({node:[...document.querySelectorAll('#node-filter option')].map(e=>e.value),status:[...document.querySelectorAll('#status-filter option')].map(e=>e.value),nodeLabel:document.querySelector('#node-filter')?.getAttribute('aria-label')||document.querySelector('label[for=node-filter]')?.textContent})");
  check(equal(actual.node, ['all', ...activeNodes.map(n => n.id)]) && actual.node.includes('installation'), label + ': all + exactly ten active node options in order, including installation');
  check(equal(actual.status.slice().sort(), [...STATUSES].sort()), label + ': exactly six status options');
  check(!!actual.nodeLabel, label + ': node select has an accessible label');
}
async function defaultState(view, label) {
  const actual = await snap();
  check(actual.node === 'all' && actual.status === 'all' && actual.keyword === '' && actual.page === 1, label + ': node/status/keyword/page reset');
  if (await ev("!!document.querySelector('#project-filter')")) {
    await click('#project-filter');
    check(await ev(`document.querySelectorAll('input[data-project-option]:checked').length===${payload.projects.length + 1}`), label + ': all projects and unassigned reset');
    await key('Escape', 'Escape', 27);
  }
  verifySnapshot(actual, {view}, 'all', 'all', label);
}
async function screenshot(name, production=false) {
  const folder = production ? PROD : OUTPUT;
  await fs.mkdir(folder, {recursive:true});
  const result = await send('Page.captureScreenshot', {format:'png', captureBeyondViewport:false});
  const filename = path.join(folder, name);
  await fs.writeFile(filename, Buffer.from(result.data, 'base64'));
  (report.screenshots ||= []).push(filename);
}

async function main() {
  if (!['http://127.0.0.1:8766', 'http://127.0.0.1:8767'].includes(BASE)) throw new Error('TEST_URL must be exactly http://127.0.0.1:8767 (fixture) or :8766 (production)');
  boot = await readBootstrap();
  activeNodes = boot.nodes;
  check(activeNodes.length === 10 && new Set(activeNodes.map(n => n.id)).size === 10, 'bootstrap exposes ten distinct active nodes');
  payload = PRODUCTION ? boot : makeFixture(boot);
  report.db_path = boot.meta.db_path;
  report.bootstrap_before = digest(boot);
  report.record_count = payload.sites.length;
  check(payload.sites.length > PAGE_SIZE, 'record set exceeds forty for a real pagination test');
  await connect();
  await send('Emulation.setDeviceMetricsOverride', {width:1280, height:900, deviceScaleFactor:1, mobile:false});
  await send('Page.navigate', {url:BASE+'?ledger=client'});
  await waitFor(() => ev("document.querySelectorAll('#navigation .nav-item').length===13"), 'bootstrap shell');
  await ev("document.querySelector('.nav-item[data-view=overview]')?.click()");
  await waitFor(() => ev("!!document.querySelector('button#project-filter')&&!!document.querySelector('table.matrix')"), 'bootstrap overview');
  await navigate('ledger');
  await select('#ledger-page-size', '40');
  await waitFor(() => ev("document.querySelectorAll('.site-ledger-table tbody tr[data-site-row]').length===Math.min(40, " + payload.sites.length + ")"), 'forty-row page size');
  await options('ledger');
  await defaultState('ledger', 'initial ledger');
  check(await ev("document.querySelector('.source-notice')?.textContent.includes('来源任务档案')&&document.querySelector('.source-notice')?.textContent.includes('不是已核验的物理站点数')"), 'record-count notice explicitly distinguishes source archives from deduplicated physical sites');

  // Exactly one complete page traversal, at default all/all, including page sizes.
  const allIds = [];
  for (let page = 1; page <= Math.ceil(payload.sites.length / PAGE_SIZE); page++) {
    const actual = await snap();
    verifySnapshot(actual, {}, 'all', 'all', 'full pagination/page ' + page, page);
    allIds.push(...actual.rows.map(r => r.id));
    if (page < actual.pages) await click(`button[data-page="${page + 1}"]`);
  }
  check(equal(allIds, payload.sites.map(s => s.id)) && new Set(allIds).size === payload.sites.length, 'single full pagination pass returns every archive ID once, not deduplicated names/codes');
  report.full_pagination = {records:allIds.length, pages:Math.ceil(allIds.length / PAGE_SIZE), ids:allIds};
  await select('#node-filter', activeNodes[0].id);
  check((await snap()).page === 1, 'node change from a later page resets page one');
  await select('#status-filter', 'in_progress');
  check(await ev("document.activeElement.id==='status-filter'"), 'status select retains keyboard focus after rerender');
  await select('#node-filter', activeNodes[1].id);
  check((await snap()).status === 'in_progress', 'node change retains the chosen status');
  check(await ev("document.activeElement.id==='node-filter'"), 'node select retains keyboard focus after rerender');
  await click('[data-action=reset-filters]');
  await defaultState('ledger', 'reset after page/status changes');

  await exhaustive({}, 'ledger/all projects');
  await select('#node-filter', 'all');
  for (const status of STATUSES) {
    await select('#status-filter', status);
    await verify({}, 'all', status, 'legacy whole workflow/' + status);
  }

  // All four count buttons are genuine actions, with counts from baseScope.
  const firstNode = activeNodes[0].id;
  await select('#node-filter', firstNode);
  for (const status of SUMMARY) {
    await click(`.ledger-node-summary button[data-action=ledger-status][data-status=${status}]`);
    await verify({}, firstNode, status, 'click summary/' + status);
  }
  await ev("document.querySelector('.ledger-node-summary button[data-status=done]').focus({preventScroll:true})");
  await key('Enter', 'Enter', 13);
  check((await snap()).status === 'done', 'summary button can switch status using keyboard Enter');
  await ev("document.querySelector('#node-filter').focus({preventScroll:true})");
  await key('Tab', 'Tab', 9);
  check(await ev("document.activeElement!==document.body&&document.activeElement.id!=='node-filter'&&!!document.activeElement.getClientRects().length"), 'Tab advances from node select to a visible focusable control');

  // Fixture A+keyword gives 24 records and ALL raw status variants. Real production
  // chooses one real project and a real keyword whose nonempty result fits one page.
  const ranked = payload.projects.map(p => ({project:p, sites:payload.sites.filter(s => s.project_id === p.id)})).filter(x => x.sites.length).sort((a, b) => b.sites.length - a.sites.length);
  check(ranked.length >= 2, 'two populated projects available for single/multi project scenarios');
  const chosen = ranked[0];
  const narrowKeyword = PRODUCTION ? chooseKeyword(chosen.sites, chosen.project.id) : 'LF-PROBE';
  const narrow = {projects:[chosen.project.id], keyword:narrowKeyword};
  await click('[data-action=reset-filters]');
  await projects(narrow.projects);
  await keyword(narrowKeyword);
  const narrowSites = baseScope(narrow);
  check(narrowSites.length > 0 && narrowSites.length <= PAGE_SIZE, 'narrowed real project + keyword permits exact full-ID-set matrix');
  report.narrow_scope = {...narrow, records:narrowSites.length};
  await exhaustive(narrow, 'ledger/single project + keyword (full IDs)');
  if (!PRODUCTION) {
    check(narrowSites.some(s => s.nodes.safety.status === 'unknown' && s.nodes.settlement.status === 'done'), 'fixture contains completed downstream with unknown upstream');
    check(narrowSites.some(s => s.nodes.start.status === 'not_started' && s.nodes.settlement.status === 'done'), 'fixture contains completed downstream with explicit unfinished upstream');
    check(activeNodes.every(n => narrowSites.some(s => !VALID.includes(s.nodes[n.id].status))), 'fixture exercises empty/null/illegal/omitted node statuses for every active node');
    check(narrowSites.some((s, i) => narrowSites.some((other, j) => i !== j && s.code === other.code && s.name === other.name)), 'fixture includes distinct archive IDs for the same physical name/code');
    await select('#node-filter', 'safety');
    await select('#status-filter', 'unknown');
    const upstreamUnknown = await verify(narrow, 'safety', 'unknown', 'downstream done never upgrades upstream unknown');
    check(upstreamUnknown.rows.some(r => r.id === 'LF-0-00'), 'explicit downstream-done fixture remains in safety unknown');
    await select('#node-filter', 'start');
    await select('#status-filter', 'pending');
    const upstreamPending = await verify(narrow, 'start', 'pending', 'downstream done never upgrades upstream not_started');
    check(upstreamPending.rows.some(r => r.id === 'LF-0-00'), 'explicit downstream-done fixture remains in start pending');
    await screenshot('fixture-项目环节状态筛选.png');
  }

  const multi = {projects:[ranked[0].project.id, ranked[1].project.id]};
  await click('[data-action=reset-filters]');
  await projects(multi.projects);
  await select('#node-filter', firstNode);
  await select('#status-filter', 'pending');
  await verify(multi, firstNode, 'pending', 'two-project union');
  const withUnassigned = {projects:[...multi.projects, 'unassigned']};
  await projects(withUnassigned.projects);
  await verify(withUnassigned, firstNode, 'pending', 'multi-project union plus unassigned');
  await projects(['unassigned']);
  await verify({projects:['unassigned']}, firstNode, 'pending', 'unassigned-only project selection');
  await projects([]);
  await verify({projects:[]}, firstNode, 'pending', 'empty project selection means zero, not all');
  await click('[data-action=reset-filters]');
  await projects([chosen.project.id]);
  await keyword(narrowKeyword.toLocaleLowerCase());
  await select('#node-filter', firstNode);
  await select('#status-filter', 'unknown');
  await verify({...narrow, keyword:narrowKeyword.toLocaleLowerCase()}, firstNode, 'unknown', 'keyword case-insensitive within selected project');
  if (!PRODUCTION) {
    await keyword('LF-NOTE');
    await verify({projects:[chosen.project.id], keyword:'LF-NOTE'}, firstNode, 'unknown', 'keyword also searches archive notes');
  }
  await keyword('__LF_NO_SUCH_RECORD_9a8c721__');
  await verify({projects:[chosen.project.id], keyword:'__LF_NO_SUCH_RECORD_9a8c721__'}, firstNode, 'unknown', 'zero keyword matches: zero rows and zero base counts');
  check(await ev("!!document.querySelector('#main-content .empty-state')"), 'zero-match search displays an honest empty state');
  await click('[data-action=reset-filters]');
  await defaultState('ledger', 'reset project/keyword/node/status together');

  await projects([chosen.project.id]);
  await keyword(narrowKeyword);
  await select('#node-filter', firstNode);
  await select('#status-filter', 'done');
  await navigate('unassigned');
  await options('unassigned');
  await defaultState('unassigned', 'switch to unassigned clears previous ledger filters');
  await exhaustive({view:'unassigned'}, 'unassigned/all source archives');
  // If the unassigned view exposes the project picker, verify its intersection too;
  // older UI intentionally omits that picker, but the implicit no-project scope is mandatory.
  if (await ev("!!document.querySelector('#project-filter')")) {
    await projects([chosen.project.id]);
    await verify({view:'unassigned', projects:[chosen.project.id]}, activeNodes.at(-1).id, 'not_started', 'unassigned view intersects, never escapes, a real project scope');
    await click('[data-action=reset-filters]');
  }
  const unassigned = baseScope({view:'unassigned'});
  if (unassigned.length) {
    const term = PRODUCTION ? chooseKeyword(unassigned, null) : 'LF-PROBE';
    await keyword(term);
    await select('#node-filter', firstNode);
    await select('#status-filter', 'pending');
    await verify({view:'unassigned', keyword:term}, firstNode, 'pending', 'unassigned keyword + selected node/status intersection');
  }
  await click('[data-action=reset-filters]');
  await defaultState('unassigned', 'unassigned reset returns full no-project scope');
  await select('#node-filter', firstNode);
  await select('#status-filter', 'unknown');
  await navigate('ledger');
  await defaultState('ledger', 'switch back to ledger clears unassigned node/status');
  await projects([chosen.project.id]);
  await keyword(narrowKeyword);
  await select('#node-filter', firstNode);
  await select('#status-filter', 'pending');
  await click('button[data-view=overview]');
  await navigate('ledger');
  await defaultState('ledger', 'overview round-trip clears every ledger filter');

  // Capture a useful real project/node result, then check page-level overflow (the
  // ten-column table may scroll internally) at desktop and narrow viewports.
  await projects([chosen.project.id]);
  await keyword(narrowKeyword);
  const displayNode = activeNodes.find(n => expectedSummary(narrow, n.id).pending > 0) || activeNodes[0];
  await select('#node-filter', displayNode.id);
  await select('#status-filter', 'all');
  await verify(narrow, displayNode.id, 'all', 'final project/node screenshot scope');
  for (const width of [1280, 684, 375]) {
    await send('Emulation.setDeviceMetricsOverride', {width, height:900, deviceScaleFactor:1, mobile:false});
    await ev('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    check(await ev('document.documentElement.scrollWidth<=innerWidth+1&&document.body.scrollWidth<=innerWidth+1'), `selected-node ledger has no page-level overflow at ${width}px`);
    if (!PRODUCTION) await screenshot(`fixture-台账筛选-${width}.png`);
    if (PRODUCTION && width === 1280) await screenshot('项目环节状态筛选.png', true);
  }
  await navigate('unassigned');
  await select('#node-filter', displayNode.id);
  for (const width of [1280, 375]) {
    await send('Emulation.setDeviceMetricsOverride', {width, height:900, deviceScaleFactor:1, mobile:false});
    await ev('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    check(await ev('document.documentElement.scrollWidth<=innerWidth+1&&document.body.scrollWidth<=innerWidth+1'), `unassigned node filters have no page-level overflow at ${width}px`);
  }
  const after = await readBootstrap();
  report.bootstrap_after = digest(after);
  check(report.bootstrap_before === report.bootstrap_after, 'real bootstrap business data unchanged before/after (fixture was response-only)');
  await Promise.all([...intercepting]);
  const writes = report.requests.filter(r => !['GET', 'HEAD'].includes(r.method));
  const external = report.requests.filter(r => /^https?:/.test(r.url) && new URL(r.url).origin !== BASE);
  check(!writes.length && !report.blocked_writes.length, 'no business write attempted; prevention guard stayed active');
  check(!external.length && !report.external_requests.length, 'no external API, assets or WebSocket connections');
  check(!report.interception_errors.length, 'all Fetch protection operations succeeded');
  check(!report.uncaught_exceptions.length, 'no uncaught browser exceptions');
  report.business_writes = writes;
  report.status = 'passed';
}

function chooseKeyword(sites, projectId) {
  // Prefer a moderately rich <=40 subset over one unique code. Count using the
  // exact keyword oracle so repeats/ID collisions cannot make the test ambiguous.
  const scope = projectId ? {projects:[projectId]} : {view:'unassigned'};
  const candidates = new Set();
  for (const site of sites) for (const text of [site.code, site.name, site.id]) {
    if (!text) continue;
    candidates.add(String(text));
    if (text !== site.id) for (const length of [2, 3, 4, 5, 6, 8]) if (String(text).length >= length) candidates.add(String(text).slice(0, length));
  }
  const ranked = [...candidates].map(keyword => ({keyword, count:baseScope({...scope, keyword}).length})).filter(x => x.count > 0 && x.count <= PAGE_SIZE).sort((a, b) => b.count - a.count || a.keyword.length - b.keyword.length);
  if (!ranked.length) throw new Error('Cannot derive a nonempty <=40-record real keyword scope');
  return ranked[0].keyword;
}

let failure;
try {
  await main();
} catch (error) {
  failure = error;
  report.status = 'failed';
  report.error = error.stack || String(error);
  if (session) await screenshot(PRODUCTION ? 'production-failure.png' : 'fixture-failure.png').catch(() => {});
} finally {
  // Close ONLY the target this script created, never Chrome or somebody else's tab.
  if (target) await send('Target.closeTarget', {targetId:target}, null).catch(error => {report.cleanup_error = String(error);});
  await Promise.all([...intercepting]);
  if (ws) ws.close();
  for (const call of calls.values()) clearTimeout(call.timer);
  report.finished_at = new Date().toISOString();
  report.duration_ms = Date.parse(report.finished_at) - Date.parse(report.started_at);
  await fs.mkdir(OUTPUT, {recursive:true});
  const filename = path.join(OUTPUT, PRODUCTION ? 'production.json' : 'fixture.json');
  await fs.writeFile(filename, json(report, null, 2));
  console.log(`${report.status.toUpperCase()}: ${report.checks.length} checks, ${report.combinations.length} node/status combinations; report ${filename}`);
}
if (failure) throw failure;
