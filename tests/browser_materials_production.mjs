// Read-only smoke on the exact installed URL. No test records, form changes or business writes.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const base='http://127.0.0.1:8766';const prod='D:/DSH_workspace/通信工程流程管理平台';
const boot=await fetch(base+'/api/bootstrap').then(r=>r.json());
const material=await fetch(base+'/api/materials/bootstrap').then(r=>r.json());
if(!boot.meta.db_path.includes('通信工程流程管理平台')||String(boot.meta.schema_version)!=='5')throw new Error('Wrong production DB');
const version=await fetch('http://127.0.0.1:9225/json/version').then(r=>r.json());
const ws=new WebSocket(version.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
let session,targetId,next=0;const calls=new Map(),errors=[],requests=[],checks=[];
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next;const timeout=setTimeout(()=>reject(new Error('CDP timeout '+method)),12000);calls.set(id,{resolve,reject,timeout});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});}
ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timeout);calls.delete(m.id);m.error?c.reject(new Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails);if(m.method==='Network.requestWillBeSent')requests.push({url:m.params.request.url,method:m.params.request.method});}});
async function evaluate(expression){const out=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(out.exceptionDetails)throw new Error(JSON.stringify(out.exceptionDetails));return out.result?.value;}
async function waitFor(predicate,label){const end=Date.now()+10000;while(Date.now()<end){if(await predicate())return;await new Promise(r=>setTimeout(r,80));}throw new Error('Timeout '+label);}
const click=s=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)throw new Error('Missing '+${JSON.stringify(s)});e.click();})()`);
const input=(s,v,event='input')=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(s)});e.value=${JSON.stringify(v)};e.dispatchEvent(new Event(${JSON.stringify(event)},{bubbles:true}));})()`);
function check(ok,label){if(!ok)throw new Error('CHECK FAILED '+label);checks.push(label);console.log('PASS '+label);}
async function screenshot(name){const image=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(path.join(prod,name),Buffer.from(image.data,'base64'));}
try{
 targetId=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId,flatten:true},null)).sessionId;
 await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:base});await waitFor(()=>evaluate("!!document.querySelector('button[data-view=materials]')"),'new navigation');await click('button[data-view=materials]');await waitFor(()=>evaluate(`document.querySelectorAll('[data-material-document]').length===${material.documents.length}`),'real imported candidates');
 const expectedReview=material.documents.filter(d=>d.status==='needs_review').length;
 const expectedPhysical=material.documents.filter(d=>d.status==='received'&&d.mode==='physical').length;
 const expectedWriteoff=material.documents.filter(d=>d.status==='received'&&d.mode==='writeoff').length;
 check(await evaluate(`document.querySelector('[data-testid=materials-count-total] .stat-value').textContent.startsWith('${material.documents.length}')`),'production page displays all candidate documents');
 check(await evaluate(`document.querySelector('[data-testid=materials-count-review] .stat-value').textContent.startsWith('${expectedReview}')`),'待核对卡片等于当前仍未核对的单据数（'+expectedReview+'）');
 check(await evaluate(`document.querySelector('[data-testid=materials-count-physical] .stat-value').textContent.startsWith('${expectedPhysical}')&&document.querySelector('[data-testid=materials-count-writeoff] .stat-value').textContent.startsWith('${expectedWriteoff}')`),'已领用/已冲销卡片与已按领料单确认的数量一致（'+expectedPhysical+'/'+expectedWriteoff+'）');
 check(await evaluate("document.querySelector('[data-testid=materials-import]').disabled"),'already-imported source cannot be duplicated through import button');
 check(await evaluate("!!document.querySelector('[data-testid=materials-import-documents]')"),'material page exposes the requisition document import entry');
 await evaluate("document.querySelector('[data-testid=materials-import-documents]').click()");
 check(await evaluate("document.querySelector('#material-import-dialog').open"),'requisition import dialog opens');
 check(await evaluate("document.querySelector('[data-testid=material-import-template-link]')?.getAttribute('href')==='/api/materials/import-template'"),'dialog links the requisition Excel template download');
 await evaluate("document.querySelector('#material-import-dialog').close()");

 await screenshot('物资申领页面.png');
 const chosen=material.documents.find(d=>d.number==='SL-SD-20251020617');check(!!chosen&&chosen.lines.length===3,'real one-number multiple-material source record preserved');
 await input('#material-search',chosen.number);check(await evaluate("document.querySelectorAll('[data-material-document]').length")===1,'real source number can be located by search');
 await click(`[data-material-document="${chosen.id}"] [data-material-action=open]`);await waitFor(()=>evaluate("document.querySelector('#material-drawer').open"),'source candidate editor');
 check(await evaluate("document.querySelectorAll('[data-testid=material-line]').length")===3,'installed editor displays three material lines for same document');
 check(await evaluate("[...document.querySelectorAll('[data-line-field=unit]')].every(e=>e.value==='KM')"),'real cable records display KM consistently');
 check(await evaluate(`document.querySelector('#material-status').value===${JSON.stringify(chosen.status)}`),'editor shows the persisted status without silently changing it');
 await screenshot('物资单据_基础信息紧凑.png');
 await evaluate("document.querySelector('#material-lines').scrollIntoView({block:'start'})");await screenshot('物资单据明细.png');
 await click('#material-source details summary');check(await evaluate("document.querySelector('#material-source pre').textContent.includes('Sheet1')"),'raw sheet/row evidence is readable within installed document');
 await click('#material-drawer [data-material-action=close]');
 const allocated=material.documents.find(d=>d.lines.some(l=>l.allocations.some(a=>a.site_id))&&d.status==='needs_review')||material.documents.find(d=>d.lines.some(l=>l.allocations.some(a=>a.site_id)));
 await input('#material-search',allocated.number||'');await click(`[data-material-document="${allocated.id}"] [data-material-action=open]`);await waitFor(()=>evaluate("document.querySelector('#material-drawer').open"),'allocated candidate');
 for(let attempt=0;attempt<3;attempt++){await click('#material-drawer [data-material-action=edit-allocation-site]:not([disabled])');try{await waitFor(()=>evaluate("document.querySelector('#site-drawer').open"),'existing station from source allocation',5000);break;}catch(error){if(attempt===2)throw error;}}
 await waitFor(()=>evaluate("document.querySelector('[data-site-material-body]').textContent.length>0&&!document.querySelector('[data-site-material-body]').textContent.includes('正在读取')"),'site quantities loaded');
 check(await evaluate("document.querySelector('[data-testid=site-materials]').textContent.includes('物资流程节点仍需手动设置')"),'installed site detail exposes material records with manual workflow boundary');
 if(allocated.status==='needs_review'){check(await evaluate(`document.querySelector('[data-site-material-body] [data-document="${allocated.id}"] .site-material-status')?.textContent.trim()==='待核对'`),'unconfirmed source allocation still shows as needs-review at the site');}
 else {check(await evaluate("document.querySelectorAll('[data-testid=site-material-document-row]').length>0"),'confirmed issue still shows its persisted allocation to the site');}
 await click('#site-drawer [data-action=close-site]');await click('#material-drawer [data-material-action=close]');await input('#material-search','');
 const expected=material.documents.filter(d=>d.channel==='pms').length;await input('#material-channel-filter','pms','change');check(await evaluate("document.querySelectorAll('[data-material-document]').length")===expected,'installed PMS channel filter agrees with persisted documents');await input('#material-channel-filter','all','change');
 await send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});check(await evaluate('document.documentElement.scrollWidth<=window.innerWidth+1'),'installed page fits1280 viewport');await screenshot('物资申领页面_1280.png');
 const writes=requests.filter(r=>!['GET','HEAD'].includes(r.method));const external=requests.filter(r=>/^https?:/.test(r.url)&&!r.url.startsWith(base+'/')&&r.url!==base);
 check(writes.length===0,'production smoke made zero business write requests');check(external.length===0,'installed page has no external asset requests');check(errors.length===0,'installed page has no uncaught JavaScript exceptions');
 const report={status:'passed',verified_at:new Date().toISOString(),url:base,database:boot.meta.db_path,checks,candidate_documents:173,original_site_count:boot.sites.length,business_writes:writes,external_requests:external,uncaught_exceptions:errors};
 await fs.writeFile(path.join(root,'test-artifacts/materials-production-ui-validation.json'),JSON.stringify(report,null,2));await fs.writeFile(path.join(prod,'物资界面验证.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
}finally{if(targetId)await send('Target.closeTarget',{targetId},null).catch(()=>{});ws.close();}
