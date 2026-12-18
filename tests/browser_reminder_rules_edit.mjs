// Fixture-only check: editable reminder rules (node-to-next-stage with deadline + overdue).
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/reminder-rules-edit');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot;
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
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=reminders]')"),'shell');
  await ev("window.confirm=()=>true");
  await click('button[data-view=reminders]');
  await wait(()=>ev("!!document.querySelector('[data-testid=reminder-rules]')&&document.querySelectorAll('[data-testid^=rule-block-]').length>=2"),'rules loaded');
  check(!(await ev("!!document.querySelector('[data-testid=reminder-manual]')")),'manual reminder panel removed; rules are the single reminder configuration');
  const initial=await api('/api/reminder-rules');
  const first=initial.rules[0];
  check(initial.rules.length>=3&&initial.rules.filter(r=>r.kind==='material').length>=2&&initial.rules.some(r=>r.kind==='material'&&r.target_node==='material-receive')&&initial.rules.some(r=>r.kind==='material'&&r.target_node==='installation'),'three default rules exist with both material targets');
  check(await ev(`document.querySelector('[data-testid=rule-block-${first.id}]')?.textContent.includes(${JSON.stringify(first.name.slice(0,6))})`),'first rule block renders');
  await click(`[data-testid=rule-block-${first.id}] [data-action=edit-rule]`);
  await wait(()=>ev("document.querySelector('#reminder-rule-dialog').open"),'rule dialog');
  await ev("(()=>{const n=document.querySelector('#rule-name');n.value='监理后 12 小时完成安装单';const a=document.querySelector('#rule-amount');a.value='12';const u=document.querySelector('#rule-unit');u.value='hours';})()");
  await click('[data-action=save-rule]');
  await wait(()=>ev("!document.querySelector('#reminder-rule-dialog').open"),'rule saved');
  let rules=(await api('/api/reminder-rules')).rules;
  check(rules.some(r=>r.id===first.id&&r.amount===12&&r.unit==='hours'&&r.name==='监理后 12 小时完成安装单'),'existing rule editable');
  // New node-to-next-stage rule
  await click('[data-action=new-rule]');await wait(()=>ev("document.querySelector('#reminder-rule-dialog').open"),'new rule dialog');
  await ev("(()=>{const k=document.querySelector('#rule-kind');k.value='material';k.dispatchEvent(new Event('change',{bubbles:true}));return true})()");
  check(await ev("document.querySelector('#rule-trigger').disabled && document.querySelectorAll('#rule-trigger option').length===1 && document.querySelector('#rule-target').value==='material-receive' && document.querySelector('#rule-amount').value==='30' && document.querySelector('#rule-unit').value==='days'"),'material rule fixes requisition trigger and defaults to 30-day receipt');
  check(await ev("document.querySelector('#rule-preview').textContent.includes('申领单提交后') && document.querySelector('#rule-preview').textContent.includes('30 天')"),'material receipt preview explains document-date basis');
  await ev("(()=>{const t=document.querySelector('#rule-target');t.value='installation';t.dispatchEvent(new Event('change',{bubbles:true}));return true})()");
  check(await ev("document.querySelector('#rule-amount').value==='7' && document.querySelector('#rule-unit').value==='days' && document.querySelectorAll('#rule-target option').length===2"),'material installation target defaults to 7 days');
  check(await ev("document.querySelector('#rule-preview').textContent.includes('领回实物后') && document.querySelector('#rule-preview').textContent.includes('7 天')"),'material installation preview explains receipt-date basis');
  await ev("(()=>{const k=document.querySelector('#rule-kind');k.value='node';k.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('#rule-name').value='开工后 3 天内完成结算报审';document.querySelector('#rule-trigger').value='start';document.querySelector('#rule-target').value='settlement';document.querySelector('#rule-amount').value='3';document.querySelector('#rule-unit').value='days';document.querySelector('#rule-enabled').checked=true;})()");
  await click('[data-action=save-rule]');
  await wait(()=>ev("!document.querySelector('#reminder-rule-dialog').open"),'custom rule saved');
  rules=(await api('/api/reminder-rules')).rules;
  const custom=rules.find(r=>r.name==='开工后 3 天内完成结算报审');
  check(!!custom&&custom.trigger_node==='start'&&custom.target_node==='settlement'&&custom.amount===3&&custom.unit==='days','node-to-next-stage rule created');
  await wait(()=>ev(`!!document.querySelector('[data-testid=rule-block-${custom.id}]')`),'custom rule block rendered');
  check(await ev(`document.querySelector('[data-testid=rule-block-${custom.id}]').textContent.includes('已并入上方')`),'custom rule evaluated against sites');
  await click(`[data-testid=rule-block-${custom.id}] [data-action=toggle-rule]`);
  await wait(async()=>!(await api('/api/reminder-rules')).rules.find(r=>r.id===custom.id).enabled,'rule disabled via API');
  await wait(()=>ev(`document.querySelector('[data-testid=rule-block-${custom.id}]')?.textContent.includes('已停用')`),'disabled state rendered');
  check(await ev(`document.querySelector('[data-testid=rule-block-${custom.id}]').textContent.includes('已停用')`),'disabled rule shows stopped state');
  await click(`[data-testid=rule-block-${custom.id}] [data-action=delete-rule]`);
  await wait(async()=>!(await api('/api/reminder-rules')).rules.some(r=>r.id===custom.id),'rule deleted');
  // Restore the edited default rule.
  await api('/api/reminder-rules/'+first.id,'PATCH',{name:first.name,amount:first.amount,unit:first.unit});
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  try{const rs=(await api('/api/reminder-rules')).rules;for(const r of rs){if(r.name&&r.name.startsWith('开工后 3 天内'))await api('/api/reminder-rules/'+r.id,'DELETE');}if(first)await api('/api/reminder-rules/'+first.id,'PATCH',{name:first.name,amount:first.amount,unit:first.unit});}catch(_){}
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
