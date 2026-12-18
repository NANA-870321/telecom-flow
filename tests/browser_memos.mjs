import fs from 'node:fs/promises';
import path from 'node:path';
const ROOT=path.resolve('.');
const BASE='http://127.0.0.1:8767';
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'';
const report={status:'failed',checks:[],browser_writes:0,external:0,errors:[]};
const checks=[];
function check(ok,label,detail={}){if(!ok)throw new Error('CHECK FAILED '+label+' '+JSON.stringify(detail));checks.push(label);report.checks=checks;}
const version=await fetch(CDP+'/json/version').then(r=>r.json());
if(EXPECTED_BROWSER&&!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();let TOKEN='';
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),20000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session&&m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);});
async function ev(expression){const out=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(out.exceptionDetails)throw Error(JSON.stringify(out.exceptionDetails));return out.result?.value;}
async function wait(fn,label,timeout=15000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function click(sel){await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)throw new Error('missing ${sel.replace(/'/g,"\\'")}');e.click();})()`);}
async function fill(sel,value){await ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)throw new Error('missing ${sel.replace(/'/g,"\\'")}');const proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;const set=Object.getOwnPropertyDescriptor(proto,'value').set;set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`);}
async function apiJson(url,options={}){return ev(`fetch(${JSON.stringify(url)},{cache:'no-store',...${JSON.stringify(options)}}).then(async r=>({status:r.status,body:await r.json().catch(()=>null)}))`);}
const stamp=Date.now();
const title='备忘测试-'+stamp;
const oldText='第一版正文：光缆接头检查。';
const newText='第二版正文：已复核并补充现场照片。';
const imagePath=path.join(ROOT,'test-artifacts','memo-test.png');
await fs.writeFile(imagePath,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n0sAAAAASUVORK5CYII=','base64'));
try{
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('DOM.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});
  await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length>=13"),'shell');
  const boot=await ev("fetch('/api/bootstrap',{cache:'no-store'}).then(r=>r.json())");TOKEN=boot.token;
  // clean previous automated memos
  for(const trashFlag of [0,1]){
    const existing=await ev(`fetch('/api/memos?status=all&trash=${trashFlag}&q=${encodeURIComponent('备忘测试-')}',{headers:{'X-Local-Token':${JSON.stringify(boot.token)}}}).then(r=>r.json())`);
    for(const memo of existing.memos||[]){
      await ev(`fetch('/api/memos/${encodeURIComponent(memo.id)}?permanent=1',{method:'DELETE',headers:{'X-Local-Token':${JSON.stringify(boot.token)}}}).then(r=>r.json())`);
    }
  }
  await ev("document.querySelector('.nav-item[data-view=memos]').click()");
  await wait(()=>ev("!!document.querySelector('.memo-root')"),'memo page');
  check(await ev("document.querySelector('.page-title-group h1')?.textContent==='备忘记录'"),'memo page renders its own title');
  check(await ev("document.querySelectorAll('.memo-filter-chips .memo-chip').length===4"),'memo filters expose four status choices');
  check(await ev("document.querySelector('[data-memo-action=new]')!==null"),'memo page exposes create action');
  await click('[data-memo-action="new"]');
  await wait(()=>ev("!!document.querySelector('#memo-title')"),'memo editor');
  check(await ev("document.querySelector('.memo-savebar span')?.textContent==='尚未保存'"),'new memo starts unsaved');
  check(await ev("document.querySelector('.memo-summary-card dd:last-child')?.textContent==='—'"),'new memo has no saved version yet');
  await fill('#memo-title',title);
  await fill('#memo-tags','现场，复核');
  await fill('#memo-review',new Date(Date.now()+2*86400000).toISOString().slice(0,10));
  await click('[data-memo-action="add-block"][data-kind="text"]');
  await wait(()=>ev("!!document.querySelector('[data-memo-block-text]')"),'text block');
  await fill('[data-memo-block-text]',oldText);
  await click('[data-memo-action="add-block"][data-kind="table"]');
  await wait(()=>ev("!!document.querySelector('.memo-table')"),'table block');
  // Excel-style TSV paste expands to two rows.
  await ev(`(()=>{const cell=document.querySelector('[data-memo-cell="1:0:0"]');const dt=new DataTransfer();dt.setData('text/plain','名称\\t数量\\n光缆\\t12');cell.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt}));})()`);
  await wait(()=>ev("document.querySelectorAll('.memo-table tbody tr').length===2"),'pasted table rows');
  check(await ev("document.querySelector('[data-memo-cell=\"1:1:0\"]')?.value==='光缆'"),'pasting TSV fills first pasted cell');
  await click('.memo-savebar [data-memo-action="save"]');
  await wait(()=>ev(`document.querySelector('.memo-editor-head h1')?.textContent===${JSON.stringify(title)}`),'saved memo editor');
  await wait(()=>ev("document.querySelector('.memo-savebar span')?.textContent==='所有修改已保存'"),'saved state');
  check(await ev("document.querySelector('.memo-summary-card dd:last-child')?.textContent==='1 个已保存版本'"),'first save creates version one');
  const saved=await ev(`fetch('/api/memos?status=all&q=${encodeURIComponent(title)}',{headers:{'X-Local-Token':${JSON.stringify(boot.token)}}}).then(r=>r.json())`);
  check(saved.memos?.length===1,'saved memo is searchable by title');
  check(saved.memos[0].blocks.some(b=>b.type==='table'&&b.rows.length===2),'saved table keeps pasted rows');
  await click('[data-memo-action="back"]');
  await wait(()=>ev("!!document.querySelector('.memo-row')"),'memo list after save');
  await fill('#memo-search','备忘测试-');
  await wait(()=>ev(`[...document.querySelectorAll('.memo-row-title')].some(e=>e.textContent===${JSON.stringify(title)})`),'memo search result');
  check(await ev("document.querySelector('.memo-row').textContent.includes('待跟进')"),'default memo status is pending');
  check(await ev("document.querySelector('.memo-row').textContent.includes('天后回顾')"),'review badge shows upcoming reminder');
  check(await ev("[...document.querySelectorAll('.memo-list-head span')].map(e=>e.textContent).join('|')==='备忘内容|时间|状态'"),'memo list exposes a time column');
  check(await ev("/^\\d{4}-\\d{2}-\\d{2}$/.test(document.querySelector('.memo-row-date')?.textContent||'')"),'memo row shows its memo date in the time column');
  await click('.memo-row [data-memo-action="open"]');
  await wait(()=>ev("!!document.querySelector('#memo-title')"),'reopen memo');
  // Upload an image from disk through the real file input.
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n0sAAAAASUVORK5CYII=';
  await ev(`(()=>{const b=atob('${png}');const u=new Uint8Array(b.length);for(let i=0;i<b.length;i++)u[i]=b.charCodeAt(i);const dt=new DataTransfer();dt.items.add(new File([u],'memo-test.png',{type:'image/png'}));const input=document.querySelector('#memo-image-file');if(!input)throw new Error('memo image input is missing');input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));return input.files.length;})()`);
  await wait(()=>ev("document.querySelector('.memo-image img')?.complete===true&&document.querySelector('.memo-image img')?.naturalWidth>0"),'uploaded memo image');
  check(await ev("document.querySelector('.memo-image img')?.naturalWidth>0"),'memo image loads from local asset');
  await fill('[data-memo-caption]','现场照片说明');
  await click('.memo-savebar [data-memo-action="save"]');
  await wait(()=>ev("document.querySelector('.memo-savebar span')?.textContent==='所有修改已保存'"),'image saved');
  // Edit text and save a second version.
  await fill('[data-memo-block-text]',newText);
  await click('.memo-savebar [data-memo-action="save"]');
  await wait(()=>ev("document.querySelector('.memo-savebar span')?.textContent==='所有修改已保存'"),'second save');
  check(await ev("parseInt(document.querySelector('.memo-summary-card dd:last-child')?.textContent||'0',10)>=2"),'saving changes keeps historical versions');
  await click('[data-memo-action="history"]');
  await wait(()=>ev("!!document.querySelector('.memo-history')"),'history panel');
  check(await ev("document.querySelectorAll('.memo-history li').length>=1"),'history lists saved versions');
  await click('.memo-history [data-memo-action="view-version"]');
  await wait(()=>ev("!!document.querySelector('#memo-version-dialog[open]')"),'version dialog');
  check(await ev("document.querySelector('#memo-version-dialog .memo-readonly-text')?.textContent.includes('第一版正文')"),'version dialog shows previous text');
  await click('#memo-version-dialog [data-memo-version="close"]');
  await wait(()=>ev("!document.querySelector('#memo-version-dialog[open]')"),'version dialog closed');
  // Recycle bin, restore, then permanent delete.
  await ev("window.confirm=()=>true");
  await click('[data-memo-action="delete"]');
  await wait(()=>ev("!document.querySelector('.memo-editor-grid')&&!!document.querySelector('.memo-panel')"),'list after delete');
  await click('[data-memo-action="trash"]');
  await wait(()=>ev("!!document.querySelector('.memo-trash-button.is-active')"),'trash open');
  await wait(()=>ev(`[...document.querySelectorAll('.memo-row')].some(r=>r.textContent.includes(${JSON.stringify(title)})&&r.querySelector('[data-memo-action=restore]'))`),'deleted memo appears in recycle bin');
  check(await ev(`[...document.querySelectorAll('.memo-row')].some(r=>r.textContent.includes(${JSON.stringify(title)})&&r.querySelector('[data-memo-action=restore]'))`),'only the test memo is restorable');
  await ev(`(()=>{const row=[...document.querySelectorAll('.memo-row')].find(r=>r.textContent.includes(${JSON.stringify(title)}));row.querySelector('[data-memo-action=restore]').click();})()`);
  await wait(()=>ev("document.querySelectorAll('.memo-row').length===0"),'restored memo leaves recycle bin');
  await click('[data-memo-action="trash"]');
  await wait(()=>ev(`[...document.querySelectorAll('.memo-row')].some(r=>r.textContent.includes(${JSON.stringify(title)})&&r.querySelector('[data-memo-action=open]'))`),'memo restored to normal list');
  await ev(`(()=>{const row=[...document.querySelectorAll('.memo-row')].find(r=>r.textContent.includes(${JSON.stringify(title)}));row.querySelector('[data-memo-action=open]').click();})()`);
  await wait(()=>ev(`document.querySelector('.memo-editor-head h1')?.textContent===${JSON.stringify(title)}`),'reopened restored memo');
  await click('[data-memo-action="delete"]');
  await wait(()=>ev(`!document.querySelector('.memo-editor-grid')`),'deleted again');
  await click('[data-memo-action="trash"]');
  await wait(()=>ev(`[...document.querySelectorAll('.memo-row')].some(r=>r.textContent.includes(${JSON.stringify(title)})&&r.querySelector('[data-memo-action=purge]'))`),'trash again');
  await ev(`(()=>{const row=[...document.querySelectorAll('.memo-row')].find(r=>r.textContent.includes(${JSON.stringify(title)}));row.querySelector('[data-memo-action=purge]').click();})()`);
  await wait(()=>ev("!document.querySelector('.memo-row')"),'permanent delete');
  check(await ev("document.querySelector('.memo-empty')?.textContent.includes('回收站是空的')"),'permanent delete empties recycle bin');
  report.status='passed';
}catch(e){report.error=e.stack||String(e);}finally{
  try{
    if(session){
      const boot=await ev("fetch('/api/bootstrap',{cache:'no-store'}).then(r=>r.json())").catch(()=>null);
      if(boot?.token){
        for(const trashFlag of [0,1]){
          const all=await ev(`fetch('/api/memos?status=all&trash=${trashFlag}&q=${encodeURIComponent('备忘测试-')}',{headers:{'X-Local-Token':${JSON.stringify(boot.token)}}}).then(r=>r.json())`).catch(()=>null);
          for(const memo of all?.memos||[]){await ev(`fetch('/api/memos/${encodeURIComponent(memo.id)}?permanent=1',{method:'DELETE',headers:{'X-Local-Token':${JSON.stringify(boot.token)}}}).then(r=>r.json())`).catch(()=>null);}
        }
      }
    }
  }catch(_){}
  await fs.mkdir(path.join(ROOT,'test-artifacts','memos'),{recursive:true});
  await fs.writeFile(path.join(ROOT,'test-artifacts','memos','ui.json'),JSON.stringify(report,null,2));
  if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});
  ws.close();
}
if(report.status!=='passed'){console.error(report.error||'FAILED');process.exit(1);}
console.log(`PASSED: ${checks.length} checks, ${report.browser_writes} writes, ${report.errors.length} errors`);
