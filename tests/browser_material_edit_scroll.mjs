// Fixture-only regression: editing a requisition keeps the ledger scroll position.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUTPUT=path.join(ROOT,'test-artifacts/material-edit-scroll');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER;
const prefix='SCROLL-'+Date.now();
const marker='滚动位置保持-'+Date.now();
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot,doc;
const calls=new Map();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
const check=(ok,label,detail)=>{if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);};
async function api(route,method='GET',body){
  const response=await fetch(BASE+route,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();let data=null;try{data=JSON.parse(text);}catch(_){}
  if(!response.ok)throw Error('API '+method+' '+route+' '+response.status+' '+text);return data;
}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},20000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
const ev=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;};
const wait=async(fn,label,timeout=20000)=>{const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);};
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw Error('Missing '+${JSON.stringify(s)});e.click();})()`);
const edit=(s,v)=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw Error('Missing '+${JSON.stringify(s)});e.value=${JSON.stringify(v)};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
try{
  await fs.mkdir(OUTPUT,{recursive:true});
  boot=await api('/api/bootstrap');
  if(key(boot.meta.db_path)!==key(EXPECTED_DB)||boot.meta.schema_version!==5)throw Error('fixture guard failed');
  const line={id:crypto.randomUUID(),material_name:'自动汇总结算光缆',spec:'规格A',unit:'KM',quantity:'1',actual_quantity:null,allocations:[]};
  const created=await api('/api/materials/documents','POST',{id:crypto.randomUUID(),number:prefix,channel:'paper',mode:'physical',status:'draft',date:'',person:'滚动位置测试',project_id:null,formal_confirmed:false,notes:'仅测试滚动位置',lines:[line]});
  doc=created.document;
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!EXPECTED_BROWSER||!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Chrome UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Network.requestWillBeSent'){const u=m.params.request.url;if(/^https?:/.test(u)&&new URL(u).origin!==BASE)report.external_requests.push(u);}if(m.method==='Network.requestWillBeSent'&&!['GET','HEAD'].includes(m.params.request.method))report.browser_writes.push({method:m.params.request.method,url:m.params.request.url});}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
  await click('button[data-view=materials]');await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${doc.id}"]')`),'document row');
  const before=await ev(`(()=>{const w=document.querySelector('.material-ledger-wrap');w.scrollTop=Math.min(260,Math.max(0,w.scrollHeight-w.clientHeight));const wrap=w.getBoundingClientRect();const rows=[...w.querySelectorAll('tbody[data-material-document]')];const visible=rows.find(r=>{const b=r.getBoundingClientRect();return b.bottom>wrap.top+40&&b.top<wrap.bottom-40;});return {top:w.scrollTop,doc:visible?.dataset.materialDocument||null,offset:visible?Math.round(visible.getBoundingClientRect().top-wrap.top):null};})()`);
  check(before.top>50,'fixture ledger has a scrolled list position',before);
  check(before.doc&&before.doc!==doc.id,'a different visible requisition is anchored under the scroll position',before.doc);
  await click(`[data-material-document="${doc.id}"] [data-material-action="open"]`);await wait(()=>ev("document.querySelector('#material-drawer').open"),'drawer');
  const versionBefore=await ev("Number(document.querySelector('#material-version').textContent)||0");
  await edit('#material-person',marker);
  await wait(async()=>{const d=await api('/api/materials/documents/'+encodeURIComponent(doc.id));return d.document?.person===marker;},'autosave reaches server');
  await wait(()=>ev("document.querySelector('#material-save-state')?.dataset.state==='saved'"),'autosave state saved');
  const saved=await ev(`(()=>{const w=document.querySelector('.material-ledger-wrap');return {top:w.scrollTop,version:Number(document.querySelector('#material-version').textContent)||0};})()`);
  check(saved.version>versionBefore,'document version advanced after edit',{before:versionBefore,after:saved.version});
  check(Math.abs(saved.top-before.top)<=1,'ledger scroll stays at the same position while the drawer is open',{before:before.top,after:saved.top});
  await click('#material-drawer [data-material-action="close"]');await wait(()=>ev("!document.querySelector('#material-drawer').open"),'drawer closed');
  await new Promise(r=>setTimeout(r,250));
  const after=await ev(`(()=>{const w=document.querySelector('.material-ledger-wrap');const wrap=w.getBoundingClientRect();const rows=[...w.querySelectorAll('tbody[data-material-document]')];const visible=rows.find(r=>{const b=r.getBoundingClientRect();return b.bottom>wrap.top+40&&b.top<wrap.bottom-40;});return {top:w.scrollTop,doc:visible?.dataset.materialDocument||null,offset:visible?Math.round(visible.getBoundingClientRect().top-wrap.top):null};})()`);
  check(Math.abs(after.top-before.top)<=1,'closing the editor keeps the ledger scroll position',{before:before.top,after:after.top});
  check(after.doc===before.doc,'the same requisition stays under the viewport after close',{before:before.doc,after:after.doc});
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  if(doc?.id)await api('/api/materials/documents/'+encodeURIComponent(doc.id),'DELETE').catch(()=>{});
  await fs.mkdir(OUTPUT,{recursive:true});await fs.writeFile(path.join(OUTPUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});if(ws)ws.close();
}
