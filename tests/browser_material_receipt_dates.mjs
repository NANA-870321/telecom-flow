// Fixture-only check: two material dates, receipt auto-completion, 7-day installation rule.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/material-receipt-dates');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot,site,original,docA,docB;
const calls=new Map(),inFlight=new Set();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
async function api(route,method='GET',body){
  const response=await fetch(BASE+route,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();let data=null;try{data=JSON.parse(text);}catch(_){}
  if(!response.ok)throw Object.assign(Error('API '+method+' '+route+' '+response.status+' '+text),{status:response.status});
  return data;
}
function validateBoot(b){if(key(b.meta?.db_path)!==key(EXPECTED_DB)||b.meta.schema_version!==5)throw Error('Exact fixture database/schema5 guard failed');}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},20000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function intercept(params){const {requestId,request}=params;const url=request.url;try{if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}if(!['GET','HEAD'].includes(request.method))report.browser_writes.push({method:request.method,url});await send('Fetch.continueRequest',{requestId});}catch(error){report.errors.push(String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
const stamp=Date.now();
const line=(docId)=> ({id:crypto.randomUUID(),material_name:'测试收料',spec:'S-'+stamp,unit:'根',quantity:'1',actual_quantity:null,allocations:[{id:crypto.randomUUID(),site_id:site.id,quantity:'1'}]});
async function createDoc(number,received){
  const body={id:crypto.randomUUID(),number,channel:'paper',mode:'physical',status:'requested',date:'2026-01-02',received_date:received,person:'测试',lines:[line()]};
  const data=await api('/api/materials/documents','POST',body);
  return data.document;
}
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  site=boot.sites.find(item=>item.nodes?.installation?.status!=='done');
  if(!site)throw Error('No fixture site with unfinished installation');
  original=JSON.parse(JSON.stringify(site.nodes.installation||{}));
  docA=await createDoc('TEST-RECEIPT-A-'+stamp,'');
  docB=await createDoc('TEST-RECEIPT-B-'+stamp,'2026-11-17');
  check(docA.received_date===''&&docB.received_date==='2026-11-17','material API persists blank and explicit receipt dates');
  check(docA.date==='2026-01-02'&&docB.date==='2026-01-02','both documents keep the separate 单据日期');
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
  await click('button[data-view=materials]');await wait(()=>ev("!!document.querySelector('.material-table')"),'materials');
  // Calendar picker selection must persist like typed input for the material receipt date.
  await ev(`window.MaterialsManager.open(${JSON.stringify(docB.id)})`);
  await wait(()=>ev("!!document.querySelector('#material-received_date')"),'material drawer');
  check(await ev("document.querySelector('#material-received_date').value==='2026-11-17'"),'material drawer shows saved receipt date');
  await ev(`(()=>{const native=document.querySelector('#material-received_date').parentElement.querySelector('.date-native');if(!native)throw new Error('date picker missing');native.value='2026-11-18';native.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await wait(async()=>((await api('/api/materials/documents/'+docB.id)).document.received_date==='2026-11-18'),'receipt date picker persists');
  await wait(()=>ev("document.querySelector('#material-save-state').dataset.state==='saved'"),'receipt date saved state');
  check(await ev("document.querySelector('#material-received_date').value==='2026-11-18'"),'calendar picker updates material receipt date');
  await click('[data-material-action=close]');await new Promise(r=>setTimeout(r,200));
  await click('[data-testid=materials-new]');await wait(()=>ev("!!document.querySelector('#material-date')"),'new material drawer');
  check(await ev(`document.querySelector('#material-date').value===${JSON.stringify(boot.meta.server_date.slice(0,10))}&&document.querySelector('#material-received_date').value===''`),'new requisition defaults 单据日期 to today and leaves receipt date blank');
  await click('[data-material-action=close]');await new Promise(r=>setTimeout(r,200));
  await ev(`(()=>{const e=document.querySelector('#material-search');e.value=${JSON.stringify(docA.number)};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait(()=>ev(`[...document.querySelectorAll('.material-ledger-document button')].some(e=>e.textContent===${JSON.stringify(docA.number)})`),'filtered document row');
  check(await ev("(()=>{const h=[...document.querySelectorAll('.material-table thead th')].map(e=>e.textContent.trim());return h.includes('单据日期')&&h.includes('领回实物日期');})()"),'material ledger keeps separate document and received date columns');
  check(await ev(`(()=>{const b=[...document.querySelectorAll('.material-ledger-document button')].find(e=>e.textContent===${JSON.stringify(docA.number)});const r=b?.closest('tr');return !!r&&r.textContent.includes('2026-01-02');})()`),'blank receipt row still shows its 单据日期');
  await click('button[data-view=reminders]');await wait(()=>ev("!!document.querySelector('[data-testid=reminder-rules]')"),'reminder rules');
  await ev(`(()=>{const e=document.querySelector('#due-filter');e.value='all';e.dispatchEvent(new Event('change',{bubbles:true}));})()`);await wait(()=>ev(`!!document.querySelector('.reminder-table')`),'all reminders');
  const rules=(await api('/api/reminder-rules')).rules;
  const receiveRule=rules.find(r=>r.kind==='material'&&r.target_node==='material-receive');
  const installRule=rules.find(r=>r.kind==='material'&&r.target_node==='installation');
  check(!!receiveRule&&!!installRule,'both material reminder targets exist');
  await wait(()=>ev(`!!document.querySelector('[data-testid=rule-block-${receiveRule.id}]')&&!!document.querySelector('[data-testid=rule-block-${installRule.id}]')`),'rule blocks');
  check(await ev(`!!document.querySelector('.reminder-table tr[data-doc-row="${docA.id}"]')`),'unreceived document appears in the 30-day receipt reminder');
  check(!(await ev(`!!document.querySelector('.reminder-table tr[data-doc-row="${docB.id}"]')`)),'received document is automatically removed from the 30-day reminder');
  check(await ev(`(()=>{const r=document.querySelector('.reminder-table tr[data-node-row="installation"][data-site-row="${site.id}"]');return !!r&&r.textContent.includes('领回实物');})()`),'received site appears in the top installation reminder');
  check(!(await ev(`document.querySelector('[data-testid=rule-block-${installRule.id}]').textContent.includes(${JSON.stringify(docB.number)})`)),'installation rule block does not duplicate the top reminder');
  await api('/api/materials/documents/'+docA.id,'PATCH',{version:docA.version,received_date:'2026-11-20'});
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=reminders]')"),'reload');
  await click('button[data-view=reminders]');await wait(()=>ev("!!document.querySelector('[data-testid=reminder-rules]')"),'reminders after receipt');await wait(()=>ev(`!!document.querySelector('[data-testid=rule-block-${receiveRule.id}]')&&!!document.querySelector('[data-testid=rule-block-${installRule.id}]')`),'rule blocks after receipt');
  await ev(`(()=>{const e=document.querySelector('#due-filter');e.value='all';e.dispatchEvent(new Event('change',{bubbles:true}));})()`);await wait(()=>ev(`!!document.querySelector('.reminder-table')`),'all reminders');
  check(!(await ev(`!!document.querySelector('.reminder-table tr[data-doc-row="${docA.id}"]')`)),'adding 领回实物日期 auto-completes the 30-day reminder');
  check(await ev(`!!document.querySelector('.reminder-table tr[data-node-row="installation"][data-site-row="${site.id}"]')`),'newly received document feeds the top installation reminder');
  check(!(await ev(`document.querySelector('[data-testid=rule-block-${installRule.id}]').textContent.includes(${JSON.stringify(docA.number)})`)),'installation rule block still has no duplicate rows');
  await api('/api/sites/'+site.id,'PATCH',{nodes:{installation:{status:'done',date:'2026-11-20',due_date:'',note:'测试完成'}}});
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=reminders]')"),'reload done');
  await click('button[data-view=reminders]');await wait(()=>ev("!!document.querySelector('[data-testid=reminder-rules]')"),'reminders after installation');await wait(()=>ev(`!!document.querySelector('[data-testid=rule-block-${installRule.id}]')`),'install rule block after installation');
  await ev(`(()=>{const e=document.querySelector('#due-filter');e.value='all';e.dispatchEvent(new Event('change',{bubbles:true}));})()`);await wait(()=>ev(`!!document.querySelector('.reminder-table')`),'all reminders');
  check(!(await ev(`!!document.querySelector('.reminder-table tr[data-node-row="installation"][data-site-row="${site.id}"]')`)),'completed installation auto-completes the top installation reminder');
  check(report.external_requests.length===0,'zero external requests');check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  try{if(docA)await api('/api/materials/documents/'+docA.id,'DELETE');}catch(_){}
  try{if(docB)await api('/api/materials/documents/'+docB.id,'DELETE');}catch(_){}
  try{if(site)await api('/api/sites/'+site.id,'PATCH',{nodes:{installation:{status:original.status||'unknown',date:original.date||'',due_date:original.due_date||'',note:original.note||''}}});}catch(_){}
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
