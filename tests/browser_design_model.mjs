import fs from 'node:fs/promises';
import crypto from 'node:crypto';
const BASE='http://127.0.0.1:8767';
const OUT='test-artifacts/design-model';
const CDP='http://127.0.0.1:9225';
const report={status:'running',started_at:new Date().toISOString(),checks:[],writes:[],errors:[]};
let ws,session,target,next=0,boot,site,docId=null,usageId=null,original=null;
const calls=new Map();
const check=(ok,label,detail)=>{if(!ok)throw Error('CHECK FAILED '+label+(detail?' '+JSON.stringify(detail):''));report.checks.push(label);console.log('PASS '+label);};
async function api(route,method='GET',body){const r=await fetch(BASE+route,{method,headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),cache:'no-store'});const t=await r.text();if(!r.ok)throw Error('API '+method+' '+route+' '+r.status+' '+t);return t?JSON.parse(t):null;}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},20000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');
  site=boot.sites.find(s=>s.project_id && (s.design_change_status||'na')==='na');
  original={status:site.design_change_status||'na',date:site.design_change_date||'',note:site.design_change_note||''};
  const usage=await api('/api/sites/'+site.id+'/material-usages','POST',{usage_date:'2026-12-05',material_name:'光缆',spec:'G.652D|GYTS|24芯',unit:'KM',quantity:'2.29',status:'confirmed',note:'型号核对测试'});
  usageId=usage.usage.id;
  const doc=await api('/api/materials/documents','POST',{id:crypto.randomUUID(),number:'MODEL-CHECK-'+Date.now(),channel:'paper',mode:'physical',status:'received',date:'2026-12-05',received_date:'2026-12-05',person:'测试',project_id:site.project_id,notes:'型号核对测试',lines:[{id:crypto.randomUUID(),material_name:'光缆',spec:'G.652D|GYTS|12芯',unit:'KM',quantity:'2.29',actual_quantity:'2.29',allocations:[{id:crypto.randomUUID(),site_id:site.id,quantity:'2.29'}]}]});
  docId=doc.document.id;
  await api('/api/sites/'+site.id,'PATCH',{design_change_status:'not_started',design_change_date:'2026-12-05',design_change_note:'型号核对测试'});
  const version=await fetch(CDP+'/json/version').then(r=>r.json());
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session&&m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Network.setCacheDisabled',{cacheDisabled:true});
  await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=design]')"),'shell');await ev("document.querySelector('button[data-view=design]').click()");
  await wait(()=>ev(`!!document.querySelector('tr[data-design-site="${site.id}"]')`),'row');
  check(await ev(`!document.querySelector('tr[data-design-site="${site.id}"] .design-model-check')`),'model check cell removed');
  check(await ev(`![...document.querySelectorAll('.design-table thead th')].some(th=>th.textContent.includes('物料型号核对'))`),'model verification header removed');
  check(await ev(`[...document.querySelectorAll('.design-table thead th')].length===8`),'design table keeps eight columns');
  await fs.writeFile(OUT+'/fixture.png',Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
  report.status='passed';
}catch(e){report.status='failed';report.error=String(e.stack||e);console.error(e);}
finally{
  try{if(docId)await api('/api/materials/documents/'+docId,'DELETE');}catch(e){report.cleanup_errors=[...(report.cleanup_errors||[]),String(e)];}
  try{if(usageId)await api('/api/material-usages/'+usageId,'DELETE');}catch(e){report.cleanup_errors=[...(report.cleanup_errors||[]),String(e)];}
  try{if(site&&original)await api('/api/sites/'+site.id,'PATCH',{design_change_status:original.status,design_change_date:original.date,design_change_note:original.note});}catch(e){report.cleanup_errors=[...(report.cleanup_errors||[]),String(e)];}
  try{await fs.writeFile(OUT+'/fixture.json',JSON.stringify(report,null,2));}catch{}
  try{ws?.close();}catch{}
}
if(report.status!=='passed')process.exit(1);
