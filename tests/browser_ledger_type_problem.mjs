// Read-only mixed-facet oracle. Only this target's GET bootstrap is synthesized.
// Existing Chrome9225/servers only; production is opt-in and every write is blocked.
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const BASE=process.env.TEST_URL||'http://127.0.0.1:8767',PRODUCTION=BASE==='http://127.0.0.1:8766';
const PROD='D:/DSH_workspace/通信工程流程管理平台';
const EXPECTED_DB=PRODUCTION?path.join(PROD,'data/flow.sqlite3'):path.join(ROOT,'test-artifacts/materials-e2e-20261110-final/flow.sqlite3');
const OUTPUT=path.join(ROOT,'test-artifacts/ledger-type-problem');
const CDP='http://127.0.0.1:9225',BROWSER_ID=process.env.EXPECTED_BROWSER||'6aaf0603-2bc4-408e-81f5-6051ed85b7b3';
const PAGE=40,FLAGS=['all','problem','normal','unknown'];
const STATUSES=['all','pending','done','unknown','in_progress','not_started'];
const CORE_NODES=['safety','resources'];
const VALID=['done','not_started','in_progress','unknown'];
const LABELS={done:'已完成',not_started:'未开始',in_progress:'办理中',unknown:'待核对'};
const PROBLEM_LABELS={problem:'问题站点',normal:'正常',unknown:'待核对'};
const report={status:'running',started_at:new Date().toISOString(),url:BASE,mode:PRODUCTION?'production':'fixture',expected_db:EXPECTED_DB,checks:[],combinations:[],requests:[],business_writes:[],blocked_writes:[],external_requests:[],errors:[],interception_errors:[],screenshots:[]};
let boot,payload,activeNodes,types,companies,ws,session,target,next=0;const calls=new Map(),intercepting=new Set();
const json=JSON.stringify,equal=(a,b)=>json(a)===json(b);
const hash=x=>createHash('sha256').update(json(x)).digest('hex');
const dbKey=s=>typeof s==='string'?path.win32.normalize(s).toLowerCase():'';
const engineeringType=s=>typeof s.type==='string'?s.type.trim():'';
const sourceCompanies=s=>[...new Set((s.source_records||[]).filter(r=>r?.source==='tasks').map(r=>r.record?.['施工单位']).filter(v=>typeof v==='string').map(v=>v.trim()).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'zh-CN'));
const flag=s=>['problem','normal','unknown'].includes(s.problem_status)?s.problem_status:'unknown';
const normalized=(s,node)=>VALID.includes(s.nodes?.[node]?.status)?s.nodes[node].status:'unknown';
const pending=s=>s==='not_started'||s==='in_progress';
function check(ok,label,detail){if(!ok)throw Error('CHECK FAILED '+label+(detail===undefined?'':' '+json(detail)));report.checks.push(label);if(report.checks.length%500===0)console.log('PASS '+report.checks.length+': '+label);}
function fixture(real){
 const data=structuredClone(real),template=real.sites[0];data.projects=['A','B'].map((id,i)=>({...structuredClone(real.projects[i]),id:'TP-PROJECT-'+id,code:'TP-'+id,name:'TP项目'+id}));data.sites=[];
 const rawTypes=['基站',' 迁改 ','',null,' \t ','业务区','骨干网','未知自定义类型','unknown','<img src=x onerror="window.__typeXSS=1">','超长原始工程类型名称不猜分类'.repeat(14),undefined];
 const rawFlags=['problem','normal','unknown','invalid','',null,undefined,'toString'];
 const rawStates=['done','not_started','in_progress','unknown','',null,undefined,'invalid'];
 for(let t=0;t<rawTypes.length;t++)for(let p=0;p<rawFlags.length;p++)for(let repeat=0;repeat<2;repeat++){
  const group=t===0&&p<2&&repeat===0?0:(t+p+repeat)%3;
  const id=`TP-${group}-${t}-${p}-${repeat}`,probe=repeat?'TP-OTHER':'TP-PROBE';
  const site={...structuredClone(template),id,name:probe+' 来源档案 '+id,code:'CODE-'+id,project_id:group<2?data.projects[group].id:null,type:rawTypes[t],problem_status:rawFlags[p],notes:`原始备注 ${id}`,actual_completed_at:'2024-09-12',issues:[],source_records:[],source_labels:['只读浏览器响应'],attachments:[],nodes:{}};
  for(let n=0;n<real.nodes.length;n++){const state=rawStates[(t+p+repeat+group+n*3)%rawStates.length];site.nodes[real.nodes[n].id]={date:`2025-02-${String((t+p+n)%28+1).padStart(2,'0')}`,due_date:'2026-03-04',note:'原节点说明 '+id};if(state!==undefined)site.nodes[real.nodes[n].id].status=state;}
  if(p===0&&repeat===0)for(const node of real.nodes)site.nodes[node.id].status='done';
  if(t===0&&p<2&&repeat===0){site.name='TP-PROBE 同名同物理位置仍为两条来源';site.code='TP-SHARED';}
  const task=unit=>({source:'tasks',record:{'施工单位':unit}}),kind=(t+p+repeat+group)%8;
  const units=[
   [task('甲施工单位'),task(' 甲施工单位 ')],
   [task('乙施工单位')],
   [task(null),task(123),task([])],
   [task('乙施工单位'),task('甲施工单位'),task('甲施工单位')],
   [task('<img src=x onerror="window.__companyXSS=1">')],
   [task(''),task('  \t ')],
   [{source:'tasks',record:{other:'没有施工单位字段'}},{source:'tasks',record:null}],
   [task(' 自定义承包商（待核对原文） ')]
  ];
  if(kind===6)site.notes='甲施工单位只在备注出现，不得推断为施工单位 '+id;
  site.source_records=[...units[kind],{source:'progress',record:{'施工单位':'干扰单位不得当作任务来源'}},{source:'archive',record:{'施工单位':'另一干扰单位'}}];
  site.resource_entry_name=site.name;site.resource_entry_name_is_default=true;data.sites.push(site);
 }
 return data;
}
function baseScope(scope={}){
 const needle=(scope.keyword||'').trim().toLocaleLowerCase();
 return payload.sites.filter(s=>{
  if(scope.view==='unassigned'&&s.project_id)return false;
  if(scope.projects&&scope.projects!=='all'&&!scope.projects.includes(s.project_id||'unassigned'))return false;
  if(scope.type&&scope.type!=='all'&&scope.type!=='type:'+engineeringType(s))return false;
  if(scope.problem&&scope.problem!=='all'&&flag(s)!==scope.problem)return false;
  if(scope.company&&scope.company!=='all'){const requested=scope.company.slice('company:'.length),values=sourceCompanies(s);if(requested?!values.includes(requested):values.length!==0)return false;}
  const project=payload.projects.find(p=>p.id===s.project_id),name=project?.name||(s.project_id?'项目待核对':'未归属');
  return !needle||[s.name,s.code,s.id,name,s.type,s.notes].join(' ').toLocaleLowerCase().includes(needle);
 });
}
function expected(scope,node,status){return baseScope(scope).filter(s=>{
 if(status==='all')return true;
 if(node!=='all')return status==='pending'?pending(normalized(s,node)):normalized(s,node)===status;
 const states=activeNodes.map(n=>s.nodes?.[n.id]?.status||'unknown');
 if(status==='done')return states.every(x=>x==='done');
 return status==='pending'?states.some(pending):states.includes(status);
});}
function counts(scope,node){const states=baseScope(scope).map(s=>normalized(s,node));return{all:states.length,done:states.filter(s=>s==='done').length,pending:states.filter(pending).length,unknown:states.filter(s=>s==='unknown').length};}
function stage(s,group){const chain=activeNodes.filter(n=>n.group===group),node=chain.find(n=>s.nodes?.[n.id]?.status!=='done')||chain.at(-1);return{group,node:node.id,status:normalized(s,node.id)};}
async function bootstrap(){report.requests.push({source:'node',method:'GET',url:BASE+'/api/bootstrap'});const response=await fetch(BASE+'/api/bootstrap',{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(12000)});if(!response.ok)throw Error('Bootstrap '+response.status);const b=await response.json();if(dbKey(b.meta?.db_path)!==dbKey(EXPECTED_DB)||b.meta.schema_version!==5)throw Error('Exact DB/schema5 guard failed');return b;}
function send(method,params={},sid=session){return new Promise((resolve,reject)=>{const id=++next,timer=setTimeout(()=>{calls.delete(id);reject(Error('CDP timeout '+method));},300000);calls.set(id,{resolve,reject,timer});ws.send(json({id,method,params,...(sid?{sessionId:sid}:{})}));});}
async function intercept({requestId,request}){
 if(!['GET','HEAD'].includes(request.method)){report.blocked_writes.push({method:request.method,url:request.url});await send('Fetch.fulfillRequest',{requestId,responseCode:405,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from(json({error:'Read-only type/problem test blocks all business writes'})).toString('base64')});return;}
 if(/^https?:/.test(request.url)&&new URL(request.url).origin!==BASE){report.external_requests.push({method:request.method,url:request.url,blocked:true});await send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});return;}
 if(!PRODUCTION&&new URL(request.url).pathname==='/api/bootstrap')await send('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'application/json; charset=utf-8'},{name:'Cache-Control',value:'no-store'}],body:Buffer.from(json(payload)).toString('base64')});
 else await send('Fetch.continueRequest',{requestId});
}
async function connect(){
 const v=await fetch(CDP+'/json/version').then(r=>r.json());if(!v.webSocketDebuggerUrl.endsWith('/'+BROWSER_ID))throw Error('Dedicated CDP browser UUID changed');report.browser=v.Browser;
 ws=new WebSocket(v.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
 ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const c=calls.get(m.id);if(c){clearTimeout(c.timer);calls.delete(m.id);m.error?c.reject(Error(json(m.error))):c.resolve(m.result||{});}}else if(m.sessionId===session){const p=m.params;if(m.method==='Runtime.exceptionThrown')report.errors.push(p.exceptionDetails);if(m.method==='Network.requestWillBeSent'){const r={source:'browser',method:p.request.method,url:p.request.url};report.requests.push(r);if(!['GET','HEAD'].includes(r.method))report.business_writes.push(r);}if(m.method==='Fetch.requestPaused'){const task=intercept(p).catch(e=>report.interception_errors.push(String(e)));intercepting.add(task);void task.finally(()=>intercepting.delete(task));}}});
 target=(await send('Target.createTarget',{url:'about:blank'},null)).targetId;session=(await send('Target.attachToTarget',{targetId:target,flatten:true},null)).sessionId;
 await send('Page.enable');await send('Runtime.enable');await send('Network.enable');await send('Network.setCacheDisabled',{cacheDisabled:true});await send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request'}]});
}
async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(json(r.exceptionDetails));return r.result?.value;}
async function wait(fn,label){const end=Date.now()+15000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,60));}throw Error('Timeout '+label);}
const click=s=>ev(`(()=>{const e=document.querySelector(${json(s)});if(!e)throw Error('Missing '+${json(s)});e.click();})()`);
const change=(id,value)=>ev(`(()=>{const e=document.getElementById(${json(id)});if(!e)throw Error('Missing '+${json(id)});e.focus({preventScroll:true});e.value=${json(value)};if(e.value!==${json(value)})throw Error('Missing option');e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
async function keyword(value){await ev(`(()=>{const old=document.querySelector('#keyword-filter');return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{observer.disconnect();reject(Error('keyword render timeout'));},4000),observer=new MutationObserver(()=>{if(document.querySelector('#keyword-filter')!==old){clearTimeout(timer);observer.disconnect();resolve(true);}});observer.observe(document.querySelector('#main-content'),{childList:true,subtree:true});old.value=${json(value)};old.dispatchEvent(new Event('input',{bubbles:true}));});})()`);}
async function key(name,code,num){await send('Page.bringToFront');await send('Input.dispatchKeyEvent',{type:'keyDown',key:name,code,windowsVirtualKeyCode:num,...(name==='Enter'?{text:'\r',unmodifiedText:'\r'}:{})});await send('Input.dispatchKeyEvent',{type:'keyUp',key:name,code,windowsVirtualKeyCode:num});}
async function projects(ids){await click('#project-filter');await click('[data-project-action=clear]');for(const id of ids)await click(`input[data-project-option=${json(id)}]`);await key('Escape','Escape',27);}
async function navigate(view){await click(`button[data-view=${view}]`);await wait(()=>ev("!!document.querySelector('#type-filter')&&!!document.querySelector('#problem-filter')&&!!document.querySelector('#company-filter')"),view+' facet controls');}
function domSnapshot(){
 const main=document.querySelector('#main-content'),page=main.querySelector('.pagination .number')?.textContent.match(/(\d+)\s*\/\s*(\d+)/),num=e=>Number((e?.textContent||'0').replace(/[,，\s]/g,''));
 const opts=id=>[...main.querySelectorAll('#'+id+' option')].map(e=>({value:e.value,label:e.textContent}));
 return{type:main.querySelector('#type-filter')?.value,problem:main.querySelector('#problem-filter')?.value,company:main.querySelector('#company-filter')?.value,node:main.querySelector('#node-filter')?.value,status:main.querySelector('#status-filter')?.value,keyword:main.querySelector('#keyword-filter')?.value,total:num(main.querySelector('.panel-titlebar .count-pill')),page:page?Number(page[1]):null,pages:page?Number(page[2]):null,headers:[...main.querySelectorAll('.site-ledger-table th')].map(e=>e.textContent.trim()),typeOptions:opts('type-filter'),problemOptions:opts('problem-filter'),companyOptions:opts('company-filter'),summary:[...main.querySelectorAll('[data-action=ledger-status]')].map(e=>({status:e.dataset.status,count:num(e.querySelector('[data-count-value]')),disabled:e.disabled,pressed:e.getAttribute('aria-pressed')})),empty:!!main.querySelector('.empty-state'),rows:[...main.querySelectorAll('.site-ledger-table tr[data-site-row]')].map(r=>({id:r.dataset.siteRow,cells:[...r.cells].map(e=>e.textContent.trim()),type:r.querySelector('[data-testid=site-engineering-type]')?.textContent.trim(),typeCell:[...r.cells].indexOf(r.querySelector('[data-testid=site-engineering-type]')?.closest('td')),company:r.querySelector('[data-testid=site-construction-company]')?.textContent.trim(),companyCell:[...r.cells].indexOf(r.querySelector('[data-testid=site-construction-company]')?.closest('td')),name:r.querySelector('.record-name')?.textContent,code:r.querySelector('.record-code')?.textContent.trim(),taskcode:r.querySelector('.task-code')?.textContent.trim(),problem:r.querySelector('[data-testid=site-problem-flag]')?.dataset.problemStatus,problemText:r.querySelector('[data-testid=site-problem-flag]')?.textContent,notes:r.querySelector('[data-testid=site-ledger-notes]')?.textContent.trim(),operation:!!r.cells[r.cells.length-1]?.querySelector('[data-action=open-site]'),stages:[...r.querySelectorAll('[data-testid=workflow-stage]')].map(e=>({group:e.dataset.workflowGroup,node:e.dataset.node,status:e.dataset.status})),node:r.querySelector('[data-testid=ledger-node-status]')?.dataset.node,nodeStatus:r.querySelector('[data-testid=ledger-node-status]')?.dataset.status,date:r.querySelector('[data-testid=ledger-node-date]')?.textContent.trim()}))};
}
const snap=()=>ev(`(${domSnapshot.toString()})()`);
function verify(actual,scope,node,status,label,page=1){
 const wanted=expected(scope,node,status),rows=wanted.slice((page-1)*PAGE,page*PAGE);
 check(actual.type===(scope.type||'all')&&actual.problem===(scope.problem||'all')&&actual.company===(scope.company||'all')&&actual.node===node&&actual.status===status,label+': all five selected facet/node/status values');
 check(actual.total===wanted.length&&actual.page===page&&actual.pages===Math.max(1,Math.ceil(wanted.length/PAGE))&&equal(actual.rows.map(r=>r.id),rows.map(s=>s.id)),label+': independent AND oracle counts ordered page IDs and pagination',{actual:{total:actual.total,page:actual.page,ids:actual.rows.map(r=>r.id)},expected:{total:wanted.length,page,ids:rows.map(s=>s.id)}});
 const optionKeys=['all',...types.map(t=>'type:'+t)];
 check(equal(actual.typeOptions.map(o=>o.value),optionKeys)&&equal(actual.typeOptions.slice(1).map(o=>o.label),types.map(t=>t||'未填写'))&&equal(actual.problemOptions.map(o=>o.value),FLAGS)&&equal(actual.companyOptions.map(o=>o.value),['all',...companies.map(c=>'company:'+c)])&&equal(actual.companyOptions.slice(1).map(o=>o.label),companies.map(c=>c||'未填写')),label+': globally sorted type/company/flag options never shrink with another facet');
 if(rows.length){
  const headers=['派单日期','立项日期','工程类型','项目归属','任务编码','站点工程名称','施工单位','施工队长',node==='all'?'工程主线':activeNodes.find(n=>n.id===node).label,node==='all'?'资源归档':'办理日期','现场实际完工','问题站点','备注',''];
  check(equal(actual.headers,headers),label+': dispatch date first, initiation second, type third and every original field retained in fourteen-column header');
 }
 if(node==='all')check(actual.summary.length===0,label+': whole-workflow mode has no selected-node count chips');
 else{const oracle=counts(scope,node);check(equal(actual.summary.map(c=>c.status),['all','done','pending','unknown'])&&actual.summary.every(c=>!c.disabled&&c.count===oracle[c.status])&&oracle.all===oracle.done+oracle.pending+oracle.unknown,label+': four chips use project keyword type problem company baseScope not status slice');}
 const mistakes=[];
 for(let i=0;i<rows.length;i++){
  const row=actual.rows[i],site=rows[i],project=payload.projects.find(p=>p.id===site.project_id)?.name||(site.project_id?'项目待核对':'未归属');
  if(row.cells.length!==14||row.cells[0]!==(site.dispatch_date||'—')||row.cells[1]!==(site.initiation_date||'—')||row.typeCell!==2||row.companyCell!==6||row.company!==(sourceCompanies(site).join('、')||'未填写')||row.cells[6]!==row.company||row.type!==(engineeringType(site)||'未填写')||row.cells[2]!==row.type||row.name!==site.name||row.taskcode!==(site.project_id?(site.code||'—'):'')||row.cells[3]!==project||row.cells[10]!==(site.actual_completed_at||'—')||row.problem!==flag(site)||row.problemText!==PROBLEM_LABELS[flag(site)]||row.notes!==(String(site.notes??'').trim()||'—')||!row.operation)mistakes.push(site.id+': original fields/type/problem/operation');
  if(node==='all'){if(!equal(row.stages,['main','resources'].map(group=>stage(site,group))))mistakes.push(site.id+': independent stages');}
  else if(row.node!==node||row.nodeStatus!==normalized(site,node)||!row.cells[8].includes(LABELS[normalized(site,node)])||row.date!==(site.nodes?.[node]?.date||'—')||row.cells[9]!==row.date||row.stages.length)mistakes.push(site.id+': original node/date');
 }
 check(!mistakes.length,label+': every rendered row preserves all original recorded facts and normalized type/flag',{mistakes});
 return actual;
}
async function scopeSetup(scope){await navigate(scope.view||'ledger');if(scope.keyword)await keyword(scope.keyword);if(scope.projects&&scope.projects!=='all')await projects(scope.projects);if(scope.company)await change('company-filter',scope.company);}
async function exhaustive(scope,label){
 await scopeSetup(scope);
 for(const type of ['all',...types.map(t=>'type:'+t)])for(const problem of FLAGS){
  const facetScope={...scope,type,problem};
  const batch=await ev(`(()=>{const read=${domSnapshot.toString()},out=[],change=(id,value)=>{const e=document.getElementById(id);e.value=value;if(e.value!==value)throw Error('Missing option '+id+' '+value);e.dispatchEvent(new Event('change',{bubbles:true}));};change('type-filter',${json(type)});change('problem-filter',${json(problem)});for(const node of ${json(CORE_NODES)}){change('node-filter',node);for(const status of ${json(STATUSES)}){change('status-filter',status);out.push(read());}}return out;})()`);
  check(batch.length===CORE_NODES.length*STATUSES.length,label+'/'+type+'/'+problem+': complete node/status product');
  for(const actual of batch){const title=`${label}/${type}/${problem}/${actual.node}/${actual.status}`;verify(actual,facetScope,actual.node,actual.status,title);report.combinations.push({scope:label,type,problem,node:actual.node,status:actual.status,total:actual.total,ids:actual.rows.map(r=>r.id)});}
  for(const node of activeNodes.filter(n=>CORE_NODES.includes(n.id))){const states=batch.filter(a=>a.node===node.id),first=states.find(a=>a.status==='all');check(states.every(a=>equal(a.summary.map(c=>[c.status,c.count]),first.summary.map(c=>[c.status,c.count]))),`${label}/${type}/${problem}/${node.id}: count chips stable across all six status slices`);}
 }
}
async function companyCases(project){
 // Keep the company dimension separate: no full company x every prior scope
 // Cartesian explosion. All company/node/status pairs plus representative ANDs.
 for(const view of ['ledger','unassigned']){
  await navigate(view);
  for(const company of ['all',...companies.map(c=>'company:'+c)]){
   const scope={view,company};
   const batch=await ev(`(()=>{const read=${domSnapshot.toString()},out=[],change=(id,value)=>{const e=document.getElementById(id);e.value=value;e.dispatchEvent(new Event('change',{bubbles:true}));};change('company-filter',${json(company)});change('type-filter','all');change('problem-filter','all');for(const node of ${json(['all','safety','resources','archive'])}){change('node-filter',node);for(const status of ${json(STATUSES)}){change('status-filter',status);out.push(read());}}return out;})()`);
   for(const a of batch){verify(a,scope,a.node,a.status,`${view}/${company}/${a.node}/${a.status}`);report.combinations.push({scope:view,company,type:'all',problem:'all',node:a.node,status:a.status,total:a.total,ids:a.rows.map(r=>r.id)});}
  }
 }
 const sampleCompanies=[...new Set([companies.find(c=>c),companies.includes('')?'':undefined,companies.filter(Boolean)[1]].filter(c=>c!==undefined))];
 const sampleTypes=[...new Set([types[0],types.includes('')?'':types.at(-1)].filter(t=>t!==undefined))];
 const scope={...(project?{projects:[project.id]}:{}),keyword:PRODUCTION?'':'TP-PROBE'};await scopeSetup(scope);
 for(const company of sampleCompanies)for(const type of sampleTypes)for(const problem of FLAGS){
  const facets={...scope,company:'company:'+company,type:'type:'+type,problem};
  await change('company-filter',facets.company);await change('type-filter',facets.type);await change('problem-filter',problem);
  for(const node of ['all','safety','resources']){await change('node-filter',node);for(const status of ['all','pending','done','unknown']){await change('status-filter',status);const a=await snap();verify(a,facets,node,status,`representative company+type+problem+project+keyword/${company}/${type}/${problem}/${node}/${status}`);report.combinations.push({scope:'company representative AND',company:facets.company,type:facets.type,problem,node,status,total:a.total,ids:a.rows.map(r=>r.id)});}}
 }
 // All ten nodes still receive representative non-default facet combinations;
 // the older ledger suite independently exhausts every node/status/project scope.
 const sampleSites=[...new Map([payload.sites.find(s=>engineeringType(s)&&flag(s)==='problem'),payload.sites.find(s=>!engineeringType(s)),payload.sites.find(s=>flag(s)==='unknown'&&sourceCompanies(s).length===0)].filter(Boolean).map(s=>[s.id,s])).values()];
 for(const site of sampleSites){
  const facets={type:'type:'+engineeringType(site),problem:flag(site),company:'company:'+(sourceCompanies(site)[0]||'')};await scopeSetup({});
  await change('type-filter',facets.type);await change('problem-filter',facets.problem);await change('company-filter',facets.company);
  for(const node of ['all',...activeNodes.map(n=>n.id)]){await change('node-filter',node);for(const status of STATUSES){await change('status-filter',status);const a=await snap();verify(a,facets,node,status,'all nodes representative facets/'+site.id+'/'+node+'/'+status);report.combinations.push({scope:'all nodes representative facets',...facets,node,status,total:a.total,ids:a.rows.map(r=>r.id)});}}
 }
 if(!PRODUCTION){
  check(!companies.includes('干扰单位不得当作任务来源')&&!companies.includes('另一干扰单位'),'non-tasks source fields never become construction companies');
  const multi=payload.sites.find(s=>sourceCompanies(s).length>1),members=sourceCompanies(multi);check(members.length===2,'multi-company fixture deduplicates repeated explicit source unit values');
  await navigate('ledger');for(const company of members){await change('company-filter','company:'+company);const a=verify(await snap(),{company:'company:'+company},'all','all','explicit multi-company member '+company);check(a.total===payload.sites.filter(s=>sourceCompanies(s).includes(company)).length,'a source archive with multiple companies is counted once per company filter');}
  const html=companies.find(c=>c.startsWith('<img'));await change('company-filter','company:'+html);check(await ev("!window.__companyXSS&&!document.querySelector('.site-ledger-table img')&&[...document.querySelectorAll('[data-testid=site-construction-company]')].every(e=>e.textContent.startsWith('<img'))"),'HTML-like company source values are escaped literal text, not executable markup');
 }
}
async function shot(name,productionName){await fs.mkdir(PRODUCTION?PROD:OUTPUT,{recursive:true});const file=path.join(PRODUCTION?PROD:OUTPUT,PRODUCTION?(productionName||name):name),r=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});await fs.writeFile(file,Buffer.from(r.data,'base64'));report.screenshots.push(file);}
async function main(){
 if(!['http://127.0.0.1:8767','http://127.0.0.1:8766'].includes(BASE))throw Error('Unexpected TEST_URL');boot=await bootstrap();report.bootstrap_before_sha256=hash(boot);payload=PRODUCTION?boot:fixture(boot);activeNodes=payload.nodes;
 // User-facing contract: zh-CN collation of nonempty raw types, blank last.
 types=[...new Set(payload.sites.map(engineeringType))].sort((a,b)=>a===b?0:!a?1:!b?-1:a.localeCompare(b,'zh-CN'));
 const companySet=new Set(payload.sites.flatMap(sourceCompanies));if(payload.sites.some(s=>sourceCompanies(s).length===0))companySet.add('');companies=[...companySet].sort((a,b)=>a===b?0:!a?1:!b?-1:a.localeCompare(b,'zh-CN'));
 report.company_counts=Object.fromEntries(companies.map(c=>[c||'(未填写)',payload.sites.filter(s=>c?sourceCompanies(s).includes(c):sourceCompanies(s).length===0).length]));report.multiple_company_sites=payload.sites.filter(s=>sourceCompanies(s).length>1).length;
 report.record_count=payload.sites.length;report.type_counts=Object.fromEntries(types.map(t=>[t||'(未填写)',payload.sites.filter(s=>engineeringType(s)===t).length]));report.problem_counts=Object.fromEntries(FLAGS.slice(1).map(p=>[p,payload.sites.filter(s=>flag(s)===p).length]));
 check(payload.sites.length>PAGE&&activeNodes.length===10,'more than40 independent source archives and ten active nodes');
 await connect();await send('Emulation.setDeviceMetricsOverride',{width:1280,height:950,deviceScaleFactor:1,mobile:false});await send('Page.navigate',{url:BASE+'?ledger=client'});await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'shell');await click('.nav-item[data-view=overview]');await wait(()=>ev("!!document.querySelector('table.matrix')"),'overview');await click('[data-action=toggle-overview-orientation]');await wait(()=>ev("!!document.querySelector('table.matrix:not(.matrix-projects)')"),'node matrix');
 check(await ev("!document.querySelector('#type-filter,#problem-filter,#company-filter')"),'overview does not acquire unrelated ledger type/problem filters');
 if(PRODUCTION){const mode=['done','unknown','pending'].find(m=>payload.sites.some(s=>{const status=s.nodes?.safety?.status||'unknown';return m==='pending'?pending(status):status===m;}));if(!mode)throw Error('Cannot derive a nonempty real safety matrix bucket');await click(`button[data-mode=${mode}]`);}
 await click('[data-action=matrix-detail][data-node=safety][data-project=all]');await wait(()=>ev("document.querySelector('#detail-dialog').open"),'matrix drilldown');
 check(await ev("document.querySelectorAll('#detail-body thead th').length===5&&!document.querySelector('#detail-body [data-testid=site-engineering-type]')&&[...document.querySelectorAll('#detail-body tbody tr[data-site-row]')].every(r=>r.cells.length===5)"),'matrix detail keeps five original columns and never receives ledger-only type cells');await click('[data-action=close-detail]');
 await navigate('ledger');await ev("(()=>{const s=document.querySelector('#ledger-page-size');if(!s)return false;s.value='40';s.dispatchEvent(new Event('change',{bubbles:true}));return true;})()");await wait(()=>ev("document.querySelectorAll('.site-ledger-table tr[data-site-row]').length===40"),'page size 40');verify(await snap(),{},'all','all','initial ledger');
 check(await ev("!!document.querySelector('#type-filter').getAttribute('aria-label')&&!!document.querySelector('#problem-filter').getAttribute('aria-label')&&!!document.querySelector('#company-filter').getAttribute('aria-label')"),'type problem and company selects have accessible names');
 // Traverse the complete unfiltered set exactly once; the Cartesian matrix below
 // checks first-page IDs and counts without repeating multipage traversal.
 const all=[];for(let page=1;;page++){const actual=verify(await snap(),{},'all','all','full pagination',page);all.push(...actual.rows.map(r=>r.id));if(page===actual.pages)break;await click(`[data-page="${page+1}"]`);}
 check(equal(all,payload.sites.map(s=>s.id))&&new Set(all).size===all.length,'full pagination retains every source ID exactly once including same-name/same-physical-location records');
 await change('company-filter','company:'+(companies.find(c=>c)||''));check((await snap()).page===1,'changing company resets a later page to1');await click('[data-action=reset-filters]');await click('[data-page="2"]');await change('problem-filter','normal');check((await snap()).page===1,'changing problem status resets a later page to1');await click('[data-action=reset-filters]');await click('[data-page="2"]');
 const chosenType='type:'+types[0],chosenCompany='company:'+(companies.find(c=>c)||'');await change('type-filter',chosenType);check((await snap()).page===1,'changing type resets a later page to1');check(await ev("document.activeElement.id==='type-filter'"),'type change retains keyboard focus after rerender');await change('company-filter',chosenCompany);check(await ev("document.activeElement.id==='company-filter'"),'company change retains keyboard focus after rerender');await change('problem-filter','normal');check(await ev("document.activeElement.id==='problem-filter'"),'problem change retains keyboard focus after rerender');await change('node-filter','resources');await change('status-filter','pending');check((await snap()).type===chosenType&&(await snap()).problem==='normal'&&(await snap()).company===chosenCompany,'node/status changes preserve selected type problem and company facets');
 const project=payload.projects.find(p=>payload.sites.some(s=>s.project_id===p.id));if(project){await projects([project.id]);check((await snap()).type===chosenType&&(await snap()).problem==='normal'&&(await snap()).company===chosenCompany,'project changes preserve type/problem/company selections');}
 await keyword('TP-NO-MATCH-never-an-existing-archive');const zeroScope={...(project?{projects:[project.id]}:{}),type:chosenType,problem:'normal',company:chosenCompany,keyword:'TP-NO-MATCH-never-an-existing-archive'};verify(await snap(),zeroScope,'resources','pending','explicit zero intersection');check((await snap()).total===0&&(await snap()).empty,'zero matching intersection remains honest empty state without falling back to all');
 await click('[data-action=reset-filters]');verify(await snap(),{},'all','all','reset all facets');
 await change('type-filter',chosenType);await change('problem-filter','problem');await change('company-filter',chosenCompany);await navigate('unassigned');verify(await snap(),{view:'unassigned'},'all','all','navigation clears ledger filters');await change('type-filter',chosenType);await change('problem-filter','normal');await change('company-filter',chosenCompany);await navigate('ledger');verify(await snap(),{},'all','all','return navigation resets type/problem/company/node/status/keyword/page');
 const scopes=[{scope:{},label:'ledger/all'},{scope:{view:'unassigned'},label:'unassigned/all'}];
 if(project){const member=payload.sites.find(s=>s.project_id===project.id),needle=PRODUCTION?(member.code||member.name||member.id):'TP-PROBE';scopes.push({scope:{projects:[project.id],keyword:needle},label:'ledger/project+keyword'});scopes.push({scope:{projects:[project.id,'unassigned'],keyword:PRODUCTION?(member.type?.trim()||member.name||member.id):'TP-OTHER'},label:'ledger/multi-project+keyword'});}
 for(const {scope,label}of scopes)await exhaustive(scope,label);
 // Whole-workflow semantics are checked separately, not multiplied over every scope.
 await navigate('ledger');for(const type of ['all',...types.map(t=>'type:'+t)])for(const problem of FLAGS){await change('type-filter',type);await change('problem-filter',problem);await change('node-filter','all');for(const status of STATUSES){await change('status-filter',status);const a=await snap();verify(a,{type,problem},'all',status,'whole-workflow independent semantics/'+type+'/'+problem+'/'+status);report.combinations.push({scope:'whole-workflow semantics',type,problem,node:'all',status,total:a.total,ids:a.rows.map(r=>r.id)});}}
 await companyCases(project);
 await navigate('ledger');
 if(!PRODUCTION){const htmlType=types.find(t=>t.startsWith('<img'));await change('type-filter','type:'+htmlType);check(await ev("!window.__typeXSS&&!document.querySelector('.site-ledger-table img')&&[...document.querySelectorAll('[data-testid=site-engineering-type]')].every(e=>e.textContent.startsWith('<img'))"),'HTML-like unknown engineering types are exact escaped text, not inferred categories or executable markup');}
 await change('type-filter','all');await change('problem-filter','problem');await change('node-filter','resources');await change('status-filter','all');
 for(const width of [1280,684,375]){await send('Emulation.setDeviceMetricsOverride',{width,height:950,deviceScaleFactor:1,mobile:false});check(await ev("(()=>{const controls=['project-filter','type-filter','company-filter','problem-filter','node-filter','status-filter','keyword-filter'].map(id=>document.getElementById(id)).filter(e=>e&&e.getClientRects().length),rects=controls.map(e=>e.getBoundingClientRect());return document.documentElement.scrollWidth<=innerWidth+1&&rects.every(r=>r.left>=0&&r.right<=innerWidth+1&&r.width>50)&&rects.every((a,i)=>rects.slice(i+1).every(b=>Math.min(a.right,b.right)-Math.max(a.left,b.left)<=1||Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)<=1));})()"),'all seven project/facet/node/status/search controls fit without overlap and no page overflow at '+width+'px with table overflow contained internally');await shot('fixture-'+width+'.png',width===1280?'站点台账_类型问题施工单位筛选.png':'站点台账_类型问题施工单位筛选_'+width+'.png');}
 if(!PRODUCTION){const longType=types.find(t=>t.length>100);await change('type-filter','type:'+longType);await change('problem-filter','all');check(await ev("[...document.querySelectorAll('[data-testid=site-engineering-type]')].length>0&&[...document.querySelectorAll('[data-testid=site-engineering-type]')].every(e=>e.scrollWidth<=e.clientWidth+1&&e.scrollHeight<=e.clientHeight+1&&e.getBoundingClientRect().height>35)"),'very long raw type text wraps without horizontal overflow or clipping');await shot('fixture-long-type-375.png');}
 await click('button[data-view=reminders]');check(await ev("!document.querySelector('#type-filter,#problem-filter,#company-filter')"),'reminders do not receive ledger-only type/problem controls');
 await navigate('ledger');verify(await snap(),{},'all','all','final navigation fresh defaults');
 const after=await bootstrap();report.bootstrap_after_sha256=hash(after);check(report.bootstrap_before_sha256===report.bootstrap_after_sha256,'real bootstrap including every source/site/project/node is SHA256-identical before and after read-only browser test');
 await Promise.all([...intercepting]);check(!report.business_writes.length&&!report.blocked_writes.length,'no business write attempted or sent in fixture or production');check(!report.external_requests.length,'zero external requests');check(!report.errors.length&&!report.interception_errors.length,'zero uncaught browser/interception exceptions');
 report.status='passed';report.verified_at=new Date().toISOString();report.check_count=report.checks.length;report.combination_count=report.combinations.length;
}
async function refreshLayout(){
 // Optional CSS-only follow-up: preserve the successful independent logical run,
 // require unchanged JS/data, then use a fresh tab with cache disabled. Never
 // turns a failed/incomplete core run into a successful report.
 const previous=JSON.parse(await fs.readFile(path.join(OUTPUT,PRODUCTION?'production.json':'fixture.json'),'utf8'));
 if(previous.status!=='passed'||previous.url!==BASE||!previous.combinations?.length)throw Error('Layout refresh requires a passed full run for the exact URL');
 Object.assign(report,previous,{status:'running',full_verified_at:previous.full_verified_at||previous.verified_at,layout_started_at:new Date().toISOString()});
 report.frontend=await Promise.all(['static/app.js','static/styles.css'].map(async file=>({file,modified_at:(await fs.stat(path.join(PRODUCTION?PROD:ROOT,file))).mtime.toISOString(),sha256:createHash('sha256').update(await fs.readFile(path.join(PRODUCTION?PROD:ROOT,file))).digest('hex')})));
 check(Date.parse(report.frontend[0].modified_at)<=Date.parse(report.started_at),'CSS-only refresh requires JS unchanged since the full run started');
 boot=await bootstrap();report.layout_bootstrap_before_sha256=hash(boot);payload=PRODUCTION?boot:fixture(boot);activeNodes=payload.nodes;
 // Other fixture regressions legitimately append their own test-only sites after
 // this core run. They are not input to this synthetic GET-bootstrap oracle.
 // Production has no synthetic payload and therefore retains the full hash gate.
 check(PRODUCTION?hash(boot)===previous.bootstrap_after_sha256:payload.sites.length===previous.record_count&&activeNodes.length===10,'CSS-only refresh retains exact production data or the same192-site synthetic fixture oracle');
 await connect();await send('Emulation.setDeviceMetricsOverride',{width:1280,height:950,deviceScaleFactor:1,mobile:false});await send('Page.navigate',{url:BASE+'?ledger=client'});await wait(()=>ev("document.querySelectorAll('#navigation .nav-item').length===13"),'shell');await click('.nav-item[data-view=overview]');await wait(()=>ev("!!document.querySelector('table.matrix')"),'fresh CSS overview');await click('[data-action=toggle-overview-orientation]');await wait(()=>ev("!!document.querySelector('table.matrix:not(.matrix-projects)')"),'fresh node matrix');await navigate('ledger');
 await change('problem-filter','problem');await change('node-filter','resources');await change('status-filter','all');
 for(const width of [1280,684,375]){
  await send('Emulation.setDeviceMetricsOverride',{width,height:950,deviceScaleFactor:1,mobile:false});
  check(await ev("(()=>{const controls=['project-filter','type-filter','company-filter','problem-filter','node-filter','status-filter','keyword-filter'].map(id=>document.getElementById(id)).filter(e=>e&&e.getClientRects().length),rects=controls.map(e=>e.getBoundingClientRect());return rects.length===7&&document.documentElement.scrollWidth<=innerWidth+1&&rects.every(r=>r.left>=0&&r.right<=innerWidth+1&&r.width>50)&&rects.every((a,i)=>rects.slice(i+1).every(b=>Math.min(a.right,b.right)-Math.max(a.left,b.left)<=1||Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)<=1));})()"),'fresh CSS: all seven controls have no pairwise overlap and page fits '+width+'px');
  await shot('fixture-'+width+'.png',width===1280?'站点台账_类型问题施工单位筛选.png':'站点台账_类型问题施工单位筛选_'+width+'.png');
 }
 if(!PRODUCTION){await change('problem-filter','all');await change('type-filter','type:'+'超长原始工程类型名称不猜分类'.repeat(14));check(await ev("[...document.querySelectorAll('[data-testid=site-engineering-type]')].length>0&&[...document.querySelectorAll('[data-testid=site-engineering-type]')].every(e=>e.scrollWidth<=e.clientWidth+1&&e.scrollHeight<=e.clientHeight+1&&e.getBoundingClientRect().height>35)"),'fresh CSS: long source types wrap without overflow/clipping');await shot('fixture-long-type-375.png');}
 report.layout_bootstrap_after_sha256=hash(await bootstrap());check(report.layout_bootstrap_after_sha256===report.layout_bootstrap_before_sha256,'fresh CSS layout and screenshots leave every real bootstrap record unchanged');await Promise.all([...intercepting]);check(!report.business_writes.length&&!report.blocked_writes.length&&!report.external_requests.length&&!report.errors.length&&!report.interception_errors.length,'fresh CSS layout has zero business writes external requests or exceptions');
 report.status='passed';report.verified_at=new Date().toISOString();report.layout_verified_at=report.verified_at;report.check_count=report.checks.length;report.combination_count=report.combinations.length;
}
let failure;try{if(process.env.FACET_LAYOUT_ONLY==='1')await refreshLayout();else await main();}catch(error){failure=error;report.status='failed';report.verified_at=new Date().toISOString();report.failure=error.stack||String(error);if(session)await shot('failure.png').catch(()=>{});}finally{if(target)await send('Target.closeTarget',{targetId:target},null).catch(()=>{});await Promise.all([...intercepting]);if(ws)ws.close();for(const c of calls.values())clearTimeout(c.timer);await fs.mkdir(OUTPUT,{recursive:true});const file=path.join(OUTPUT,PRODUCTION?'production.json':'fixture.json');await fs.writeFile(file,json(report,null,2));console.log(json({status:report.status,verified_at:report.verified_at,checks:report.checks.length,combinations:report.combinations.length,record_count:report.record_count,business_writes:report.business_writes.length,external:report.external_requests.length,errors:report.errors.length,report:file},null,2));}if(failure)throw failure;
