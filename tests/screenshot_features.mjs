const CDP='http://127.0.0.1:9225',BASE='http://127.0.0.1:8766';
const PROD='D:/DSH_workspace/通信工程流程管理平台';
const fs=await import('node:fs/promises');
const version=await fetch(CDP+'/json/version').then(r=>r.json());
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),15000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}});
async function ev(x){const r=await send('Runtime.evaluate',{expression:x,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label){const end=Date.now()+20000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,80));}throw Error('Timeout '+label);}
async function shot(name){const image=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(PROD+'/'+name,Buffer.from(image.data,'base64'));}
try{
 target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
 await send('Page.enable');await send('Runtime.enable');await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
 await ev("document.querySelector('button[data-view=materials]').click()");await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length>0"),'rows');
 await new Promise(r=>setTimeout(r,200));await shot('物资汇总卡片_已申领未领取.png');
 await ev("document.querySelector('#material-summary').scrollIntoView({block:'start'})");await new Promise(r=>setTimeout(r,250));await shot('物资物料汇总.png');
 await ev("document.querySelector('#material-summary').scrollIntoView({block:'start'})");
 await ev("document.querySelector('[data-testid=materials-import-documents]').click()");
 await wait(()=>ev("document.querySelector('#material-import-dialog').open"),'import dialog');
 await shot('批量导入站点_模板.png');
 await ev("document.querySelector('#material-import-dialog').close()");
 await ev("document.querySelector('tbody[data-material-document] .record-name').click()");
 await wait(()=>ev("document.querySelector('#material-drawer').open"),'editor');
 await ev("document.querySelector('[data-material-action=pick-project]').click()");
 await wait(()=>ev("!document.querySelector('#material-site-picker').hidden"),'project picker');
 await ev("(()=>{const i=document.querySelector('#material-site-search');i.value='滨州';i.dispatchEvent(new Event('input',{bubbles:true}));})()");
 await new Promise(r=>setTimeout(r,250));await shot('关联工程_可搜索.png');
 await ev("document.querySelector('#material-site-picker').setAttribute('hidden','')");
 console.log('screenshots saved');
}finally{if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();}
