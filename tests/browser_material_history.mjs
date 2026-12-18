import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const base=process.env.TEST_URL||'http://127.0.0.1:8767';
if(!['http://127.0.0.1:8767','http://127.0.0.1:8766'].includes(base))throw new Error('Unexpected target');
const source=await fetch(base+'/api/materials/history').then(r=>r.json());
const bySheet=Object.groupBy(source.rows,row=>row.sheet);
const info=await fetch('http://127.0.0.1:9225/json/version').then(r=>r.json());
const ws=new WebSocket(info.webSocketDebuggerUrl);await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
let session,targetId,next=0,failNext=base.endsWith('8767');const calls=new Map(),checks=[],errors=[],requests=[];
const send=(method,params={},sid=session)=>new Promise((resolve,reject)=>{const id=++next;const timeout=setTimeout(()=>reject(new Error('CDP timeout '+method)),12000);calls.set(id,{resolve,reject,timeout});ws.send(JSON.stringify({id,method,params,...(sid?{sessionId:sid}:{})}));});
ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timeout);calls.delete(m.id);m.error?c.reject(new Error(JSON.stringify(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails);if(m.method==='Network.requestWillBeSent')requests.push({url:m.params.request.url,method:m.params.request.method});if(m.method==='Fetch.requestPaused'){const fail=failNext;failNext=false;void send(fail?'Fetch.fulfillRequest':'Fetch.continueRequest',fail?{requestId:m.params.requestId,responseCode:503,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from('{"error":"E2E来源读取失败"}').toString('base64')}:{requestId:m.params.requestId});}}});
async function evaluate(expression){const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw new Error(JSON.stringify(r.exceptionDetails));return r.result?.value;}
async function waitFor(predicate,label){const end=Date.now()+10000;while(Date.now()<end){if(await predicate())return;await new Promise(r=>setTimeout(r,80));}throw new Error('Timeout '+label);}
const click=s=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(s)});if(!el)throw new Error('Missing '+${JSON.stringify(s)});el.focus({preventScroll:true});el.click()})()`);
function check(ok,label){if(!ok)throw new Error('CHECK FAILED '+label);checks.push(label);console.log('PASS '+label);}
try{
 targetId=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId,flatten:true},null)).sessionId;
 await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:base});await waitFor(()=>evaluate("!!document.querySelector('button[data-view=materials]')"),'nav');await click('button[data-view=materials]');await waitFor(()=>evaluate("!!document.querySelector('[data-testid=materials-history]')"),'source history entry');
 if(base.endsWith('8767'))await send('Fetch.enable',{patterns:[{urlPattern:'*/api/materials/history',requestStage:'Request'}]});
 await click('[data-testid=materials-history]');await waitFor(()=>evaluate("document.querySelector('#material-history-dialog').open"),'read-only viewer');
 if(base.endsWith('8767')){await waitFor(()=>evaluate("!!document.querySelector('[data-testid=material-history-retry]')"),'retry after failed GET');check(await evaluate("document.querySelector('[data-testid=material-history-body]').textContent.includes('E2E来源读取失败')"),'history load failures are visible, not treated as empty data');await click('[data-testid=material-history-retry]');}
 await waitFor(()=>evaluate("document.querySelectorAll('[data-testid=material-history-row]').length===307"),'all source rows');
 check(await evaluate("document.querySelector('[data-testid=material-history-count]').textContent.includes('307')"),'source viewer reports actual307 rows');
 check(await evaluate("document.querySelectorAll('#material-history-sheet option').length")===Object.keys(bySheet).length+1,'all five original sheets and all-sheets selector present');
 check(await evaluate("document.querySelectorAll('[data-testid=material-history-row]').length")===source.rows.length,'all raw source rows exposed without becoming transactions');
 for(const sheet of ['Sheet3','Sheet2']){await evaluate(`(()=>{const e=document.querySelector('#material-history-sheet');e.value=${JSON.stringify(sheet)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);check(await evaluate("document.querySelectorAll('[data-testid=material-history-row]').length")===bySheet[sheet].length,`${sheet} filter preserves every raw row including unlinked source notes`);}
 await click('[data-testid=material-history-row] summary');check(await evaluate("document.querySelector('[data-testid=material-history-values]').textContent.length>5"),'original cells expand as readable noneditable evidence');
 check(await evaluate("document.querySelector('[data-testid=material-history-body]').querySelectorAll('input,textarea,select,button').length===0"),'raw evidence has no editing controls');
 check(await evaluate("document.querySelector('#material-history-dialog').getBoundingClientRect().right<=window.innerWidth+1&&document.documentElement.scrollWidth<=window.innerWidth+1"),'history viewer fits1280 viewport');
 if(base.endsWith('8766')){const shot=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile('D:/DSH_workspace/通信工程流程管理平台/物资原始来源.png',Buffer.from(shot.data,'base64'));}
 await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await waitFor(()=>evaluate("!document.querySelector('#material-history-dialog').open"),'Escape closes history');
 await waitFor(()=>evaluate("document.activeElement?.dataset.testid==='materials-history'"),'native close event restores focus');check(true,'Escape returns focus to source history entry');
 await click('[data-testid=materials-history]');await click('[data-testid=material-history-close]');await waitFor(()=>evaluate("!document.querySelector('#material-history-dialog').open"),'close button');check(true,'close button works on reopened cached source viewer');
 const writes=requests.filter(r=>!['GET','HEAD'].includes(r.method));check(writes.length===0,'history preview generates zero business write requests');check(errors.length===0,'history preview has no uncaught JavaScript errors');
 const report={status:'passed',verified_at:new Date().toISOString(),url:base,checks,business_writes:writes,uncaught_exceptions:errors,source_rows:source.rows.length,sheets:Object.keys(bySheet)};
 await fs.writeFile(path.join(root,'test-artifacts',base.endsWith('8766')?'history-production-validation.json':'history-fixture-validation.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
}finally{if(targetId)await send('Target.closeTarget',{targetId},null).catch(()=>{});ws.close();}
