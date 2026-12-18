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
 await send('Page.enable');await send('Runtime.enable');await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=ledger]')"),'shell');
 await ev("document.querySelector('button[data-view=ledger]').click()");await wait(()=>ev("document.querySelectorAll('tbody tr[data-site-row]').length>0"),'rows');
 await ev("document.querySelector('tbody tr[data-site-row] .record-name').click()");
 await wait(()=>ev("document.querySelector('#site-drawer').open"),'drawer');
 const out=await ev("(()=>{const ids=['completion','acceptance','settlement'];const found=ids.map(id=>!!document.querySelector('[data-node-editor='+id+'] [data-node-field=due_date]'));document.querySelector('[data-node-editor=completion]').scrollIntoView({block:'start'});return {found};})()");
 await new Promise(r=>setTimeout(r,400));
 const image=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
 await fs.writeFile(PROD+'/节点截止日期_三项.png',Buffer.from(image.data,'base64'));
 console.log(JSON.stringify(out));
}finally{if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();}
