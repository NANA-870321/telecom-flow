// Fixture-only check: dashboard drag/resize layout and multi-select facets.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
if(BASE!=='http://127.0.0.1:8767')throw Error('Refusing non-fixture URL');
const EXPECTED_DB=path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUT=path.join(ROOT,'test-artifacts/dashboard-layout');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const report={status:'running',started_at:new Date().toISOString(),url:BASE,checks:[],browser_writes:[],external_requests:[],errors:[]};
let ws,session,target,next=0,boot;
const calls=new Map(),inFlight=new Set();
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
async function api(route,method='GET',body){
  const response=await fetch(BASE+route,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();let data=null;try{data=JSON.parse(text);}catch(_){}
  if(!response.ok)throw Object.assign(Error('API '+method+' '+route+' '+response.status+' '+text),{status:response.status});
  return data;
}
function validateBoot(b){if(key(b.meta?.db_path)!==key(EXPECTED_DB)||b.meta.schema_version!==5)throw Error('Exact fixture database/schema5 guard failed');}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},20000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timeout '+label);}
async function intercept(params){const {requestId,request}=params;const url=request.url;try{if(/^https?:/.test(url)&&new URL(url).origin!==BASE){report.external_requests.push({method:request.method,url});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}if(!['GET','HEAD'].includes(request.method))report.browser_writes.push({method:request.method,url});await send('Fetch.continueRequest',{requestId});}catch(error){report.errors.push(String(error));await send('Fetch.failRequest',{requestId,errorReason:'Failed'}).catch(()=>{});}}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
try{
  await fs.mkdir(OUT,{recursive:true});
  boot=await api('/api/bootstrap');validateBoot(boot);
  const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');
  ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
  target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
  await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});
  await wait(()=>ev("!!document.querySelector('button[data-view=dashboard]')"),'shell');
  await ev("localStorage.removeItem('telecom.dashboard.v1');localStorage.removeItem('telecom.dashboard.filters.v1');document.querySelector('button[data-view=dashboard]').click()");
  await wait(()=>ev("document.querySelectorAll('[data-dashboard-chart]').length===3"),'charts');
  const initial=await ev("(()=>{const c=document.querySelector('[data-dashboard-chart]');const h=c.querySelector('.dash-chart-head');const r=h.getBoundingClientRect();return {id:c.dataset.dashboardChart,x:c.dataset.chartX,y:c.dataset.chartY,rect:{x:r.left+r.width/2,y:r.top+r.height/2},left:c.getBoundingClientRect().left};})()");
  await ev(`(()=>{const h=document.querySelector('[data-dashboard-chart=${initial.id}] .dash-chart-head');const target=document.querySelectorAll('[data-dashboard-chart]')[2].getBoundingClientRect();h.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:2,clientX:${initial.rect.x},clientY:${initial.rect.y}}));document.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerId:2,clientX:${initial.rect.x}+20,clientY:${initial.rect.y}+420}));document.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:2,clientX:${initial.rect.x}+20,clientY:${initial.rect.y}+420}));})()`);
  await wait(()=>ev(`(()=>{const c=document.querySelector('[data-dashboard-chart=${initial.id}]');return Number(c.dataset.chartY)>0;})()`),'chart moved');
  const moved=await ev(`(()=>{const c=document.querySelector('[data-dashboard-chart=${initial.id}]');return {x:Number(c.dataset.chartX),y:Number(c.dataset.chartY),left:c.getBoundingClientRect().left};})()`);
  check(moved.y>0||moved.x!==Number(initial.x),'dragging a chart header moves it freely on the canvas',{initial,moved});
  const savedAfterMove=await ev("JSON.parse(localStorage.getItem('telecom.dashboard.v1'))");
  check(savedAfterMove.some(chart=>chart.id===initial.id&&Number(chart.y)>0),'free chart position is persisted');
  const handleRect=await ev("(()=>{const h=document.querySelector('[data-dashboard-chart] .dash-resize');const r=h.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()");
  await ev(`(()=>{const h=document.querySelector('[data-dashboard-chart] .dash-resize');h.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:1,clientX:${handleRect.x},clientY:${handleRect.y}}));document.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerId:1,clientX:${handleRect.x+420},clientY:${handleRect.y+180}}));document.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:1,clientX:${handleRect.x+420},clientY:${handleRect.y+180}}));})()`);
  await wait(()=>ev("Number(document.querySelector('[data-dashboard-chart]').dataset.chartWidth)>=2"),'chart resized');
  const grown=await ev(`(()=>{const c=document.querySelector('[data-dashboard-chart=${initial.id}]');const b=c.querySelector('.dash-chart-body');return {w:Number(c.dataset.chartWidth),h:Number(c.dataset.chartHeight),scale:Number(b.dataset.chartScale)};})()`);
  check(grown.scale>1.05,'chart content scales up when the card is enlarged',grown);
  const shrinkRect=await ev(`(()=>{const h=document.querySelector('[data-dashboard-chart=${initial.id}] .dash-resize');const r=h.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  await ev(`(()=>{const h=document.querySelector('[data-dashboard-chart=${initial.id}] .dash-resize');h.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:3,clientX:${shrinkRect.x},clientY:${shrinkRect.y}}));document.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,pointerId:3,clientX:${shrinkRect.x-360},clientY:${shrinkRect.y-140}}));document.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:3,clientX:${shrinkRect.x-360},clientY:${shrinkRect.y-140}}));})()`);
  await wait(()=>ev(`Number(document.querySelector('[data-dashboard-chart=${initial.id}]').dataset.chartWidth)<${grown.w}`),'chart shrunk');
  const shrunk=await ev(`(()=>{const c=document.querySelector('[data-dashboard-chart=${initial.id}]');const b=c.querySelector('.dash-chart-body');return {w:Number(c.dataset.chartWidth),h:Number(c.dataset.chartHeight),scale:Number(b.dataset.chartScale)};})()`);
  check(shrunk.scale<grown.scale-0.05,'chart content scales down when the card is reduced',{grown,shrunk});
  const saved=await ev("JSON.parse(localStorage.getItem('telecom.dashboard.v1'))");
  check(saved.some(chart=>Number(chart.w)>=2&&Number(chart.h)>=240),'resize is persisted with width and height');
  await send('Page.reload');await new Promise(r=>setTimeout(r,800));await wait(()=>ev("document.querySelectorAll('[data-dashboard-chart]').length===3"),'reloaded dashboard');
  check(await ev("Number(document.querySelector('[data-dashboard-chart]').dataset.chartWidth)>=2"),'resized chart survives reload');
  check(await ev("!document.querySelector('#slicer-type')&&!document.querySelector('.dashboard-slicer')"),'global slicer is removed');
  await click('[data-dashboard-chart] [data-action=edit-dashboard-chart]');
  await wait(()=>ev("document.querySelector('#dashboard-chart-dialog').open"),'chart filter dialog');
  await ev("(()=>{const sel=document.querySelector('#dash-background');if(!sel)throw new Error('missing dash-background');sel.value='blue';sel.dispatchEvent(new Event('change',{bubbles:true}));})()");
  check(await ev("document.querySelector('#dash-preview').dataset.chartBg==='1'"),'chart background updates the live preview');
  await ev("document.querySelector('#dash-type-trigger').click()");
  await wait(()=>ev("!document.querySelector('#dash-type-options').hidden"),'chart type options');
  await ev("document.querySelector('[data-chart-multi-action=clear][data-chart-multi=type]').click()");
  await new Promise(r=>setTimeout(r,250));
  await ev("(()=>{const boxes=[...document.querySelectorAll('#dash-type-options input')];boxes[0].click();boxes[1].click();})()");
  await wait(()=>ev("document.querySelectorAll('#dash-type-options input:checked').length===2"),'chart type two selected');
  check(await ev("document.querySelector('#dash-type-trigger').textContent.includes('2 个')"),'per-chart type filter shows two selected types');
  await click('[data-action=save-dashboard-chart]');
  await wait(()=>ev("!document.querySelector('#dashboard-chart-dialog').open"),'chart filter saved');
  const bg=await ev(`(()=>{const c=document.querySelector('[data-dashboard-chart=${initial.id}]');const stored=JSON.parse(localStorage.getItem('telecom.dashboard.v1')).find(chart=>chart.id===${JSON.stringify(initial.id)});return {attr:c.dataset.chartBg,bg:getComputedStyle(c).backgroundColor,stored:stored&&stored.options&&stored.options.background};})()`);
  check(bg.attr==='1'&&bg.bg==='rgb(231, 242, 251)'&&bg.stored==='blue','chart background is saved on the chart card',bg);
  await click('button[data-view=ledger]');await wait(()=>ev("!!document.querySelector('.site-ledger-table')"),'ledger');
  await ev("document.querySelector('#type-filter-trigger').click()");
  await wait(()=>ev("!document.querySelector('[data-multi-kind=ledger-type] .multi-menu').hidden"),'ledger type menu');
  const firstType=await ev("document.querySelector('[data-multi-kind=ledger-type] .multi-menu input').dataset.multiValue");
  await ev("(()=>{document.querySelector('[data-multi-kind=ledger-type] .multi-menu input').click();})()");
  await wait(()=>ev("document.querySelectorAll('[data-multi-kind=ledger-type] .multi-menu input:checked').length===1"),'ledger type selected');
  check(await ev("document.querySelector('#type-filter-trigger').textContent.includes('1 项类型')"),'ledger type trigger reflects the selection');
  check(await ev(`(()=>{const wanted=${JSON.stringify(firstType)};return [...document.querySelectorAll('.site-ledger-table tbody tr')].every(row=>!row.querySelector('[data-testid=site-engineering-type]')||'type:'+row.querySelector('[data-testid=site-engineering-type]').textContent.trim()===wanted||(wanted==='type:'&&row.querySelector('[data-testid=site-engineering-type]').textContent.trim()==='未填写'));})()`),'ledger rows match the selected type');
  await ev("document.querySelector('#company-filter-trigger').click()");
  await wait(()=>ev("!document.querySelector('[data-multi-kind=ledger-company] .multi-menu').hidden"),'ledger company menu');
  check(await ev("document.querySelectorAll('[data-multi-kind=ledger-company] .multi-menu input').length>0"),'ledger company offers multi-select options');
  await ev(`(()=>{const charts=JSON.parse(localStorage.getItem('telecom.dashboard.v1'));charts.push({id:'layout-number-test',title:'数字卡缩放检查',type:'number',metric:'node',x:0,y:1000,w:4,h:240,filters:{project:'all',node:'start',nodeState:'pending'},options:{background:'default'}});localStorage.setItem('telecom.dashboard.v1',JSON.stringify(charts));})()`);
  await send('Page.reload');await new Promise(r=>setTimeout(r,800));await wait(()=>ev("!!document.querySelector('button[data-view=dashboard]')"),'reloaded shell');await ev("document.querySelector('button[data-view=dashboard]').click()");await wait(()=>ev("document.querySelectorAll('[data-dashboard-chart]').length===4"),'number chart reloaded');
  const num=await ev(`(()=>{const c=document.querySelector('[data-chart-type=number]');if(!c)throw new Error('missing number card');const b=c.querySelector('.dash-chart-body');const s=c.querySelector('.dash-number strong');const r=s.getBoundingClientRect();return {scale:Number(b.dataset.chartScale),overflow:getComputedStyle(b).overflow,numberHeight:r.height,h:c.getBoundingClientRect().height};})()`);
  check(num.scale>=0.72&&num.numberHeight>=36,'number card keeps its number readable in a short card',num);
  check(num.overflow==='hidden','number card does not show internal scrollbars',num);
  const chartBodies=await ev("(()=>[...document.querySelectorAll('.dash-chart-body')].map(b=>({overflow:getComputedStyle(b).overflowY,scroll:b.scrollHeight,client:b.clientHeight})))()");
  check(chartBodies.every(b=>b.overflow==='hidden'&&b.scroll<=b.client+1),'chart bodies fit their cards without internal scrollbars',chartBodies);
  check(report.external_requests.length===0,'zero external requests');
  check(report.errors.length===0,'no uncaught JavaScript exceptions');
  report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;
}catch(error){
  report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);throw error;
}finally{
  await fs.mkdir(OUT,{recursive:true});await fs.writeFile(path.join(OUT,'ui.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify({status:report.status,checks:report.checks.length,browser_writes:report.browser_writes.length,external:report.external_requests.length,errors:report.errors.length},null,2));
  if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...inFlight]);if(ws)ws.close();
}
