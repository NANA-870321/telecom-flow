const CDP='http://127.0.0.1:9225',BASE='http://127.0.0.1:8766';
const OUT='D:/DSH_workspace/通信工程流程管理平台';
const fs=await import('node:fs/promises');
const version=await fetch(CDP+'/json/version').then(r=>r.json());
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),15000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}});
async function ev(x){const r=await send('Runtime.evaluate',{expression:x,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label){const end=Date.now()+20000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function shot(name){const image=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(OUT+'/'+name,Buffer.from(image.data,'base64'));}
try{
 target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
 await send('Page.enable');await send('Runtime.enable');await send('Emulation.setDeviceMetricsOverride',{width:1800,height:1000,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=overview]')"),'shell');
 await ev("document.querySelector('button[data-view=overview]').click()");await wait(()=>ev("!!document.querySelector('.matrix')"),'matrix');
 await ev("document.querySelector('.matrix-scroll').scrollIntoView({block:'start'})");
 await new Promise(r=>setTimeout(r,500));await shot('矩阵_项目名称加宽.png');
 await ev("document.querySelector('button[data-view=ledger]').click()");await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'ledger');
 await new Promise(r=>setTimeout(r,400));await shot('台账_列宽优化.png');
 console.log(JSON.stringify(await ev("(()=>{const ths=[...document.querySelectorAll('.matrix thead .project-col')].slice(0,3).map(th=>({w:th.getBoundingClientRect().width,h:th.getBoundingClientRect().height,name:th.querySelector('.project-name').textContent.slice(0,20)}));return {ths};})()")));
}finally{if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();}
