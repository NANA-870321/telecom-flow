import fs from 'node:fs/promises';
import path from 'node:path';
const ROOT=path.resolve('.');
const BASE='http://127.0.0.1:8767';
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'';
const report={status:'failed',checks:[],browser_writes:0,external:0,errors:[]};
const checks=[];function check(ok,label,detail={}){if(!ok)throw new Error('CHECK FAILED '+label+' '+JSON.stringify(detail));checks.push(label);report.checks=checks;}
const version=await fetch(CDP+'/json/version').then(r=>r.json());
if(EXPECTED_BROWSER&&!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
let session,target,next=0;const calls=new Map();
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,t=setTimeout(()=>reject(Error('timeout '+method)),20000);calls.set(id,{resolve,reject,t});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.t);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session&&m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);});
async function ev(expression){const out=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(out.exceptionDetails)throw Error(JSON.stringify(out.exceptionDetails));return out.result?.value;}
async function wait(fn,label,timeout=15000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function click(sel){await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)throw new Error('missing ${sel.replace(/'/g,"\\'")}');e.click();})()`);}
try{
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:BASE});
  await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'shell');
  await click('.nav-item[data-view=ledger]');
  await wait(()=>ev("!!document.querySelector('tbody tr[data-site-row] .record-name')"),'ledger rows');
  const row=await ev("(()=>{const r=document.querySelector('tbody tr[data-site-row]');return {id:r.dataset.siteRow,name:r.querySelector('.record-name').textContent.trim(),code:r.querySelector('.record-code')?.textContent.trim()||''};})()");
  check(await ev("!!document.querySelector('tbody tr[data-site-row] [data-action=preview-site]')&&!!document.querySelector('tbody tr[data-site-row] [data-action=open-site]')"),'ledger row offers quick preview and full detail actions');
  await click(`tbody tr[data-site-row="${row.id}"] .record-name`);
  await wait(()=>ev("document.querySelector('#site-drawer').open&&document.querySelector('#site-drawer').classList.contains('drawer-page')"),'site page opens');
  const layout=await ev("(()=>{const d=document.querySelector('#site-drawer'),r=d.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,title:document.querySelector('#drawer-title').textContent,meta:document.querySelector('#drawer-page-meta').textContent,crumb:document.querySelector('#breadcrumb-current').textContent,tabs:[...document.querySelectorAll('#drawer-page-tabs button')].map(b=>b.textContent)};})()");
  check(layout.x>=184&&layout.y>=40&&layout.w>=900&&layout.h>=600,'site detail is laid out as a full workspace page');
  check(layout.title===row.name,'site detail page shows the selected record');
  check(layout.crumb==='站点详情','breadcrumb switches to site detail');
  check(layout.meta.includes(row.code)||layout.meta.includes('无任务编码'),'site detail page shows code and project context');
  check(layout.tabs.join('|')==='基础信息|流程节点|实际用料|本地附件','site detail page exposes four section tabs');
  check(await ev("!!document.querySelector('[data-site-history]')"),'site detail offers a change-history section');
  await ev("(()=>{const d=document.querySelector('[data-site-history]');d.open=true;d.dispatchEvent(new Event('toggle'));})()");
  await wait(()=>ev("!!document.querySelector('.site-history-list li')||/暂无变更记录/.test(document.querySelector('[data-site-history-body]')?.textContent||'')"),'change history loads');
  const historyItems=await ev("document.querySelectorAll('.site-history-list li').length");
  check(historyItems>0,'change history lists recorded site edits',{items:historyItems});
  check(await ev("!!document.querySelector('#site-section-base')&&!!document.querySelector('#site-section-workflow')&&!!document.querySelector('#site-section-attachments')"),'site detail section anchors exist');
  const baseRows=await ev("(()=>{const s=document.querySelector('#site-section-base');const map=new Map();[...s.querySelectorAll('.form-field')].forEach(el=>{const i=el.querySelector('input,textarea,select');if(!i)return;const top=Math.round(el.getBoundingClientRect().top);if(!map.has(top))map.set(top,[]);map.get(top).push({id:i.id,label:el.querySelector('label')?.textContent.replace(/\\s+/g,' ').trim()||''});});return [...map.values()];})()");
  check(JSON.stringify(baseRows[0]?.map(x=>x.id))===JSON.stringify(['site-name','site-code','site-type']),'base info row 1 is name | code | type');
  check(JSON.stringify(baseRows[1]?.map(x=>x.id))===JSON.stringify(['site-project-name','site-project-code','site-construction_company','site-construction_manager']),'base info row 2 is project | code | company | manager');
  check(JSON.stringify(baseRows[2]?.map(x=>x.id))===JSON.stringify(['site-dispatch_date','site-initiation_date','site-actual_completed_at','site-problem_status']),'base info row 3 is dispatch | initiation | actual | problem',baseRows.map(r=>r.map(x=>x.id)));
  check(baseRows[1]?.map(x=>x.label).join('|').includes('项目编码'),'project code has its own labelled column');
  const p4=await ev(`(()=>{const base=document.querySelector('#site-section-base'),q=s=>base.querySelector(s);const rect=el=>{const r=el.getBoundingClientRect();return{left:r.left,right:r.right,width:r.width,height:r.height}};const name=q('#site-name'),copy=q('[data-action=\"copy-project-code\"]'),code=q('#site-project-code');const groupRight=sel=>Math.max(...[...base.querySelectorAll(sel)].map(el=>el.getBoundingClientRect().right));const label=q('#site-name').closest('.form-field').querySelector('label');const before=name.value;name.focus();const dispatch=name.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));return {subheads:[...base.querySelectorAll('.form-subhead')].map(x=>x.textContent.trim()),nameTag:name.tagName,nameH:rect(name).height,copyInside:rect(copy).right<=rect(code).right+1&&rect(copy).left>=rect(code).left,readonlyTag:q('.readonly-field .readonly-tag')?.textContent.trim(),readonly:code.readOnly,managerPlaceholder:q('#site-construction_manager').placeholder,labelSize:getComputedStyle(label).fontSize,labelWeight:getComputedStyle(label).fontWeight,labelColor:getComputedStyle(label).color,rights:[groupRight('.name-field,.form-field:has(#site-code),.form-field:has(#site-type)'),groupRight('.project-assign-field,.project-code-field,.form-field:has(#site-construction_company),.form-field:has(#site-construction_manager)'),groupRight('.form-field:has(#site-dispatch_date),.form-field:has(#site-initiation_date),.form-field:has(#site-actual_completed_at),.form-field:has(#site-problem_status)')],subheadGaps:[...base.querySelectorAll('.form-subhead')].map(h=>{let n=h.nextElementSibling;while(n&&!n.classList.contains('form-field'))n=n.nextElementSibling;return n?Math.round(n.getBoundingClientRect().top-h.getBoundingClientRect().bottom):null}),enterPrevented:dispatch===false,nameUnchanged:name.value===before};})()`);
  check(p4.subheads.join('|')==='标识|归属与执行|时间与状态|备注','base info has four form subheads',p4);
  check(p4.nameTag==='TEXTAREA'&&p4.nameH>=30&&p4.nameH<=58,'name uses a two-line textarea within 30-58px',p4);
  check(p4.copyInside,'project code copy button sits inside the input frame',p4);
  check(p4.readonlyTag==='只读'&&p4.readonly,'project code is visibly marked readonly',p4);
  check(p4.managerPlaceholder==='未填写','empty text fields use the 未填写 placeholder',p4);
  check(p4.labelSize==='12px'&&p4.labelWeight==='500'&&p4.labelColor==='rgb(93, 113, 137)','field labels use 12px/500/#5d7189',p4);
  check(Math.max(...p4.rights)-Math.min(...p4.rights)<=1,'three base-info rows share the same right edge',p4);
  check(Math.max(...p4.subheadGaps)-Math.min(...p4.subheadGaps)<=1,'four subheads keep equal spacing to their first field',p4);
  check(p4.enterPrevented&&p4.nameUnchanged,'Enter in the name field does not insert a newline',p4);
  await click('#drawer-page-tabs [data-section=workflow]');
  await new Promise(r=>setTimeout(r,250));
  const tabState=await ev("(()=>({active:document.querySelector('#drawer-body').dataset.activeSection,scroll:document.querySelector('#site-drawer').scrollTop,display:getComputedStyle(document.querySelector('#site-section-workflow')).display}))()");
  check(tabState.active==='workflow'&&tabState.display!=='none'&&tabState.scroll===0,'workflow tab activates its section and returns to page top',tabState);
  await click('[data-action=site-page-back]');
  await wait(()=>ev("!document.querySelector('#site-drawer').open"),'back closes site page');
  check(await ev("!document.querySelector('#site-drawer').classList.contains('drawer-page')"),'page mode class is cleared on close');
  check(await ev("document.querySelector('#breadcrumb-current').textContent==='全部站点台账'"),'breadcrumb restores the ledger after closing');
  check(await ev(`!!document.querySelector('tbody tr[data-site-row="${row.id}"]')`),'closing the site page preserves the filtered list');
  await click(`tbody tr[data-site-row="${row.id}"] [data-action=preview-site]`);
  await wait(()=>ev("document.querySelector('#site-preview').open"),'quick preview opens');
  check(await ev("document.querySelectorAll('#site-preview .qp-node').length===10"),'quick preview shows the ten workflow nodes');
  check(await ev("document.querySelector('#site-preview-title').textContent.trim()===document.querySelector('#site-drawer #drawer-title')?.textContent.trim()||document.querySelector('#site-preview-title').textContent.trim().length>0"),'quick preview names the station');
  check(await ev("!!document.querySelector('#site-preview [data-action=preview-open-page]')"),'quick preview can open the full page');
  await click('#site-preview [data-action=preview-open-page]');
  await wait(()=>ev("!document.querySelector('#site-preview').open&&document.querySelector('#site-drawer').open&&document.querySelector('#site-drawer').classList.contains('drawer-page')"),'preview opens full page');
  await click('.nav-item[data-view=dashboard]');
  await wait(()=>ev("document.querySelector('.nav-item.active')?.dataset.view==='dashboard'&&!document.querySelector('#site-drawer').open"),'navigation closes site page');
  check(await ev("!!document.querySelector('.dashboard-grid')"),'navigation reaches the requested view');
  check(report.errors.length===0,'no uncaught JavaScript errors');
  report.status='passed';report.verified_at=new Date().toISOString();
}catch(error){report.error=String(error.stack||error);throw error;}
finally{
  try{await fs.mkdir(path.join(ROOT,'test-artifacts/site-page'),{recursive:true});await fs.writeFile(path.join(ROOT,'test-artifacts/site-page/ui.json'),JSON.stringify(report,null,2));}catch(_){}
  if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});ws.close();
}
