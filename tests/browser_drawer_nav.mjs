// Fixture-only check: site drawer previous/next navigation and keyboard shortcuts.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/drawer-nav');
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
const press=(key,opts={})=>ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},bubbles:true,...${JSON.stringify(opts)}}))`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:950,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
  await click('button[data-view=ledger]');await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>2"),'ledger rows');
  const rows=await ev("(()=>[...document.querySelectorAll('.site-ledger-table tbody tr[data-site-row]')].slice(0,3).map(r=>({id:r.dataset.siteRow,name:r.querySelector('.record-name').textContent,notes:r.querySelector('[data-site-row]')?.textContent||''})))()");
  check(rows.length>=2,'at least two ledger rows available');
  await click(`tr[data-site-row="${rows[0].id}"] .record-name`);await wait(()=>ev("document.querySelector('#site-drawer').open"),'drawer');
  check(await ev("!document.querySelector('#drawer-nav').hidden"),'drawer navigation is visible');
  const groups=await ev("(()=>[...document.querySelectorAll('#site-section-workflow .node-group')].map(s=>({group:s.dataset.nodeGroup,cards:s.querySelectorAll('[data-node-editor]').length,title:s.querySelector('.node-group-title').textContent.trim()})))()");
  check(groups.length===3&&groups[0].group==='main'&&groups[1].group==='materials'&&groups[2].group==='resources','workflow nodes render inside the three stage groups',{groups});
  check(groups[0].title==='工程主线'&&groups[1].title==='物资管理'&&groups[2].title==='资源与归档','stage group titles are correct');
  check(groups.reduce((sum,g)=>sum+g.cards,0)===10,'every node card sits inside a group',{groups});
  check(await ev("!!document.querySelector('.node-group-main .design-change-editor')"),'design-change card stays inside the main group after the start node');
  check(await ev("document.querySelectorAll('.node-editor[data-node-status]').length===10"),'node cards expose their status for the status bar');
  const rail=await ev("(()=>{const r=document.querySelector('.node-rail');return r?[...r.children].map(d=>({node:d.dataset.railNode,group:d.dataset.railGroup})):[null];})()");
  check(rail.length===10&&rail[0].node==='safety'&&rail.at(-1).node==='archive','node rail lists one dot per node',{rail});
  await click('.node-rail-dot[data-rail-node="archive"]');
  await wait(()=>ev("(()=>{const el=document.querySelector('[data-node-editor=archive]');if(!el)return false;const r=el.getBoundingClientRect();return r.top>=0&&r.top<innerHeight;})()"),'rail jump');
  check(true,'clicking a rail dot scrolls to the node');
  const pos1=await ev("document.querySelector('#drawer-nav-pos').textContent");
  check(pos1.startsWith('1 / '),'drawer starts at first record of the filtered list',{pos1});
  check(await ev("document.querySelector('[data-action=site-prev]').disabled"),'previous is disabled on the first record');
  await click('[data-action=site-next]');
  await wait(()=>ev(`document.querySelector('#drawer-title').textContent===${JSON.stringify(rows[1].name)}`),'next record');
  check(await ev("document.querySelector('#drawer-nav-pos').textContent.startsWith('2 / ')"),'next moves to the second record');
  await press('ArrowUp',{altKey:true});
  await wait(()=>ev(`document.querySelector('#drawer-title').textContent===${JSON.stringify(rows[0].name)}`),'keyboard previous');
  check(true,'Alt+ArrowUp moves to the previous record');
  await press('j');
  await wait(()=>ev(`document.querySelector('#drawer-title').textContent===${JSON.stringify(rows[1].name)}`),'keyboard next');
  check(true,'J moves to the next record');
  await press('k');
  await wait(()=>ev(`document.querySelector('#drawer-title').textContent===${JSON.stringify(rows[0].name)}`),'keyboard previous k');
  check(true,'K moves to the previous record');
  // Typing must not trigger navigation.
  await ev("document.querySelector('#site-notes').focus()");
  await ev("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'j',bubbles:true}))");
  await new Promise(r=>setTimeout(r,250));
  check(await ev(`document.querySelector('#drawer-title').textContent===${JSON.stringify(rows[0].name)}`),'J inside an input/textarea does not navigate');
  // Unsaved notes are flushed before moving on.
  const originalNotes=(await api('/api/sites/'+rows[0].id)).site.notes||'';
  const temp='抽屉切换保存测试 '+Date.now();
  await ev(`(()=>{const e=document.querySelector('#site-notes');e.value=${JSON.stringify(temp)};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await press('j');
  await wait(()=>ev(`document.querySelector('#drawer-title').textContent===${JSON.stringify(rows[1].name)}`),'nav after edit');
  await wait(async()=>((await api('/api/sites/'+rows[0].id)).site.notes||'')===temp,'pending notes saved before navigation');
  check(true,'pending edits are saved before switching records');
  await api('/api/sites/'+rows[0].id,'PATCH',{notes:originalNotes});
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
