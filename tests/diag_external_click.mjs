const CDP='http://127.0.0.1:9225',BASE='http://127.0.0.1:8767';
const boot=await fetch(BASE+'/api/bootstrap').then(r=>r.json());
const token=boot.token;
const id=crypto.randomUUID();
const number='EXT-DIAG-'+Date.now().toString().slice(-5);
await fetch(BASE+'/api/materials/documents',{method:'POST',headers:{'Content-Type':'application/json','X-Local-Token':token},body:JSON.stringify({id,number,channel:'paper',mode:'physical',status:'draft',date:'',person:'',project_id:null,formal_confirmed:false,notes:'',lines:[{id:crypto.randomUUID(),material_name:'光缆',spec:'G.652D|GYTS|24芯',unit:'KM',quantity:'2',actual_quantity:null,allocations:[]}]})});
const version=await fetch(CDP+'/json/version').then(r=>r.json());
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),15000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')console.log('EXC',JSON.stringify(m.params.exceptionDetails).slice(0,800));}});
async function ev(x){const r=await send('Runtime.evaluate',{expression:x,returnByValue:true,awaitPromise:true});if(r.exceptionDetails){console.log('EVALEXC',JSON.stringify(r.exceptionDetails).slice(0,800));return null;}return r.result?.value;}
async function wait(fn,label){const end=Date.now()+20000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
try{
 target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
 await send('Page.enable');await send('Runtime.enable');await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
 await ev("document.querySelector('button[data-view=materials]').click()");await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length>0"),'rows');
 await ev(`(()=>{const i=document.querySelector('#material-search');i.value=${JSON.stringify(number)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
 await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${id}"]')`),'row');
 await ev(`document.querySelector('tbody[data-material-document="${id}"] .record-name').click()`);
 await wait(()=>ev("document.querySelector('#material-drawer').open"),'drawer');
 await ev("document.querySelector('[data-material-action=add-allocation]').click()");
 await new Promise(r=>setTimeout(r,300));
 await ev("document.querySelector('[data-allocation-id] [data-material-action=pick-site]').click()");
 await wait(()=>ev("!document.querySelector('#material-site-picker').hidden"),'picker');
 await ev("window.__evts=[];document.addEventListener('click',e=>{const a=e.target.closest('[data-material-action]');if(a)window.__evts.push(a.dataset.materialAction+'|'+(a.dataset.siteId||''));},true)");
 await ev("document.querySelector('#material-site-options [data-site-id=\"__external__\"]').click()");
 await new Promise(r=>setTimeout(r,400));
 console.log('events', JSON.stringify(await ev("window.__evts")));
 console.log('state', JSON.stringify(await ev("(()=>{const r=document.querySelector('[data-allocation-id]');return {cls:r.className,hidden:r.querySelector('.material-external-fields')?.hidden,label:r.querySelector('.material-site-label')?.textContent};})()")));
 console.log('pickerHidden', await ev("document.querySelector('#material-site-picker').hidden"));
}finally{
 await fetch(BASE+'/api/materials/documents/'+id,{method:'DELETE',headers:{'X-Local-Token':token}}).catch(()=>{});
 if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();
}
