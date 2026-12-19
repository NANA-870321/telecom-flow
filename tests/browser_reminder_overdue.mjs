// Fixture-only check: overdue reason, overdue days and ignore/restore in reminders.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/reminder-overdue');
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
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:950,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=reminders]')"),'shell');
  await click('button[data-view=reminders]');await wait(()=>ev("!!document.querySelector('#due-filter')"),'reminders');
  await ev("(()=>{const s=document.querySelector('#due-filter');s.value='all';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await wait(()=>ev("document.querySelectorAll('.reminder-basis').length>0"),'reminder rows');
  const headers=await ev("[...document.querySelectorAll('.reminder-table th')].map(th=>th.textContent)");
  check(headers.includes('逾期依据'),'reminder table has an overdue basis column',{headers});
  check(await ev("!document.querySelector('.reminder-reason-input')"),'overdue column is computed, not a manual input');
  const categoryState=await ev("(()=>({chips:[...document.querySelectorAll('.reminder-category')].map(chip=>({id:chip.dataset.category,count:Number(chip.querySelector('strong').textContent.replace(/,/g,'')),active:chip.classList.contains('is-active')})),rows:document.querySelectorAll('.reminder-table tbody tr').length}))()");
  check(categoryState.chips.length>1&&categoryState.chips[0].id==='all'&&categoryState.chips[0].count===categoryState.rows,'task-category chips render with the full reminder count',categoryState);
  const category=categoryState.chips.find(chip=>chip.id!=='all');
  await click(`.reminder-category[data-category="${category.id}"]`);
  await wait(()=>ev(`document.querySelector('.reminder-category[data-category="${category.id}"]')?.classList.contains('is-active')`),'category active');
  const filtered=await ev("(()=>({rows:[...document.querySelectorAll('.reminder-table tbody tr[data-node-row]')].map(row=>row.dataset.nodeRow)}))()");
  check(filtered.rows.length===category.count&&filtered.rows.every(id=>id===category.id),'task category filters reminder rows by workflow node',{category,filtered});
  await click('.reminder-category[data-category="all"]');
  await wait(()=>ev("document.querySelectorAll('.reminder-table tbody tr').length==="+categoryState.rows),'all category restored');
  check(true,'task category can return to all reminders');
  const siteRow='.reminder-table tbody tr[data-site-row]';
  const moveMouse=(x,y)=>send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
  const readRow=()=>ev(`(()=>{
    const row=document.querySelector('${siteRow}');
    const cell=row.querySelector('.reminder-site-cell');
    const name=cell.querySelector('.record-name').getBoundingClientRect();
    const code=cell.querySelector('.record-code');
    const rect=code.getBoundingClientRect(),style=getComputedStyle(code);
    return {site:row.dataset.siteRow,rowH:row.getBoundingClientRect().height,padTop:parseFloat(getComputedStyle(cell).paddingTop),
      nameH:name.height,x:name.left+name.width/2,y:name.top+name.height/2,
      hovered:row.matches(':hover'),focused:row.matches(':focus-within'),
      codeText:code.textContent.trim(),codeH:rect.height,codeW:rect.width,
      visible:style.display!=='none'&&style.visibility==='visible'&&Number(style.opacity)>0&&rect.height>2&&rect.width>20};
  })()`);
  await moveMouse(0,0);
  await ev(`document.querySelector('${siteRow}').scrollIntoView({block:'center'})`);
  const density=await readRow();
  check(density.rowH<=56,'reminder rows use compact row height',density);
  check(density.padTop<=8,'reminder cells use compact vertical padding',density);
  check(density.nameH<=22,'site name stays on one line while shrinking',density);
  const originalCode=boot.sites.find(site=>site.id===density.site)?.code?.trim();
  check(originalCode&&density.codeText===originalCode,'DOM retains the original nonempty site code',density);
  check(!density.hovered&&!density.focused&&density.codeH===0&&density.codeW===0,'site code takes no space by default',density);
  await moveMouse(density.x,density.y);
  const hovered=await readRow();
  check(hovered.hovered&&hovered.visible&&hovered.codeText===originalCode,'hover reveals the original site code',hovered);
  await moveMouse(0,0);
  await ev(`document.querySelector('${siteRow} .reminder-site-cell .record-name').focus()`);
  const focused=await readRow();
  check(!focused.hovered&&focused.focused&&focused.visible&&focused.codeText===originalCode,'row focus alone reveals the original site code',focused);
  const first=await ev("(()=>{const row=document.querySelector('.reminder-table tbody tr[data-site-row]');const input=row.querySelector('.reminder-basis');return {site:row.dataset.siteRow,node:row.dataset.nodeRow,basis:input.textContent,date:row.querySelector('.badge')?.textContent||''};})()");
  check(/逾期 \d+ 天/.test(first.date),'overdue days are shown next to the due date',{date:first.date});
  check((first.basis.includes('物资申领单')||first.basis.includes('手工设置截止日期')||first.basis.includes('数字监理')||first.basis.includes('验收测试'))&&/未开始|办理中|待核对|未完成/.test(first.basis),'overdue basis explains the trigger and current node status',{basis:first.basis});
  await click(`tr[data-site-row="${first.site}"][data-node-row="${first.node}"] [data-action=ignore-reminder]`);
  await wait(async()=>((await api('/api/sites/'+first.site)).site.overdue_meta[first.node].ignored)===true,'ignored saved');
  await wait(()=>ev(`!document.querySelector('.reminder-table tbody tr[data-site-row="${first.site}"][data-node-row="${first.node}"]')`),'ignored row hidden');
  check(true,'ignored reminder disappears from the pending list');
  await click('.reminder-ignored-count');
  await wait(()=>ev("document.querySelector('#due-filter').value==='ignored'"),'ignored filter');
  await wait(()=>ev(`!!document.querySelector('.reminder-table tbody tr[data-site-row="${first.site}"][data-node-row="${first.node}"]')`),'ignored row visible');
  check(await ev(`document.querySelector('tr[data-site-row="${first.site}"][data-node-row="${first.node}"] .reminder-basis').textContent.includes('物资申领单')||document.querySelector('tr[data-site-row="${first.site}"][data-node-row="${first.node}"] .reminder-basis').textContent.includes('手工设置截止日期')`),'ignored list keeps the computed basis');
  await click(`tr[data-site-row="${first.site}"][data-node-row="${first.node}"] [data-action=restore-reminder]`);
  await wait(async()=>((await api('/api/sites/'+first.site)).site.overdue_meta[first.node].ignored)===false,'restored');
  await wait(()=>ev(`!document.querySelector('.reminder-table tbody tr[data-site-row="${first.site}"][data-node-row="${first.node}"]')`),'restored row leaves ignored list');
  check(true,'restore returns the reminder to the normal list');
  await api('/api/sites/'+first.site,'PATCH',{nodes:{[first.node]:{overdue_ignored:false}}});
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
