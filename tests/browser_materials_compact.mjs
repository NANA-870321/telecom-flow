// Read-only verification for the v3 material ledger: 8 business columns and actions,
// separate document/received dates, visible site allocations, compact rows.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.TEST_URL || 'http://127.0.0.1:8767';
const EXPECTED_DB = path.join(ROOT, 'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUTPUT = path.join(ROOT, 'test-artifacts/materials-compact');
const CDP = 'http://127.0.0.1:9225';
const EXPECTED_BROWSER = process.env.EXPECTED_BROWSER;
const report = {status:'running',started_at:new Date().toISOString(),url:BASE,expected_db:EXPECTED_DB,checks:[],blocked_writes:[],external_requests:[],errors:[],screenshots:[],frontend:{}};
let ws,session,target,next=0,boot,material;
const calls=new Map();
const check=(ok,label,detail)=>{if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);};
const get=async route=>{const r=await fetch(BASE+route,{cache:'no-store',signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error('GET '+route+' '+r.status);return r.json();};
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const send=(method,params={},sid=session)=>new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},18000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});
const ev=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;};
const wait=async(fn,label)=>{const end=Date.now()+20000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error('Timeout '+label);};
const shot=async name=>{const file=path.join(OUTPUT,name);const r=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(file,Buffer.from(r.data,'base64'));report.screenshots.push(file);};

await fs.mkdir(OUTPUT,{recursive:true});
boot=await get('/api/bootstrap');material=await get('/api/materials/bootstrap');
if(boot.meta.schema_version!==5)throw Error('schema guard failed');
if(path.win32.normalize(boot.meta.db_path).toLowerCase()!==path.win32.normalize(EXPECTED_DB).toLowerCase())throw Error('database guard failed');
report.bootstrap_sha256_before=digest(boot)+'|'+digest(material);
for(const file of ['static/app.js','static/styles.css','static/materials.js']){const abs=path.join(ROOT,file);report.frontend[file]={modified_at:(await fs.stat(abs)).mtime.toISOString(),sha256:createHash('sha256').update(await fs.readFile(abs)).digest('hex')};}
const version=await fetch(CDP+'/json/version').then(r=>r.json());
if(!EXPECTED_BROWSER||!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed '+version.webSocketDebuggerUrl);
report.browser_uuid=EXPECTED_BROWSER;
ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=m.params;const url=p.request.url;if(/^https?:/.test(url)&&new URL(url).origin!==BASE)report.external_requests.push({method:p.request.method,url});if(!['GET','HEAD'].includes(p.request.method)){report.blocked_writes.push({method:p.request.method,url});send('Fetch.failRequest',{requestId:p.requestId,errorReason:'BlockedByClient'}).catch(()=>{});}else send('Fetch.continueRequest',{requestId:p.requestId}).catch(()=>{});}}});
target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;
session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
await send('Page.navigate',{url:BASE});
await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell ready');
await ev("document.querySelector('button[data-view=materials]').click()");
await wait(()=>ev(`document.querySelectorAll('tbody[data-material-document]').length === ${material.documents.length}`),'material ledger rendered');
check(await ev("document.querySelectorAll('tbody[data-material-document]').length")===material.documents.length,'every document renders one tbody');
const headers=await ev("[...document.querySelectorAll('.material-table thead th')].map(h=>h.textContent.trim())");
const expectedHeaders=['单号 / 渠道','物料与规格','数量','分配站点','单据日期','领回','工程类型','状态','操作'];
check(headers.length===expectedHeaders.length&&headers.every((label,i)=>label===expectedHeaders[i]),'ledger exposes eight business columns and actions in order',headers);
check(await ev("document.querySelectorAll('.material-table colgroup col').length")===expectedHeaders.length,'colgroup matches all nine headers');
check(await ev("document.querySelector('.material-table').getBoundingClientRect().width >= document.querySelector('.material-ledger-wrap').clientWidth - 1"),'table fills the wrapper at 1600px');
check(await ev("document.documentElement.scrollWidth <= innerWidth + 1"),'no page overflow at 1600px');
const row=await ev("(()=>{const r=document.querySelector('.material-ledger-row');return {h:r.getBoundingClientRect().height};})()");
check(row.h>=36&&row.h<=100,'material row height stays readable',row.h);
check(await ev("document.querySelectorAll('.material-ledger-sites li').length>0"),'site allocation details are visible in the ledger');
// The compact received header reads 领回. The sort buttons retain both full labels.
const dates=await ev(`[...document.querySelectorAll('.material-table thead th:is([data-sort-key=date],[data-sort-key=received]) .th-sort')]
  .map(button=>button.getAttribute('aria-label').replace(/^按|排序$/g,''))`);
check(dates[0]==='单据日期'&&dates[1]==='领回实物日期','document and received dates remain separate',dates);
await ev("document.querySelector('[data-material-document] [data-material-action=open]').click()");
await wait(()=>ev("document.querySelector('#material-drawer').open"),'drawer opens');
const drawer=await ev(`(()=>{
  const d=document.querySelector('#material-drawer');
  const fields=d.querySelectorAll('label[for=material-date],label[for=material-received_date]');
  return {dates:[...fields].filter(label=>label.control).map(label=>label.querySelector('.help-tip')?.title||label.textContent.trim())};
})()`);
for(const [width,height] of [[1600,1000],[1366,650],[1349,650]]){
  await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  const actual=await ev("document.querySelector('#material-drawer').getBoundingClientRect().width");
  const expected=Math.min(980,width-120);
  check(actual===expected,'drawer width matches the v3 layout at '+width+'px',{actual,expected});
}
check(drawer.dates.some(t=>t.includes('单据日期'))&&drawer.dates.some(t=>t.includes('领回实物日期')),'drawer keeps separate dates',drawer.dates);
await ev("document.querySelector('#material-drawer [data-material-action=close]').click()");
await send('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
check(await ev("document.documentElement.scrollWidth <= innerWidth + 1"),'no page overflow at 1280px');
check(await ev("document.querySelector('.material-ledger-wrap').scrollWidth > document.querySelector('.material-ledger-wrap').clientWidth"),'narrow screen scrolls inside the ledger');
await shot('ledger-restored.png');
check(report.blocked_writes.length===0,'no browser write attempted',report.blocked_writes);
check(report.external_requests.length===0,'zero external requests',report.external_requests);
check(report.errors.length===0,'no frontend exception',report.errors);
report.status='passed';report.finished_at=new Date().toISOString();
await fs.writeFile(path.join(OUTPUT,'fixture.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify({status:report.status,checks:report.checks.length,screenshots:report.screenshots,blocked_writes:report.blocked_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
ws.close();
