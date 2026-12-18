import fs from 'node:fs';
const CHROME='http://127.0.0.1:9225';
const BASE='http://127.0.0.1:8767';
const name='撤销测试站-'+Date.now();
const shell=await (await fetch(BASE+'/api/shell')).json();
const headers={'Content-Type':'application/json','X-Local-Token':shell.token};
const created=await (await fetch(BASE+'/api/sites',{method:'POST',headers,body:JSON.stringify({name,type:'基站'})})).json();
const siteId=created.site.id;
async function j(p){return (await fetch(CHROME+p)).json()}
const page=(await j('/json/list')).find(t=>t.type==='page');const ws=new WebSocket(page.webSocketDebuggerUrl);await new Promise(r=>ws.onopen=r);
let id=0;const wait=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&wait.has(m.id)){const {res,rej}=wait.get(m.id);wait.delete(m.id);m.error?rej(m.error):res(m.result)}};
const send=(method,params={})=>new Promise((res,rej)=>{const i=++id;wait.set(i,{res,rej});ws.send(JSON.stringify({id:i,method,params}))});
const ev=async x=>{const r=await send('Runtime.evaluate',{expression:x,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result.value};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=12000){for(let i=0;i<ms/200;i++){const v=await fn();if(v)return v;await sleep(200)}return null}
let checks=0;const ok=(label,cond)=>{checks++;if(!cond)throw Error('FAIL '+label);console.log('PASS '+label)};
try{
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Network.setCacheDisabled',{cacheDisabled:true});await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE+'/?t='+Date.now()+'#ledger'});await sleep(1800);
  await until(()=>ev("!!document.querySelector('.site-ledger-table tbody tr')"));
  const startup=await ev(`(()=>{const e=performance.getEntriesByType('resource').filter(x=>x.name.includes('/api/'));return {bootstrap:e.filter(x=>x.name.includes('/api/bootstrap')).length,summary:e.filter(x=>x.name.includes('/api/summary')).length,rows:document.querySelectorAll('.site-ledger-table tbody tr').length}})()`);
  ok('ledger uses summary by default',startup.summary>=1&&startup.bootstrap===0&&startup.rows>0);
  const s1=await send('Page.captureScreenshot',{format:'png'});fs.writeFileSync('test-artifacts/summary-default.png',Buffer.from(s1.data,'base64'));
  await ev(`(()=>{const i=document.querySelector('#keyword-filter');i.value=${JSON.stringify(name)};i.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await until(()=>ev(`!!document.querySelector('.site-ledger-table tbody tr[data-site-row="${siteId}"]')`));
  ok('temp site row visible',!!(await ev(`document.querySelector('.site-ledger-table tbody tr[data-site-row="${siteId}"]')`)));
  await ev(`document.querySelector('tr[data-site-row="${siteId}"] .record-name')?.click()`);
  await until(()=>ev(`document.querySelector('#site-drawer')?.open&&!document.querySelector('#site-delete').hidden`));
  ok('drawer opened and delete available',await ev("document.querySelector('#site-delete').hidden===false"));
  await ev("window.confirm=()=>true");
  await ev("document.querySelector('#site-delete').click()");
  await until(()=>ev("!document.querySelector('#toast').hidden&&!!document.querySelector('.toast-action')"));
  ok('undo toast shown',await ev("!!document.querySelector('.toast-action')"));
  ok('deleted row hidden before undo',await ev(`!document.querySelector('.site-ledger-table tbody tr[data-site-row="${siteId}"]')`));
  const s2=await send('Page.captureScreenshot',{format:'png'});fs.writeFileSync('test-artifacts/delete-undo.png',Buffer.from(s2.data,'base64'));
  const stillBefore=await fetch(BASE+'/api/sites/'+siteId,{headers:{'X-Local-Token':shell.token}});
  ok('server site still exists before undo window ends',stillBefore.ok);
  await ev("document.querySelector('.toast-action').click()");
  await until(()=>ev(`!!document.querySelector('.site-ledger-table tbody tr[data-site-row="${siteId}"]')`));
  ok('undo restores row',true);
  const stillAfter=await fetch(BASE+'/api/sites/'+siteId,{headers:{'X-Local-Token':shell.token}});
  ok('undo keeps server site',stillAfter.ok);
  await ev("document.querySelector('[data-action=load-full-ledger]').click()");
  const fullOk=await until(()=>ev("[...document.querySelectorAll('.ledger-filter-field span')].some(x=>x.textContent==='工程类型')"),18000);
  ok('load full ledger restores full filters',!!fullOk);
} finally {
  await fetch(BASE+'/api/sites/'+siteId,{method:'DELETE',headers:{'X-Local-Token':shell.token}}).catch(()=>{});
  ws.close();
  console.log(JSON.stringify({checks,siteId,name}));
}
