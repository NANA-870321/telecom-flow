import fs from 'node:fs/promises';
const BASE='http://127.0.0.1:8767';
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'';
const report={status:'failed',checks:[],browser_writes:0,external:0,errors:[]};
const checks=[];
function check(ok,label,detail={}){if(!ok)throw new Error('CHECK FAILED '+label+' '+JSON.stringify(detail));checks.push(label);report.checks=checks;}
const version=await fetch(CDP+'/json/version').then(r=>r.json());
if(EXPECTED_BROWSER&&!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
const boot=await fetch(BASE+'/api/bootstrap').then(r=>r.json());
const token=boot.token;
const headers={'Accept':'application/json','Content-Type':'application/json','X-Local-Token':token};
async function api(pathname,method='GET',body){const response=await fetch(BASE+pathname,{method,headers,body:method==='GET'?undefined:JSON.stringify(body||{})});const data=await response.json().catch(()=>({}));if(!response.ok)throw Error(data.error||('HTTP '+response.status));return data;}
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),25000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session&&m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);});
async function ev(expression){const out=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(out.exceptionDetails)throw Error(JSON.stringify(out.exceptionDetails));return out.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function click(sel){await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)throw new Error('missing ${sel.replace(/'/g,"\\'")}');e.click();})()`);}
const name='界面验证AI-'+Date.now();
let clientId='';
try{
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});
  await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'shell');
  await click('button[data-view=data]');
  await wait(()=>ev("!!document.querySelector('#ai-client-name')"),'ai panel');
  check(await ev("!!document.querySelector('.ai-access-panel')"),'data page exposes the AI access panel');
  check(await ev("document.querySelector('.ai-endpoint code')?.textContent.includes('/api/ai/v1')"),'AI panel shows the local API endpoint');
  await new Promise(r=>setTimeout(r,700));
  await ev(`(()=>{const input=document.querySelector('#ai-client-name');input.value=${JSON.stringify(name)};input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await click('[data-action=create-ai-client]');
  await wait(()=>ev("!!document.querySelector('#ai-new-token')"),'new token');
  const aiToken=await ev("document.querySelector('#ai-new-token').textContent");
  check(/^ai_/.test(aiToken),'creating a client reveals a one-time AI token',{prefix:aiToken.slice(0,6)});
  check(await ev(`!!document.querySelector('#ai-copy-token')`),'new token exposes a copy action');
  await wait(()=>ev(`[...document.querySelectorAll('.ai-client-row strong')].some(e=>e.textContent===${JSON.stringify(name)})`),'client row');
  check(await ev(`document.querySelector('.ai-client-list').textContent.includes(${JSON.stringify(name)})`),'new AI client is listed');
  const overview=await fetch(BASE+'/api/ai/v1/overview',{headers:{'Authorization':'Bearer '+aiToken}}).then(async r=>({status:r.status,data:await r.json()}));
  check(overview.status===200,'AI token can read the overview endpoint',{status:overview.status});
  check(Number(overview.data.total_sites)>0,'AI overview returns site totals',{total:overview.data.total_sites});
  await click('[data-action=refresh-ai]');
  await wait(()=>ev("[...document.querySelectorAll('.ai-audit-row')].some(row=>row.textContent.includes('/api/ai/v1/overview'))"),'audit row');
  check(await ev("document.querySelectorAll('.ai-audit-row').length>0"),'AI reads are written to the visible audit list');
  const clients=await api('/api/ai/clients');
  clientId=(clients.clients.find(item=>item.name===name)||{}).id||'';
  check(Boolean(clientId),'admin API lists the new AI client');
  await api('/api/ai/clients/'+clientId,'DELETE',{});
  report.browser_writes++;
  await click('[data-action=refresh-ai]');
  await wait(()=>ev(`(()=>{const row=[...document.querySelectorAll('.ai-client-row')].find(r=>r.textContent.includes(${JSON.stringify(name)}));return !!row && row.textContent.includes('已吊销');})()`),'revoked row');
  check(true,'revoking an AI client is reflected in the panel');
  const denied=await fetch(BASE+'/api/ai/v1/overview',{headers:{'Authorization':'Bearer '+aiToken}}).then(r=>r.status);
  check(denied===401,'revoked AI token is rejected',{status:denied});
  report.status='passed';
  await fs.mkdir('test-artifacts/ai',{recursive:true});
  await fs.writeFile('test-artifacts/ai/ui.json',JSON.stringify({...report,verified_at:new Date().toISOString()},null,2));
  console.log('PASSED',checks.length,'checks');
}catch(error){
  report.status='failed';report.error=error.message;report.stack=error.stack;
  await fs.mkdir('test-artifacts/ai',{recursive:true});
  await fs.writeFile('test-artifacts/ai/ui.json',JSON.stringify({...report,verified_at:new Date().toISOString()},null,2));
  console.error('FAILED',error.message);process.exitCode=1;
}finally{ws.close();}
