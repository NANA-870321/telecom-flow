const CDP='http://127.0.0.1:9225',BASE='http://127.0.0.1:8767';
const version=await fetch(CDP+'/json/version').then(r=>r.json());
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),15000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session&&m.method==='Runtime.exceptionThrown')console.log('EXC',JSON.stringify(m.params.exceptionDetails).slice(0,400));});
async function ev(x){const r=await send('Runtime.evaluate',{expression:x,returnByValue:true,awaitPromise:true});if(r.exceptionDetails){console.log('EVAL',JSON.stringify(r.exceptionDetails).slice(0,400));return null;}return r.result?.value;}
async function wait(fn,label){const end=Date.now()+15000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
try{
 target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
 await send('Page.enable');await send('Runtime.enable');await send('Emulation.setDeviceMetricsOverride',{width:1400,height:900,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
 await ev("document.querySelector('button[data-view=materials]').click()");await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length>0"),'ledger');
 await ev("document.querySelector('tbody[data-material-document] .record-name').click()");
 await wait(()=>ev("document.querySelector('#material-drawer').open&&document.querySelector('[data-line-field=material_name]')"),'editor');
 await ev("(()=>{const i=document.querySelector('[data-line-field=material_name]');i.value='';i.dispatchEvent(new Event('input',{bubbles:true}));i.focus();i.click();})()");
 await wait(()=>ev("!document.querySelector('#material-name-picker').hidden"),'picker open');
 console.log('before',await ev("({value:document.querySelector('[data-line-field=material_name]').value,options:document.querySelectorAll('#material-name-options [data-material-name]').length})"));
 await send('Input.dispatchKeyEvent',{type:'keyDown',key:'光',code:'KeyG',windowsVirtualKeyCode:71,text:'光',unmodifiedText:'光'});
 await send('Input.dispatchKeyEvent',{type:'keyUp',key:'光',code:'KeyG',windowsVirtualKeyCode:71});
 await new Promise(r=>setTimeout(r,500));
 console.log('after',await ev("({value:document.querySelector('[data-line-field=material_name]')?.value,open:!document.querySelector('#material-name-picker')?.hidden,options:document.querySelectorAll('#material-name-options [data-material-name]').length,sameNode:document.activeElement?.dataset.lineField==='material_name'})"));
}finally{if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();}
