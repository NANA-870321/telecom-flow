// Existing Chrome9225/server only. Fixture writes are confined to IDs created here.
// Production is opt-in TEST_URL=8766, exact DB guarded, and every browser write is blocked.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767';
const PRODUCTION=BASE==='http://127.0.0.1:8766';
const PROD='D:/DSH_workspace/通信工程流程管理平台';
const EXPECTED_DB=PRODUCTION?path.join(PROD,'data/flow.sqlite3'):path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUTPUT=path.join(ROOT,'test-artifacts/resource-entry-name');
const CDP='http://127.0.0.1:9225';
const EXPECTED_BROWSER=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const prefix='RESOURCE-NAME-'+Date.now()+'-'+Math.random().toString(16).slice(2,8);
const NAME='#site-resource_entry_name',COPY='#copy-resource-entry-name';
const active=['safety','start','supervision','completion','acceptance','settlement','materials','installation','resources','archive'];
const report={status:'running',started_at:new Date().toISOString(),url:BASE,mode:PRODUCTION?'production':'fixture',expected_db:EXPECTED_DB,created_fixture_ids:[],checks:[],requests:[],business_writes:[],blocked_writes:[],external_requests:[],errors:[],interception_errors:[],expected_api_errors:[],screenshots:[]};
const created=new Set(),calls=new Map(),inFlight=new Set();
let ws,session,target,next=0,boot,failNext=false,loadCount=0;
const key=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+JSON.stringify(detail)));report.checks.push(label);console.log('PASS '+label);}
function logRequest(source,method,url,body){const row={source,method,url,...(body===undefined?{}:{body})};report.requests.push(row);if(!['GET','HEAD'].includes(method))report.business_writes.push(row);}
async function api(route,method='GET',body){
 if(!['GET','HEAD'].includes(method)){
  if(PRODUCTION)throw Error('Production Node-side writes forbidden');
  if(!(method==='POST'&&route==='/api/sites')&&!(method==='PATCH'&&created.has(route.slice('/api/sites/'.length))))throw Error('Non-owned fixture write forbidden '+route);
 }
 const url=BASE+route;logRequest('node',method,url,body);
 const response=await fetch(url,{method,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json',...(boot?.token?{'X-Local-Token':boot.token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 if(!response.ok)throw Error('API '+method+' '+route+' '+response.status+' '+await response.text());
 return response.json();
}
function validateBoot(b){if(key(b.meta?.db_path)!==key(EXPECTED_DB)||b.meta.schema_version!==5)throw Error('Exact database/schema5 guard failed '+JSON.stringify(b.meta));}
const readSite=async id=>(await api('/api/sites/'+id)).site;
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},18000);calls.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function intercept(params){
 const {requestId,request}=params;
 if(/^https?:/.test(request.url)&&new URL(request.url).origin!==BASE){report.external_requests.push({method:request.method,url:request.url,blocked:true});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}
 if(!['GET','HEAD'].includes(request.method)){
  const owned=request.method==='PATCH'&&created.has(new URL(request.url).pathname.slice('/api/sites/'.length));
  if(PRODUCTION||!owned){report.blocked_writes.push({method:request.method,url:request.url});await send('Fetch.fulfillRequest',{requestId,responseCode:405,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from(JSON.stringify({error:'Read-only or non-owned record write blocked'})).toString('base64')});return;}
  if(failNext){failNext=false;report.expected_api_errors.push({method:request.method,url:request.url,status:503});await send('Fetch.fulfillRequest',{requestId,responseCode:503,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from(JSON.stringify({error:'隔离浏览器测试：模拟资管名称保存失败'})).toString('base64')});return;}
 }
 await send('Fetch.continueRequest',{requestId});
}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label,timeout=15000){const end=Date.now()+timeout;while(Date.now()<end){if(await fn())return;await delay(65);}throw Error('Timeout '+label);}
const click=s=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw Error('Missing '+${JSON.stringify(s)});e.click();})()`);
async function input(selector,value,{composing=false,event='input'}={}){
 if(PRODUCTION)throw Error('Production form input forbidden');
 return ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing input');e.focus({preventScroll:true});e.value=${JSON.stringify(value)};e.dispatchEvent(new InputEvent(${JSON.stringify(event)},{bubbles:true,isComposing:${composing}}));})()`);
}
async function close(){await click('#site-drawer [data-action=close-site]');await wait(()=>ev("!document.querySelector('#site-drawer').open"),'closed drawer');}
async function openSite(site){
 await click('button[data-view=ledger]');
 await wait(()=>ev("!!document.querySelector('#keyword-filter')"),'ledger filters');
 await ev(`(()=>{const e=document.querySelector('#keyword-filter');e.value=${JSON.stringify(site.code||site.name)};e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
 await wait(()=>ev(`!!document.querySelector('tr[data-site-row="${site.id}"]')`),'filtered own/example station');
 await click(`tr[data-site-row="${site.id}"] [data-action=open-site]`);
 await wait(()=>ev(`document.querySelector('#site-drawer').open&&!!document.querySelector(${JSON.stringify(NAME)})`),'resource-name editor');
 await click('#drawer-page-tabs [data-section=workflow]');
 await wait(()=>ev("document.querySelector('#drawer-body').dataset.activeSection==='workflow'"),'workflow section');
}
async function reload(){const old=loadCount;await send('Page.reload',{ignoreCache:true});await wait(()=>loadCount>old,'new document');await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'reloaded UI');}
async function savedName(id,value){await wait(async()=>{const s=await readSite(id);return s.resource_entry_name===value&&s.resource_entry_name_is_default===false;},'persisted exact manual resource name');await wait(()=>ev("document.querySelector('#drawer-save-state').textContent.includes('已保存')"),'save queue idle');}
const stub=`(()=>{window.__copyProbe={mode:'success',calls:[],fallback:[]};Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText(value){const p=window.__copyProbe;p.calls.push(value);return p.mode==='success'?Promise.resolve():Promise.reject(new Error('isolated clipboard refusal'));}}});document.execCommand=function(command){const p=window.__copyProbe,e=document.activeElement;p.fallback.push({command,value:e?.value,start:e?.selectionStart,end:e?.selectionEnd});return p.mode==='fallback';};})()`;
async function copy(mode,expected,{keyboard=false}={}){
 await ev(`window.__copyProbe.mode=${JSON.stringify(mode)}`);
 const before=report.business_writes.length,probe=await ev('({calls:window.__copyProbe.calls.length,fallback:window.__copyProbe.fallback.length})');
 if(keyboard){await send('Page.bringToFront');await ev(`document.querySelector(${JSON.stringify(NAME)}).focus({preventScroll:true})`);await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});check(await ev(`document.activeElement===document.querySelector(${JSON.stringify(COPY)})`),'Tab reaches copy button from resource textarea');await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r',unmodifiedText:'\r'});await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});}else await click(COPY);
 await wait(()=>ev(`window.__copyProbe.calls.length===${probe.calls+1}`),'stub clipboard call');
 check(await ev(`window.__copyProbe.calls.at(-1)===${JSON.stringify(expected)}`),'copy uses exact current textarea value via clipboard API');
 if(mode==='success'){await wait(()=>ev("document.querySelector('#toast').textContent==='资管录入名称已复制'"),'success toast');check(await ev(`window.__copyProbe.fallback.length===${probe.fallback}`),'successful Clipboard API does not call legacy copy');}
 else{
  await wait(()=>ev(`window.__copyProbe.fallback.length===${probe.fallback+1}`),'legacy copy fallback');
  check(await ev(`(()=>{const p=window.__copyProbe.fallback.at(-1);return p.command==='copy'&&p.value===${JSON.stringify(expected)}&&p.start===0&&p.end===${expected.length};})()`),'refused Clipboard API falls back to selecting the entire current textarea');
  if(mode==='fallback')check(await ev("document.querySelector('#toast').textContent==='资管录入名称已复制'"),'legacy copy success is reported only when execCommand returns true');
  else check(await ev("document.querySelector('#toast').textContent.includes('Ctrl+C')&&!document.querySelector('#toast').textContent.includes('已复制')&&document.querySelector('#toast').classList.contains('error')"),'total copy failure offers Ctrl+C without false success');
 }
 check(report.business_writes.length===before,'copy action makes zero business writes');
}
async function shot(name,productionName){const folder=PRODUCTION?PROD:OUTPUT;await fs.mkdir(folder,{recursive:true});const file=path.join(folder,PRODUCTION?(productionName||name):name);const r=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(file,Buffer.from(r.data,'base64'));report.screenshots.push(file);}
async function layouts(){
 await ev("document.querySelector('.material-node-settings').open=true");
 for(const width of [1280,684,375]){
  await send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
  const geometry=await ev(`(()=>{const drawer=document.querySelector('#site-drawer'),field=document.querySelector(${JSON.stringify(NAME)}),button=document.querySelector(${JSON.stringify(COPY)}),card=field.closest('[data-node-editor]');const rect=e=>{const r=e.getBoundingClientRect();return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};return{page:document.documentElement.scrollWidth,viewport:innerWidth,drawer:rect(drawer),field:rect(field),button:rect(button),card:rect(card),grids:[...document.querySelectorAll('.node-editor-grid-inline')].map(g=>({id:g.closest('[data-node-editor]').dataset.nodeEditor,box:rect(g),items:[...g.querySelectorAll('[data-node-field]')].map(rect)})),main:[...document.querySelectorAll('[data-node-editor]')].slice(0,6).map(rect)};})()`);
  check(geometry.page<=width+1&&geometry.drawer.width<=width+1,'page and station drawer have no horizontal overflow at '+width);
  check([geometry.field,geometry.button].every(r=>r.left>=geometry.card.left-1&&r.right<=geometry.card.right+1&&r.width>40),'textarea and copy control stay within resource card at '+width);
  check(geometry.grids.length===10&&geometry.grids.every(g=>g.items.length===(['resources','archive'].includes(g.id)?2:(['completion','acceptance','settlement'].includes(g.id)?4:3))&&Math.max(...g.items.map(r=>r.top))-Math.min(...g.items.map(r=>r.top))<1&&g.items.every(r=>r.left>=g.box.left-1&&r.right<=g.box.right+1&&r.width>25)),'eight status/date/note and two status/note rows retain aligned non-overflow grids at '+width);
  check(geometry.main.every(r=>r.height<125),'six ordinary main cards remain below125px at '+width);
  await ev("(()=>{document.querySelector('.material-node-settings').open=false;const body=document.querySelector('#drawer-body'),node=document.querySelector('[data-node-editor=resources]');body.scrollTop+=node.getBoundingClientRect().top-body.getBoundingClientRect().top-10;})()");
  if(width===684)check(await ev("(()=>{const b=document.querySelector('#drawer-body').getBoundingClientRect();return ['resources','archive'].every(id=>{const r=document.querySelector('[data-node-editor='+id+']').getBoundingClientRect();return r.top>=b.top-1&&r.bottom<=b.bottom+1;});})()"),'684px screenshot shows complete resources09 and archive10 cards together');
  await shot('fixture-'+width+'.png',width===684?'资源录入_名称复制与修改.png':'资源录入_名称复制与修改_'+width+'.png');
  await ev("document.querySelector('.material-node-settings').open=true");
 }
 await ev("document.querySelector('.material-node-settings').open=false");
}
try{
 if(!['http://127.0.0.1:8766','http://127.0.0.1:8767'].includes(BASE))throw Error('Unexpected URL');
 await fs.mkdir(OUTPUT,{recursive:true});
 if(!PRODUCTION){try{const prior=JSON.parse(await fs.readFile(path.join(OUTPUT,'fixture.json'),'utf8'));report.previous_attempt_created_fixture_ids=[...new Set([...(prior.previous_attempt_created_fixture_ids||[]),...(prior.created_fixture_ids||[])])];}catch(error){if(error.code!=='ENOENT')throw error;}}
 boot=await api('/api/bootstrap');validateBoot(boot);
 report.bootstrap_before_sha256=digest(boot);const sourceBefore=digest({projects:boot.projects,sites:boot.sites.filter(s=>s.source_records?.length)});
 check(boot.sites.filter(s=>s.source_records?.length).length===392,'fixture/production retains all392 original sourced site records');
 let site;
 if(PRODUCTION){site=boot.sites.find(s=>s.resource_entry_name_is_default)||boot.sites[0];}
 else{
  const {site:createdSite}=await api('/api/sites','POST',{name:prefix+' 中文“工程” <b>文字</b>',code:prefix,notes:'仅此脚本创建的隔离站点'});site=createdSite;created.add(site.id);report.created_fixture_ids.push(site.id);
  site=(await api('/api/sites/'+site.id,'PATCH',{nodes:{resources:{status:'in_progress',date:'2024-05-06',due_date:'2025-06-07',note:'资管历史说明'},archive:{status:'done',date:'2024-07-08',due_date:'2025-08-09',note:'归档历史说明'},installation:{status:'in_progress',date:'2024-01-02',due_date:'2025-02-03',note:'隐藏安装单历史保留'}}})).site;
 }
 report.selected_site=site.id;
 const initial=structuredClone(site),originalName=site.name;
 const version=await fetch(CDP+'/json/version').then(r=>r.json());if(!version.webSocketDebuggerUrl.endsWith('/'+EXPECTED_BROWSER))throw Error('Dedicated Chrome browser UUID changed');report.browser=version.Browser;report.browser_uuid=EXPECTED_BROWSER;
 ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
 ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Page.loadEventFired')loadCount++;if(m.method==='Runtime.exceptionThrown')report.errors.push(m.params.exceptionDetails);if(m.method==='Network.requestWillBeSent')logRequest('browser',m.params.request.method,m.params.request.url,m.params.request.postData);if(m.method==='Fetch.requestPaused'){const p=intercept(m.params).catch(e=>report.interception_errors.push(String(e))).finally(()=>inFlight.delete(p));inFlight.add(p);}}});
 target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
 await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});await send('Page.addScriptToEvaluateOnNewDocument',{source:stub});
 await send('Emulation.setDeviceMetricsOverride',{width:1280,height:1000,deviceScaleFactor:1,mobile:false});await send('Page.bringToFront');await send('Page.navigate',{url:BASE});await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'bootstrap UI');await openSite(site);
 check(await ev(`(()=>{const e=document.querySelector(${JSON.stringify(NAME)});return e.tagName==='TEXTAREA'&&e.dataset.field==='resource_entry_name'&&e.maxLength===1000&&e.rows===2&&e.getAttribute('aria-describedby')==='resource-name-origin'&&e.value===${JSON.stringify(site.resource_entry_name)};})()`),'resource name is a labelled two-row maxlength1000 textarea with exact API value');
 check(await ev(`document.querySelector('#resource-name-origin').dataset.default===${JSON.stringify(String(site.resource_entry_name_is_default))}`),'default/manual origin label matches explicit API boolean');
 check(await ev("document.querySelectorAll('[data-node-field=status]').length===10&&document.querySelectorAll('[data-node-field=note]').length===10&&document.querySelectorAll('[data-node-field=date]').length===8&&!document.querySelector('#node-resources-date,#node-archive-date')&&[...document.querySelectorAll('[data-node-field=due_date]')].map(e=>e.dataset.node).join(',')==='completion,acceptance,settlement'"),'ten status/note fields remain; eight date fields, deadlines only on the three reporting nodes');
 check(await ev(`JSON.stringify([...document.querySelectorAll('[data-node-editor]')].map(e=>({id:e.dataset.nodeEditor,n:e.querySelector('.node-editor-name span').textContent})))===${JSON.stringify(JSON.stringify(active.map((id,i)=>({id,n:String(i+1).padStart(2,'0')}))))}`),'node order remains01..10 with materials07 installation08 resources09 archive10 and installation active');
 if(site.resource_entry_name.trim()){await copy('success',site.resource_entry_name,{keyboard:true});await copy('fallback',site.resource_entry_name);await copy('fail',site.resource_entry_name);}
 if(!PRODUCTION){
  const renamed=originalName+' 默认改名';await input('#site-name',renamed);
  check(await ev(`document.querySelector(${JSON.stringify(NAME)}).value===${JSON.stringify(renamed)}&&document.querySelector('#resource-name-origin').dataset.default==='true'`),'default resource name follows live station-name draft without persisting an override');
  await wait(async()=>{const s=await readSite(site.id);return s.name===renamed&&s.resource_entry_name===renamed&&s.resource_entry_name_is_default;},'default follows station name in storage');
  const manual='资管“独立名”\n<img src=x onerror="window.__resourceNameXSS=1"> & <b>只当文字</b>';
  await input(NAME,manual);await savedName(site.id,manual);
  check(await ev("!window.__resourceNameXSS&&!document.querySelector('.resource-entry-name img,.resource-entry-name b')&&document.querySelector('#resource-name-origin').textContent.includes('已单独设置')"),'Chinese quotes/newlines and HTML-like names remain literal safe text with manual origin');
  await copy('success',manual);await copy('fallback',manual);await copy('fail',manual);
  let current=await readSite(site.id);check(current.name===renamed&&same(current.nodes,initial.nodes)&&same(current.source_records,initial.source_records),'independent name edit does not change station name any historical node or source');
  const renamedAgain=originalName+' 手动名后站点改名';await input('#site-name',renamedAgain);await wait(async()=>(await readSite(site.id)).name===renamedAgain,'station rename after manual name');
  check(await ev(`document.querySelector(${JSON.stringify(NAME)}).value===${JSON.stringify(manual)}`),'manual resource name remains independent when station is renamed');
  await input(NAME,'快速输入甲');await input(NAME,'快速输入乙');const latest='快速最后输入，立即关闭仍保存';await input(NAME,latest);await close();await openSite(site);await wait(async()=>(await readSite(site.id)).resource_entry_name===latest,'immediate close flushes latest queued name');
  check(await ev(`document.querySelector(${JSON.stringify(NAME)}).value===${JSON.stringify(latest)}`),'immediate close/reopen retains newest input rather than stale saved value');
  await close();await reload();await openSite(site);check(await ev(`document.querySelector(${JSON.stringify(NAME)}).value===${JSON.stringify(latest)}`),'latest name survives full page refresh');
  const beforeCompose=report.business_writes.length;await ev(`document.querySelector(${JSON.stringify(NAME)}).dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}))`);await input(NAME,'中文输入法拼写中',{composing:true});await delay(850);
  check(report.business_writes.length===beforeCompose,'IME composing input does not schedule incomplete text autosave');
  const composed='中文输入法已完成';await ev(`(()=>{const e=document.querySelector(${JSON.stringify(NAME)});e.value=${JSON.stringify(composed)};e.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:${JSON.stringify(composed)}}));})()`);await savedName(site.id,composed);check(true,'compositionend saves complete Chinese name through the existing debounce queue');
  const draft='API错误后保留的资管草稿';failNext=true;await input(NAME,draft);await wait(()=>ev("document.querySelector('#drawer-save-state').textContent.includes('保存失败')"),'expected503 save error');
  check((await readSite(site.id)).resource_entry_name===composed&&await ev(`document.querySelector(${JSON.stringify(NAME)}).value===${JSON.stringify(draft)}`),'API error retains local name draft without pretending persistence');
  await copy('success',draft);await click('#drawer-retry');await savedName(site.id,draft);check(true,'retry saves the exact retained resource-name draft');
  await input(NAME,'');await close();await wait(async()=>{const s=await readSite(site.id);return s.resource_entry_name===''&&s.resource_entry_name_is_default===false;},'explicit empty name persisted');await openSite(site);
  check(await ev(`document.querySelector(${JSON.stringify(NAME)}).value===''&&document.querySelector(${JSON.stringify(COPY)}).disabled&&document.querySelector('#resource-name-origin').dataset.default==='false'`),'explicit clear remains manual empty on reopen and disables copy');
  await close();await reload();await openSite(site);check(await ev(`document.querySelector(${JSON.stringify(NAME)}).value===''&&document.querySelector(${JSON.stringify(COPY)}).disabled`),'explicit manual empty survives refresh without default backfill');
  await input(NAME,' \t\n ');await savedName(site.id,' \t\n ');check(await ev(`document.querySelector(${JSON.stringify(COPY)}).disabled`),'whitespace-only manual text also disables copy');
  const long='资管长名称“引号”<b>文字</b>，'.repeat(80).slice(0,1000);await input(NAME,long);await savedName(site.id,long);check((await readSite(site.id)).resource_entry_name.length===1000,'1000-character independent name persists exactly');
  const finalName='资管实际录入名称 · 可单独修改与复制\n中文“名称”与工程名称独立，不推导完成状态';await input(NAME,finalName);await savedName(site.id,finalName);
  current=await readSite(site.id);check(current.name===renamedAgain&&same(current.nodes,initial.nodes)&&same(current.source_records,initial.source_records)&&same(current.issues,initial.issues)&&same(current.source_labels,initial.source_labels),'all name saves retries clear and refresh preserve station name source metadata and all ten historical nodes');
  // Explicitly edit only still-visible controls and prove old dates are not cleared.
  await input('#node-resources-status','not_started',{event:'change'});await wait(async()=>(await readSite(site.id)).nodes.resources.status==='not_started','resource status remains manually editable');
  await input('#node-archive-note','归档说明仍可单独修改');await wait(async()=>(await readSite(site.id)).nodes.archive.note==='归档说明仍可单独修改','archive note remains editable');
  current=await readSite(site.id);const expectedNodes=structuredClone(initial.nodes);expectedNodes.resources.status='not_started';expectedNodes.archive.note='归档说明仍可单独修改';check(same(current.nodes,expectedNodes),'resource status/archive note edits preserve installation/resource/archive date/due_date and notes');
  await copy('success',finalName,{keyboard:true});
 }else{
  check(site.resource_entry_name_is_default?site.resource_entry_name===site.name:typeof site.resource_entry_name==='string','production effective fallback agrees with actual saved field/default flag');
  check(same(await readSite(site.id),initial),'production copy tests do not alter station or historical node data');
 }
 await layouts();await close();
 const after=await api('/api/bootstrap');validateBoot(after);report.bootstrap_after_sha256=digest(after);
 check(digest({projects:after.projects,sites:after.sites.filter(s=>s.source_records?.length)})===sourceBefore,'all392 original sourced stations and every project remain byte-equivalent through browser verification');
 if(PRODUCTION)check(report.bootstrap_after_sha256===report.bootstrap_before_sha256,'production bootstrap SHA256 is identical before and after read-only inspection');
 else check(after.sites.length===boot.sites.length+created.size,'fixture creates only the recorded unique-prefix station IDs with no duplicates');
 await Promise.all([...inFlight]);
 check(!report.blocked_writes.length,'no prohibited or non-owned business writes attempted');
 check(PRODUCTION?report.business_writes.length===0:report.business_writes.every(r=>(r.source==='node'&&r.method==='POST'&&r.url===BASE+'/api/sites')||(r.method==='PATCH'&&created.has(new URL(r.url).pathname.slice('/api/sites/'.length)))),'all business writes are '+(PRODUCTION?'absent in production':'confined to this script newly-created fixture IDs'));
 check(!report.external_requests.length,'zero external asset or API requests');check(!report.errors.length&&!report.interception_errors.length,'zero uncaught browser or interception errors');
 report.status='passed';report.verified_at=new Date().toISOString();report.business_write_count=report.business_writes.length;report.check_count=report.checks.length;
}catch(error){report.status='failed';report.verified_at=new Date().toISOString();report.failure=String(error.stack||error);if(session)await shot('failed.png').catch(()=>{});throw error;
}finally{
 await fs.mkdir(OUTPUT,{recursive:true});await fs.writeFile(path.join(OUTPUT,PRODUCTION?'production.json':'fixture.json'),JSON.stringify(report,null,2));
 console.log(JSON.stringify({status:report.status,verified_at:report.verified_at,checks:report.checks.length,created_fixture_ids:report.created_fixture_ids,business_writes:report.business_writes.length,external:report.external_requests.length,errors:report.errors.length,report:path.join(OUTPUT,PRODUCTION?'production.json':'fixture.json')},null,2));
 if(target&&ws)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});if(ws)ws.close();
}
