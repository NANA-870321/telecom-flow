const CDP='http://127.0.0.1:9225',BASE='http://127.0.0.1:8767';
const OUT='D:/DSH_workspace/日常对话/telecom-flow/test-artifacts/external-allocations';
const fs=await import('node:fs/promises');
const boot=await fetch(BASE+'/api/bootstrap').then(r=>r.json());
const token=boot.token;
const site=boot.sites[0];
const id=crypto.randomUUID();
const number='EXT-DEMO-'+Date.now().toString().slice(-5);
const name='外部施工-西王生态园站';
await fetch(BASE+'/api/materials/documents',{method:'POST',headers:{'Content-Type':'application/json','X-Local-Token':token},body:JSON.stringify({id,number,channel:'paper',mode:'physical',status:'draft',date:'',person:'示例',project_id:null,formal_confirmed:false,notes:'台账外施工站点示例',lines:[{id:crypto.randomUUID(),material_name:'光缆',spec:'G.652D|GYTS|24芯',unit:'KM',quantity:'3.7',actual_quantity:null,allocations:[{id:crypto.randomUUID(),site_id:site.id,quantity:'2'},{id:crypto.randomUUID(),site_id:null,quantity:'1.7',external_site_name:name,external_site_team:'施工二队',external_site_project:'转交施工项目',external_site_code:'EXT-01',external_site_note:'已转交施工二队'}]}]})});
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
 await send('Page.enable');await send('Runtime.enable');await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1050,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:BASE});await wait(()=>ev("!!document.querySelector('button[data-view=materials]')"),'shell');
 await ev("document.querySelector('button[data-view=materials]').click()");await wait(()=>ev("document.querySelectorAll('tbody[data-material-document]').length>0"),'rows');
 await ev(`(()=>{const i=document.querySelector('#material-search');i.value=${JSON.stringify(number)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
 await wait(()=>ev(`!!document.querySelector('tbody[data-material-document="${id}"]')`),'row');
 await ev(`document.querySelector('tbody[data-material-document="${id}"] .record-name').click()`);
 await wait(()=>ev("document.querySelector('#material-drawer').open"),'drawer');
 await ev("(()=>{const h=document.querySelector('.material-allocation-head');h&&h.scrollIntoView({block:'start'});})()");
 await new Promise(r=>setTimeout(r,400));await shot('台账外分配_优化后.png');
 console.log(JSON.stringify(await ev("({buttons:[...document.querySelectorAll('.material-allocation-head .btn')].map(b=>b.textContent.trim()),rows:[...document.querySelectorAll('[data-allocation-id]')].map(r=>({cls:r.className,label:r.querySelector('.material-site-label')?.textContent,toggle:!!r.querySelector('.material-external-toggle')}))})")));
}finally{
 await fetch(BASE+'/api/materials/documents/'+id,{method:'DELETE',headers:{'X-Local-Token':token}}).catch(()=>{});
 if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();
}
