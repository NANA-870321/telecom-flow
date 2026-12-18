// Fixture-only verification of the material standard catalog and allocation auto-sum
// against the restored material drawer.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUTPUT=path.join(ROOT,'test-artifacts/material-specs');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER;
const prefix='SPEC-AUTOSUM-'+Date.now()+'-'+Math.random().toString(16).slice(2,6);
const report={status:'running',started_at:new Date().toISOString(),url:BASE,created_document:null,checks:[],browser_writes:[],blocked_writes:[],external_requests:[],errors:[],screenshots:[]};
let ws,session,target,next=0,boot,doc;
const calls=new Map();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const check=(ok,label,detail)=>{if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);};
async function api(route,method='GET',body){const allowed=(method==='POST'&&route==='/api/materials/documents')||(method==='PATCH'&&route.startsWith('/api/materials/documents/'))||(method==='POST'&&route==='/api/materials/specs');if(!['GET','HEAD'].includes(method)&&!allowed)throw Error('Forbidden fixture write '+method+' '+route);const r=await fetch(BASE+route,{method,cache:'no-store',headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});const text=await r.text();let data=null;try{data=JSON.parse(text);}catch(_){}if(!r.ok)throw Error('API '+method+' '+route+' '+r.status+' '+text);return data;}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},18000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
const ev=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;};
const wait=async(fn,label,timeout=12000)=>{const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,120));}throw Error('Timeout '+label);};
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw Error('Missing '+${JSON.stringify(s)});e.click();})()`);
const fill=(s,v,event='input')=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw Error('Missing '+${JSON.stringify(s)});e.value=${JSON.stringify(v)};e.dispatchEvent(new Event(${JSON.stringify(event)},{bubbles:true}));})()`);
try{
  await fs.mkdir(OUTPUT,{recursive:true});
  boot=await api('/api/bootstrap');
  if(key(boot.meta.db_path)!==key(EXPECTED_DB)||boot.meta.schema_version!==5)throw Error('fixture guard failed');
  const sites=boot.sites.filter(s=>s.project_id).slice(0,2);
  if(sites.length<2)throw Error('need two sites');
  const line={id:crypto.randomUUID(),material_name:'自动汇总结算光缆',spec:'规格A',unit:'KM',quantity:'5',actual_quantity:null,allocations:[{id:crypto.randomUUID(),site_id:sites[0].id,quantity:'3'},{id:crypto.randomUUID(),site_id:sites[1].id,quantity:'2'}]};
  const created=await api('/api/materials/documents','POST',{id:crypto.randomUUID(),number:prefix,channel:'paper',mode:'physical',status:'draft',date:'',person:'自动汇总',project_id:null,formal_confirmed:false,notes:'仅测试自动汇总',lines:[line]});
  doc=created.document;report.created_document=doc.id;
  check(doc.lines.length===1&&doc.lines[0].allocations.length===2,'fixture document created');
  const specs=await api('/api/materials/specs');
  check(specs.specs.length>=49,'material standard catalog available',specs.specs.length);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!EXPECTED_BROWSER||!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Chrome UUID changed');report.browser_uuid=EXPECTED_BROWSER;
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session&&m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
  await click('button[data-view=materials]');await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${doc.id}"]')`),'document row');
  check(await ev("document.querySelectorAll('.material-table thead th').length")===12,'ledger shows the restored twelve columns');
  await click(`[data-material-document="${doc.id}"] [data-material-action=open]`);await wait(()=>ev("document.querySelector('#material-drawer').open"),'drawer');
  const lineSel='#material-lines .material-line';
  check(await ev(`document.querySelector('${lineSel} [data-line-field=quantity]').value`)==='5','line starts with quantity 5');
  const allocSel='#material-lines [data-allocation-id]';
  check(await ev("document.querySelectorAll('#material-lines [data-allocation-id]').length")===2,'two allocations render');
  check(await ev("document.querySelector('#material-lines [data-line-field=quantity]').readOnly"),'line quantity is auto-summed from allocations');
  await wait(()=>ev("document.querySelector('#material-save-state')?.dataset.state==='saved'"),'autosave',15000);
  await click('#material-drawer [data-material-action=close]');await click('button[data-view=materials]');
  await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${doc.id}"]')`),'row after close');
  await click(`[data-material-document="${doc.id}"] [data-material-action=open]`);await wait(()=>ev("document.querySelector('#material-drawer').open"),'drawer reopened');
  check(await ev(`document.querySelector('${lineSel} [data-line-field=quantity]').value`)==='5','quantity persists after reopen');
  await click('[data-testid=materials-specs]');await wait(()=>ev("document.querySelector('#material-specs-dialog').open"),'spec dialog');
  check(await ev("document.querySelectorAll('[data-testid=material-spec-row]').length")>=49,'spec catalog dialog lists standards');
  await click('[data-testid=close-material-specs]').catch(()=>{});
  report.status='passed';report.finished_at=new Date().toISOString();report.check_count=report.checks.length;
  await fs.writeFile(path.join(OUTPUT,'fixture.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,errors:report.errors.length},null,2));
}catch(error){
  report.status='failed';report.error=String(error?.stack||error);report.finished_at=new Date().toISOString();
  await fs.mkdir(OUTPUT,{recursive:true});await fs.writeFile(path.join(OUTPUT,'fixture.json'),JSON.stringify(report,null,2)).catch(()=>{});
  throw error;
}finally{try{ws?.close();}catch(_){}}
