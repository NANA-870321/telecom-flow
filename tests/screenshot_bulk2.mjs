const CDP='http://127.0.0.1:9225',BASE='http://127.0.0.1:8766';
const PROD='D:/DSH_workspace/通信工程流程管理平台';
const fs=await import('node:fs/promises');
const version=await fetch(CDP+'/json/version').then(r=>r.json());
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),15000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}});
async function ev(x){const r=await send('Runtime.evaluate',{expression:x,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label){const end=Date.now()+20000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
try{
 target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
 await send('Page.enable');await send('Runtime.enable');await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
 await ev("document.querySelector('button[data-view=ledger]').click()");await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'rows');
 await ev("document.querySelector('[data-action=toggle-bulk-sites-edit]').click()");await wait(()=>ev("!!document.querySelector('[data-bulk-site]')"),'edit mode');
 await ev("(()=>{const boxes=[...document.querySelectorAll('[data-bulk-site]')].slice(0,2);for(const b of boxes){b.checked=true;b.dispatchEvent(new Event('change',{bubbles:true}));}})()");
 await ev("document.querySelector('[data-action=open-bulk-edit-sites]').click()");
 await wait(()=>ev("document.querySelector('#bulk-edit-sites-dialog').open"),'dialog');
 await ev("(()=>{const cb=document.querySelector('[data-bulk-edit-toggle=problem_status]');cb.checked=true;cb.dispatchEvent(new Event('change',{bubbles:true}));const s=document.getElementById('problem_status');s.value='problem';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
 await new Promise(r=>setTimeout(r,400));
 const image=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
 await fs.writeFile(PROD+'/批量修改站点_独立入口.png',Buffer.from(image.data,'base64'));
 console.log(JSON.stringify(await ev("({enabled:!document.querySelector('#problem_status').disabled,value:document.querySelector('#problem_status').value})")));
 await ev("document.querySelector('#bulk-edit-sites-dialog').close();document.querySelector('[data-action=exit-bulk-sites]')?.click();");
}finally{if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();}
