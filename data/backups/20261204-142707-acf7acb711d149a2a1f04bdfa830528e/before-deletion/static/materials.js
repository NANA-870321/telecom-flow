'use strict';

/* Material aggregates are persisted only through the local API. No browser business storage. */
window.MaterialsManager = (() => {
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const clone = value => JSON.parse(JSON.stringify(value));
  const uuid = () => crypto.randomUUID();
  const $ = id => document.getElementById(id);
  const CHANNELS = {unknown:'待确认',pms:'PMS',paper:'纸质',pre_audit:'预审'};
  const MODES = {unknown:'待确认',physical:'实际领用',writeoff:'冲销记账'};
  const STATUSES = {draft:'草稿',requested:'已申领未领取',received:'已领用',voided:'作废',needs_review:'待核对'};
  const state = {loaded:false,loading:false,error:'',documents:[],legacy:{},filter:{keyword:'',channel:'all',mode:'all',status:'all',site:'all',engineering_type:'all'},selected:null,siteContext:null,returnFocus:null,importing:false,exporting:false,bulkDocs:{mode:false,ids:new Set()},sortDocs:{key:'default',dir:'asc'},allocLineId:null};
  const queues = new Map();
  let host;
  let loading;
  let siteRequest = 0;
  let siteMounted = null;
  const history = {rows:null,source:{},sheet:'*',loading:false,error:'',returnFocus:null};
  const specs = {items:[],loading:false,error:'',returnFocus:null};
  const specIndex = new Map();
  // Column widths are a local display preference only; business data never depends on them.
  const COLUMN_DEFS = [
    {key:'status', label:'状态', width:6, sortKey:'status'},
    {key:'document', label:'单号 / 来源', width:18, sortKey:'document'},
    {key:'material', label:'物料 / 规格', width:24, sortKey:'material'},
    {key:'requested', label:'数量', width:8, sortKey:'requested'},
    {key:'sites', label:'分配', width:20, sortKey:'sites'},
    {key:'date', label:'日期', width:10, sortKey:'date'},
    {key:'engineering_type', label:'工程类型', width:9, sortKey:'engineering_type'},
    {key:'action', label:'', width:5},
  ];
  const COLUMN_STORE = 'telecom-flow.material-columns';
  const columnPrefs = () => {
    try{const raw=localStorage.getItem(COLUMN_STORE);if(!raw)return null;const parsed=JSON.parse(raw);const values={};for(const def of COLUMN_DEFS){const value=Number(parsed?.[def.key]);if(Number.isFinite(value)&&value>=40)values[def.key]=Math.round(value);}return Object.keys(values).length===COLUMN_DEFS.length?values:null;}catch(_){return null;}
  };
  const saveColumnPrefs = prefs => {try{if(prefs)localStorage.setItem(COLUMN_STORE,JSON.stringify(prefs));else localStorage.removeItem(COLUMN_STORE);}catch(_){}};
  const columnWidth = (def,prefs=columnPrefs()) => prefs?`width:${prefs[def.key]}px`:'';
  let columnDrag = null;
  const currentColumnWidths = () => {
    const stored = columnPrefs();
    if (stored) return stored;
    const values = {};
    for (const def of COLUMN_DEFS) {
      const col = document.querySelector(`.material-table col[data-col="${def.key}"]`);
      values[def.key] = Math.max(40, Math.round(col?.getBoundingClientRect().width || 80));
    }
    return values;
  };
  function applyColumnWidths(table, widths) {
    let total = 0;
    for (const def of COLUMN_DEFS) {
      const col = table.querySelector(`col[data-col="${def.key}"]`);
      if (col) col.style.width = widths[def.key] + 'px';
      total += widths[def.key];
    }
    table.style.width = total + 'px';
    table.classList.add('is-resized');
  }
  function startColumnResize(event) {
    const handle = event.target.closest?.('.material-col-resize');
    if (!handle || event.button !== 0) return;
    const table = handle.closest('.material-table');
    if (!table) return;
    event.preventDefault();
    columnDrag = { key: handle.dataset.col, handle, table, startX: event.clientX, widths: currentColumnWidths() };
    document.body.classList.add('is-resizing-columns');
    handle.classList.add('active');
  }
  function moveColumnResize(event) {
    if (!columnDrag) return;
    const widths = { ...columnDrag.widths };
    widths[columnDrag.key] = Math.max(40, Math.round(columnDrag.widths[columnDrag.key] + event.clientX - columnDrag.startX));
    applyColumnWidths(columnDrag.table, widths);
    columnDrag.current = widths;
  }
  function endColumnResize() {
    if (!columnDrag) return;
    if (columnDrag.current) saveColumnPrefs(columnDrag.current);
    columnDrag.handle.classList.remove('active');
    document.body.classList.remove('is-resizing-columns');
    columnDrag = null;
  }
  function nudgeColumn(key, delta, handle) {
    const table = handle?.closest('.material-table') || document.querySelector('.material-table');
    if (!table) return;
    const widths = currentColumnWidths();
    widths[key] = Math.max(40, Math.round(widths[key] + delta));
    applyColumnWidths(table, widths);
    saveColumnPrefs(widths);
  }
  const engineeringTypes = doc => {
    const types = new Set();
    for (const line of doc.lines || []) {
      for (const allocation of line.allocations || []) {
        const site = allocation.site_id && host.sites().find(s => s.id === allocation.site_id);
        const type = site && site.type && site.type.trim();
        if (type) types.add(type);
      }
    }
    return [...types];
  };
  const siteEngineeringTypes = () => [...new Set(host.sites().map(s => (s.type || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const statusLabel = doc => doc.status === 'received' && doc.mode === 'writeoff' ? '已冲销' : STATUSES[doc.status] || doc.status;
  const siteName = id => host.sites().find(site => site.id === id)?.name || (id ? '站点待核对' : '未选择站点');
  const projectName = id => host.projects().find(project => project.id === id)?.name || (id ? '项目待核对' : '未归属');
  const opts = (items,value,first='') => first + Object.entries(items).map(([key,label]) => `<option value="${esc(key)}" ${key===value?'selected':''}>${esc(label)}</option>`).join('');
  const button = (action,label,kind='secondary',extra='') => `<button type="button" class="button ${kind}" data-material-action="${action}" ${extra}>${label}</button>`;
  const externalBlank = () => ({external_site_name:null,external_site_code:null,external_site_team:null,external_site_project:null,external_site_note:null});
  const externalOpen = new Set();
  const lineNew = (siteId=null) => ({id:uuid(),material_name:'',spec:'',unit:'',quantity:null,actual_quantity:null,allocations:siteId?[{id:uuid(),site_id:siteId,quantity:null,...externalBlank()}]:[]});
  // Quantity of a line follows its recorded site allocations whenever every allocation has a number.
  const lineAutoSum = line => {
    const allocations=line.allocations||[];
    if(!allocations.length)return null;
    let sum=0n;
    for(const allocation of allocations){const quantity=decimal(allocation.quantity);if(quantity===null)return null;sum+=quantity;}
    return decimalText(sum);
  };
  function syncLineQuantity(article,line,sum=lineAutoSum(line)) {
    let host=article;
    if(host&&!host.querySelector('[data-line-field="quantity"]'))host=$('material-lines')?.querySelector(`[data-line-id="${line.id}"]`);
    const input=host?.querySelector('[data-line-field="quantity"]'),label=input?.closest('label');
    if(!input)return;
    const hint=label?.querySelector('[data-line-auto-hint]');
    if(sum!==null){line.quantity=sum;input.value=sum;input.readOnly=true;if(hint)hint.hidden=false;input.title='按已分配站点自动汇总；如需改总量请调整站点分配';}
    else {input.readOnly=false;if(hint)hint.hidden=true;input.title='';}
  }
  const mutable = doc => ({number:doc.number||'',channel:doc.channel||'unknown',mode:doc.mode||'unknown',status:doc.status||'draft',date:doc.date||'',received_date:doc.received_date||'',person:doc.person||'',project_id:doc.project_id||null,formal_confirmed:doc.channel==='pms'?!!(doc.project_id||''):!!doc.formal_confirmed,notes:doc.notes||'',lines:(doc.lines||[]).map(line => ({id:line.id,material_name:line.material_name||'',spec:line.spec||'',unit:line.unit||'',quantity:line.quantity===''?null:line.quantity,actual_quantity:line.actual_quantity===''||line.actual_quantity===undefined?null:line.actual_quantity,allocations:(line.allocations||[]).map(a => ({id:a.id,site_id:a.site_id||null,quantity:a.quantity===''?null:a.quantity,external_site_name:a.external_site_name||null,external_site_code:a.external_site_code||null,external_site_team:a.external_site_team||null,external_site_project:a.external_site_project||null,external_site_note:a.external_site_note||null}))}))});

  // Six-decimal fixed-point helpers: never use floating point for displayed allocation sums.
  function decimal(value) {
    const text = String(value ?? '').trim();
    if(!/^\d+(?:\.\d{1,6})?$/.test(text))return null;
    const [whole,fraction=''] = text.split('.');
    try{return BigInt(whole)*1000000n+BigInt(fraction.padEnd(6,'0'));}catch(_){return null;}
  }
  function decimalText(value) {
    const negative = value < 0n;const abs=negative?-value:value;
    const fraction=String(abs%1000000n).padStart(6,'0').replace(/0+$/,'');
    return `${negative?'-':''}${abs/1000000n}${fraction?'.'+fraction:''}`;
  }
  function remainder(line,doc=null) {
    const cap=doc?.mode==='physical'&&doc?.status==='received'&&line.actual_quantity!==null&&line.actual_quantity!==undefined&&line.actual_quantity!==''?line.actual_quantity:line.quantity;
    const total=decimal(cap);if(total===null)return {allocated:null,remaining:null};
    let sum=0n;
    for(const allocation of line.allocations||[]){const quantity=decimal(allocation.quantity);if(quantity===null)return {allocated:null,remaining:null};sum+=quantity;}
    return {allocated:decimalText(sum),remaining:decimalText(total-sum)};
  }
  function getQueue(doc) {
    if(!queues.has(doc.id))queues.set(doc.id,{draft:clone(doc),version:doc.version,revision:0,saved:0,exists:true,inFlight:null,timer:null,error:'',conflict:false});
    else {const q=queues.get(doc.id);if(!pending(q)&&!q.inFlight&&!q.error){q.draft=clone(doc);q.version=doc.version;}}
    return queues.get(doc.id);
  }
  function pending(q){return !q.exists || q.revision>q.saved;}
  function hasPending(){return [...queues.values()].some(q => pending(q)||q.inFlight||q.error);}
  function saveSummary(){let errors=0,busy=0;for(const q of queues.values()){if(q.error)errors++;else if(pending(q)||q.inFlight)busy++;}return {errors,busy,touched:queues.size>0};}
  function persist(doc){const index=state.documents.findIndex(d=>d.id===doc.id);if(index<0)state.documents.push(doc);else state.documents[index]=doc;}
  function updateStatus() {
    const q=queues.get(state.selected);const el=$('material-save-state');
    if(q&&el){el.textContent=q.error?`保存失败，草稿仍保留：${q.error}`:q.inFlight?'正在写入本地数据库…':pending(q)?'等待自动保存…':'已保存到本地';el.dataset.state=q.error?'error':q.inFlight||pending(q)?'pending':'saved';$('material-retry').hidden=!q.error;$('material-reload').hidden=!q.conflict;}
    host?.saveChanged();
  }
  function changed(immediate=false) {
    const q=queues.get(state.selected);if(!q)return;
    q.revision++;clearTimeout(q.timer);q.timer=null;
    // Correcting validation or transport failures schedules another attempt. Conflicts require an explicit choice.
    if(!q.conflict)q.error='';
    if(!q.error){if(immediate)void pump(state.selected);else q.timer=setTimeout(()=>{q.timer=null;void pump(q.draft.id);},600);}
    updateStatus();updateEditorDerived();
  }
  async function pump(id) {
    const q=queues.get(id);if(!q||q.inFlight||q.error||!pending(q))return q?.inFlight;
    clearTimeout(q.timer);q.timer=null;
    const revision=q.revision;const snapshot=mutable(q.draft);const creating=!q.exists;
    const task=(async()=>{
      try {
        const data=await host.api(creating?'/api/materials/documents':`/api/materials/documents/${encodeURIComponent(id)}`,{method:creating?'POST':'PATCH',body:JSON.stringify(creating?{id}:{...snapshot,version:q.version})});
        const doc=data.document;if(!doc||doc.id!==id||!Number.isInteger(doc.version))throw new Error('服务响应不完整，未确认保存');
        q.exists=true;q.version=doc.version;if(!creating)q.saved=revision;q.error='';q.conflict=false;persist(doc);
        // POST retries return the existing identity; always PATCH the newest draft afterwards.
        if(!creating&&q.revision===revision)q.draft=clone(doc);else q.draft.version=doc.version;
        refreshPage();if(state.selected===id){updateEditorDerived();renderSource();renderLinks();}
        if(siteMounted)void refreshSite(siteMounted);
      }catch(error){q.conflict=error.status===409 && /version|版本/i.test(error.message);q.error=q.revision>revision&&!q.conflict?'':error.message;}
    })();
    q.inFlight=task;updateStatus();
    await task;q.inFlight=null;updateStatus();
    if(!q.error&&pending(q))return pump(id);
  }
  async function flushOne(id) {
    const q=queues.get(id);if(!q)return;
    clearTimeout(q.timer);q.timer=null;
    while(q.inFlight||pending(q)){
      if(q.error)throw new Error(`物资单据尚未保存：${q.error}`);
      if(q.inFlight)await q.inFlight;else await pump(id);
    }
    if(q.error)throw new Error(`物资单据尚未保存：${q.error}`);
  }
  async function flush(){await Promise.all([...queues.keys()].map(flushOne));}
  function retryAll(){for(const [id,q] of queues){if(q.error&&!q.conflict){q.error='';void pump(id);}}updateStatus();}
  async function load(force=false) {
    if(loading)return loading;if(state.loaded&&!force)return;
    state.loading=true;state.error='';refreshPage();
    loading=(async()=>{try{const data=await host.api('/api/materials/bootstrap');if(!Array.isArray(data.documents))throw new Error('物资数据响应不完整');state.documents=data.documents;state.legacy=data.legacy||{};state.loaded=true;}catch(error){state.error=error.message;}finally{state.loading=false;loading=null;refreshPage();}})();
    return loading;
  }
  const filtered = () => state.documents.filter(doc => {
    const f=state.filter;
    if(f.channel!=='all'&&doc.channel!==f.channel||f.mode!=='all'&&doc.mode!==f.mode||f.status!=='all'&&doc.status!==f.status)return false;
    if(f.site!=='all'&&!doc.lines.some(l=>l.allocations.some(a=>a.site_id===f.site)))return false;
    if(f.engineering_type!=='all'&&!engineeringTypes(doc).includes(f.engineering_type))return false;
    const keyword=f.keyword.trim().toLocaleLowerCase();
    return !keyword||[doc.number,doc.person,doc.source_label,projectName(doc.project_id),...(doc.lines||[]).flatMap(l=>[l.material_name,l.spec,l.unit,...l.allocations.flatMap(a=>[siteName(a.site_id),a.external_site_name,a.external_site_team,a.external_site_project,a.external_site_code,a.external_site_note])])].join(' ').toLocaleLowerCase().includes(keyword);
  });
  const siteOptions = (value,doc=null) => '<option value="">选择站点（可稍后分配）</option>'+host.sites().map(s=>`<option value="${esc(s.id)}" ${value===s.id?'selected':''}>${esc(s.name)} · ${esc(projectName(s.project_id))}${doc?.channel==='pms'&&doc.project_id&&s.project_id!==doc.project_id?'（须先编辑归属）':''}</option>`).join('');
  function pageHTML() {
    const f=state.filter;
    return `<section data-testid="materials-page"><div class="page-head"><div class="page-title-group"><span class="page-index">06</span><div><h1>物资申领</h1><p>一单多物料，按站点分配。实际领用与冲销分别记录。</p></div></div><div class="head-actions">${button('export','导出物资 CSV','secondary','data-testid="materials-export"')}${button('specs','物料标准','secondary','data-testid="materials-specs"')}${button('import-materials','批量导入申领单据','secondary','data-testid="materials-import-documents"')}${button('new','+ 新建单据','primary','data-testid="materials-new"')}</div></div><div class="material-counts stats-grid" data-testid="materials-countcards"></div><div class="source-notice materials-policy"><span class="material-policy-mark">∥</span><div><strong>实际领用 ≠ 冲销记账。</strong> 可按物料汇总跨站点冲销，无须指定原领料单；冲销不增减实际领用量。光缆单位 KM，流程节点仍由你手动办理。</div></div><section class="panel"><div class="panel-titlebar"><div class="panel-heading"><h3>申领单据</h3><span class="count-pill" id="material-result-count">0</span><span class="badge unknown" id="material-unallocated-count" data-testid="materials-unallocated-count"></span></div><span class="panel-subtitle">草稿 / 待核对 / 作废不计入确认数量</span><button type="button" class="text-button material-column-reset" data-material-action="reset-columns" title="恢复默认列宽并重新适配窗口">列宽重置</button></div><div class="toolbar material-filters"><label class="search-box"><input id="material-search" data-material-filter="keyword" type="search" value="${esc(f.keyword)}" placeholder="单据编号、物料、站点或来源…" aria-label="搜索物资单据" autocomplete="off"></label><select id="material-channel-filter" class="field-select" data-material-filter="channel" aria-label="筛选申领渠道">${opts(CHANNELS,f.channel,'<option value="all">全部渠道</option>')}</select><select id="material-mode-filter" class="field-select" data-material-filter="mode" aria-label="筛选实际领用或冲销">${opts(MODES,f.mode,'<option value="all">全部记账方式</option>')}</select><select id="material-status-filter" class="field-select" data-material-filter="status" aria-label="筛选单据状态">${opts({...STATUSES,received:'已领用 / 已冲销'},f.status,'<option value="all">全部状态</option>')}</select><select id="material-engineering-type-filter" class="field-select" data-material-filter="engineering_type" aria-label="筛选工程类型">${opts(Object.fromEntries(siteEngineeringTypes().map(v=>[v,v])),f.engineering_type,'<option value="all">全部工程类型</option>')}</select><div class="material-site-field material-site-filter-field"><input type="hidden" id="material-site-filter" data-material-filter="site" value="${esc(f.site)}"><button type="button" class="material-site-trigger" data-material-action="pick-site-filter" data-pick-mode="filter" aria-haspopup="dialog" aria-expanded="false" aria-label="筛选站点"><span class="material-site-label">${f.site==='all'?'全部站点':esc(siteName(f.site))}</span><span class="material-site-caret">▾</span></button></div>${button('reset','重置筛选','secondary')}${button('toggle-bulk-docs',state.bulkDocs.mode?'退出批量删除':'批量删除','secondary','data-testid="materials-bulk-delete"')}</div><div id="materials-list" data-testid="materials-list"></div></section><div id="material-summary" data-testid="material-quantity-summary"></div><section class="panel material-legacy" data-testid="materials-legacy"><div><span class="eyebrow">SOURCE REGISTER</span><h3>历史申领候选 · 原始来源保留</h3><p id="materials-legacy-info"></p></div><div class="material-legacy-actions">${button('history','查看五表原始来源','secondary','data-testid="materials-history"')}${button('import','一键导入待核对候选','secondary','data-testid="materials-import"')}</div></section><div id="materials-page-error" class="inline-error" role="alert" hidden></div></section>`;
  }
  const ledgerQuantityMissing = value => value === null || value === undefined || String(value).trim() === '';
  const ledgerUnit = line => String(line.unit ?? '').trim() ? line.unit : '单位待核对';
  function ledgerAllocationChip(line,sites,doc){
    const allocations=line.allocations||[];
    const unit=ledgerUnit(line);
    if(!allocations.length)return `<button type="button" class="ledger-alloc-chip is-empty" data-material-action="open-ledger-line" data-document="${esc(doc.id)}" data-line-id="${esc(line.id)}" title="尚未分配站点"><strong>未分配</strong></button>`;
    let total=0n,missing=false;const names=[];
    for(const allocation of allocations){
      const quantity=decimal(allocation.quantity);
      if(quantity===null)missing=true;else total+=quantity;
      const name=sites.get(allocation.site_id)?.name||String(allocation.external_site_name||'').trim()||'未关联站点';
      names.push(name);
    }
    const totalText=missing&&total===0n?'待核对':`${missing?'≥':''}${decimalText(total)} ${unit}`;
    const external=allocations.filter(a=>!a.site_id&&(a.external_site_name||a.external_site_team||a.external_site_project));
    const externalText=external.map(a=>[a.external_site_name,a.external_site_team,a.external_site_project].filter(Boolean).join(' ')).join('、');
    const title=names.join('、')+(externalText?' · 台账外 '+externalText:'');
    return `<button type="button" class="ledger-alloc-chip" data-material-action="open-ledger-line" data-document="${esc(doc.id)}" data-line-id="${esc(line.id)}" data-site-count="${allocations.length}" title="${esc(title)}"><strong>${allocations.length} 站</strong><span>${esc(totalText)}</span>${external.length?'<em class="ledger-alloc-external">台账外</em>':''}${external.length?`<span class="sr-only" data-testid="material-external-site">台账外 ${esc(externalText)}</span>`:''}</button>`;
  }
  // Channel uses the same tag format as status/type so the whole row reads consistently.
  const channelKind = channel => channel==='pms'?'pending':channel==='paper'?'done':'unknown';
  const DOC_STATUS_RANK={draft:0,needs_review:1,requested:2,received:3,voided:4};
  const DOC_MODE_RANK={physical:0,writeoff:1,unknown:2};
  const DOC_CHANNEL_RANK={pms:0,paper:1,pre_audit:2,unknown:3};
  const docSortValue={
    status:(d)=>DOC_STATUS_RANK[d.status]??9,
    document:(d)=>String(d.number||'').trim(),
    type:(d)=>DOC_MODE_RANK[d.mode]??9,
    channel:(d)=>DOC_CHANNEL_RANK[d.channel]??9,
    material:(d)=>String(d.lines[0]?.material_name||'').trim(),
    requested:(d)=>{let total=0;for(const line of d.lines){const quantity=decimal(line.quantity);if(quantity!==null)total+=Number(quantity)/1e6;}return total;},
    sites:(d)=>{const allocation=d.lines.flatMap(l=>l.allocations||[]).find(a=>a.site_id||String(a.external_site_name||'').trim());return allocation?(allocation.site_id?String(siteName(allocation.site_id)).trim():String(allocation.external_site_name||'').trim()):'';},
    date:(d)=>String(d.date||'').trim(),
    received:(d)=>String(d.received_date||'').trim(),
    engineering_type:(d)=>engineeringTypes(d).join('、'),
  };
  function sortedDocs(docs) {
    const {key,dir}=state.sortDocs;const get=docSortValue[key];
    if(key==='default'||!get)return docs;
    const mult=dir==='desc'?-1:1;
    return docs.slice().sort((a,b)=>{
      const va=get(a),vb=get(b);
      let cmp=typeof va==='number'&&typeof vb==='number'?va-vb:String(va).localeCompare(String(vb),'zh-CN');
      if(cmp===0)cmp=String(a.number||'').localeCompare(String(b.number||''),'zh-CN');
      return cmp*mult;
    });
  }
  function ledgerDateStack(doc){
    return `<div class="ledger-date-stack"><span class="ledger-date-line"><small>单据</small><span class="number">${esc(doc.date||'未填')}</span></span><span class="ledger-date-line"><small>领回</small><span class="number">${esc(doc.received_date||'—')}</span></span></div>`;
  }
  function ledgerDocumentHTML(doc,sites) {
    const lines=doc.lines?.length?doc.lines:[null];
    const remain=(doc.lines||[]).some(line=>{const r=remainder(line,doc);return r.remaining!==null&&decimal(r.remaining)>0n;});
    const statusKind=doc.status==='needs_review'?'unknown':doc.status==='received'?'done':doc.status==='voided'?'neutral':'pending';
    const type=doc.mode==='physical'?{label:'领实物',kind:'physical'}:doc.mode==='writeoff'?{label:'冲销单',kind:'writeoff'}:{label:'待确认',kind:'unknown'};
    const channel=CHANNELS[doc.channel]||'待确认';
    const source=doc.source_label||'本地新建';
    return `<tbody data-material-document="${esc(doc.id)}">${lines.map((line,index)=>`<tr class="material-ledger-row"${index===0?' data-testid="material-document-row"':''}${line?` data-line-id="${esc(line.id)}"`:''}>
      ${index===0?`<td class="material-ledger-status" rowspan="${lines.length}" data-testid="material-document-status" data-status="${esc(doc.status||'unknown')}">${state.bulkDocs.mode?`<label class="bulk-check"><input type="checkbox" data-bulk-document="${esc(doc.id)}" ${state.bulkDocs.ids.has(doc.id)?'checked':''} aria-label="选择单据${esc(doc.number||'')}"></label>`:''}<span class="material-ledger-type-tag material-ledger-status-tag ${statusKind}">${esc(statusLabel(doc))}</span></td><td class="material-ledger-document" rowspan="${lines.length}" title="${esc(doc.notes||'')}"><button type="button" class="record-name" data-material-action="open" data-document="${esc(doc.id)}">${esc(doc.number||'未填写申领单号')}</button><div class="ledger-doc-meta"><span class="material-ledger-type-tag material-ledger-channel-tag ${channelKind(doc.channel)}" data-testid="material-document-channel">${esc(channel)}</span><span class="material-ledger-type-tag ${type.kind}" data-testid="material-document-type" data-mode="${esc(doc.mode||'unknown')}">${type.label}</span><span class="ledger-doc-source" title="${esc(source)}">${esc(source)}</span></div><span class="sr-only" data-testid="material-document-notes">${esc(doc.notes||'')}</span>${remain?'<span class="badge unknown material-ledger-unallocated">有未分配余量</span>':''}</td>`:''}
      ${line?`<td class="material-ledger-material" data-testid="material-ledger-line" data-line-id="${esc(line.id)}"><strong class="ledger-material-name" title="${esc(line.material_name||'')}">${esc(line.material_name||'未填物料')}</strong>${line.spec?`<span class="material-ledger-spec" title="${esc(line.spec)}">${esc(line.spec)}</span>`:''}</td><td class="material-ledger-requested" data-testid="material-requested-quantity"><div class="material-ledger-number-box"><strong class="material-ledger-quantity-value${ledgerQuantityMissing(line.quantity)?' material-ledger-pending':''}">${esc(ledgerQuantityMissing(line.quantity)?'待核对':line.quantity)}</strong><span class="material-ledger-unit">${esc(ledgerUnit(line))}</span></div></td><td class="material-ledger-linked" data-testid="material-linked-sites">${ledgerAllocationChip(line,sites,doc)}</td>`:'<td class="material-ledger-material material-ledger-placeholder">尚无物料明细</td><td class="material-ledger-requested material-ledger-placeholder">—</td><td class="material-ledger-linked material-ledger-pending" data-testid="material-linked-sites">未分配</td>'}
      ${index===0?`<td class="material-ledger-date" rowspan="${lines.length}">${ledgerDateStack(doc)}</td><td class="material-ledger-engineering-type" rowspan="${lines.length}" data-engineering-type="${esc(engineeringTypes(doc).join('、'))}">${engineeringTypes(doc).length?`<span class="material-ledger-type-tag neutral">${esc(engineeringTypes(doc).join('、'))}</span>`:'<span class="material-ledger-empty-type">—</span>'}</td><td class="material-ledger-action" rowspan="${lines.length}"><button type="button" class="ledger-open-button" data-material-action="open" data-document="${esc(doc.id)}" title="打开单据" aria-label="打开物资单据${esc(doc.number)}">打开 <span aria-hidden="true">›</span></button></td>`:''}
    </tr>`).join('')}</tbody>`;
  }
  function materialSummary(docs) {
    const groups = new Map();
    for (const doc of docs) {
      for (const line of doc.lines || []) {
        const name = (line.material_name || '').trim() || '未填物料';
        const spec = (line.spec || '').trim();
        const unit = ledgerUnit(line);
        const key = name + '|' + spec + '|' + unit;
        const group = groups.get(key) || {name, spec, unit, total: 0n, lines: 0, documents: new Set()};
        const quantity = decimal(line.quantity);
        if (quantity !== null) group.total += quantity;
        group.lines += 1;
        group.documents.add(doc.id);
        groups.set(key, group);
      }
    }
    return [...groups.values()].sort((a, b) => b.name.localeCompare(a.name, 'zh-CN') || b.spec.localeCompare(a.spec, 'zh-CN') || b.unit.localeCompare(a.unit, 'zh-CN'));
  }
  function renderMaterialSummary(docs) {
    const target = $('material-summary');
    if (!target) return;
    const groups = materialSummary(docs);
    if (!groups.length) {
      target.innerHTML = '';
      return;
    }
    target.innerHTML = `<section class="panel material-summary-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>当前筛选物料汇总</h3><span class="count-pill">${groups.length} 种物料 / 规格</span></div><span class="panel-subtitle">按物料名称 + 规格 + 单位合计；数量待核对的行不计入合计</span></div><div class="table-wrap"><table class="ledger-table material-summary-table" data-testid="material-summary-table"><thead><tr><th scope="col">物料名称</th><th scope="col">规格</th><th scope="col">单位</th><th scope="col">合计数量</th><th scope="col">明细行</th><th scope="col">单据</th></tr></thead><tbody>${groups.map(group => `<tr><td><strong>${esc(group.name)}</strong></td><td>${group.spec ? esc(group.spec) : '—'}</td><td>${esc(group.unit)}</td><td class="number"><strong>${esc(decimalText(group.total))}</strong></td><td class="number">${group.lines}</td><td class="number">${group.documents.size}</td></tr>`).join('')}</tbody></table></div></section>`;
  }
  function refreshPage() {
    if(!host?.isView()||!document.querySelector('[data-testid="materials-page"]'))return;
    const docs=sortedDocs(filtered());const count=(test,label,value,foot,kind='')=>`<article class="stat-card ${kind}" data-testid="${test}"><div class="stat-heading">${label}</div><strong class="stat-value">${value}<small>单</small></strong><div class="stat-foot">${foot}</div></article>`;
    document.querySelector('.material-counts').innerHTML=count('materials-count-total','当前筛选单据',docs.length,'按单据计数，不混加物料单位')+count('materials-count-requested','已申领未领取',docs.filter(d=>d.status==='requested').length,'已申领、尚未实际领用','pending')+count('materials-count-physical','已领用 · 实物',docs.filter(d=>d.status==='received'&&d.mode==='physical').length,'仅确认的实际领用单','blue')+count('materials-count-writeoff','已冲销 · 记账',docs.filter(d=>d.status==='received'&&d.mode==='writeoff').length,'不增加 / 抵减实际领用','teal')+count('materials-count-review','待核对',docs.filter(d=>d.status==='needs_review').length,'数量未知不等于已确认 0','amber');
    renderMaterialSummary(docs);
    $('material-result-count').textContent=String(docs.length);
    const unallocated=docs.filter(doc=>doc.lines.some(line=>{const r=remainder(line,doc);return r.remaining!==null&&decimal(r.remaining)>0n;})).length;
    $('material-unallocated-count').textContent=`有未分配余量 ${unallocated} 单`;
    const sites=new Map(host.sites().map(site=>[site.id,site]));
    const prefs=columnPrefs();
    const tableStyle=prefs?` style="width:${COLUMN_DEFS.reduce((sum,def)=>sum+prefs[def.key],0)}px"`:'';
    const colgroup=COLUMN_DEFS.map(def=>`<col class="material-col-${def.key}" data-col="${def.key}"${prefs?` style="width:${prefs[def.key]}px"`:''}>`).join('');
    const headers=COLUMN_DEFS.map(def=>{const active=def.sortKey&&state.sortDocs.key===def.sortKey;const label=def.sortKey?`<button type="button" class="th-sort${active?' is-active':''}" data-material-action="sort-docs" data-sort="${def.sortKey}" aria-label="按${esc(def.label)}排序">${esc(def.label)}</button>`:(def.label?esc(def.label):'<span class="sr-only">操作</span>');const aria=def.sortKey?` aria-sort="${active?(state.sortDocs.dir==='asc'?'ascending':'descending'):'none'}" data-sort-key="${def.sortKey}"`:'';return `<th scope="col"${aria}>${label}${def.key==='action'?'':`<span class="material-col-resize" role="separator" tabindex="0" aria-orientation="vertical" data-col="${def.key}" aria-label="调整“${esc(def.label)}”列宽（拖动或左右方向键）"></span>`}</th>`;}).join('');
    $('materials-list').innerHTML=state.loading?'<div class="material-empty" role="status">正在读取本地物资单据…</div>':state.error?`<div class="material-empty"><p>无法读取物资单据：${esc(state.error)}</p>${button('reload','重新连接')}</div>`:docs.length?`${state.bulkDocs.mode?`<div class="ledger-bulkbar" role="region" aria-label="批量删除单据"><span>已选 <strong class="number" id="bulk-doc-count">${state.bulkDocs.ids.size}</strong> 张</span><button type="button" class="text-button" data-material-action="select-visible-docs">全选当前</button><button type="button" class="button" data-material-action="open-bulk-status" ${state.bulkDocs.ids.size?'':'disabled'}>批量改状态</button><button type="button" class="button danger" data-material-action="delete-bulk-docs" ${state.bulkDocs.ids.size?'':'disabled'}>删除所选</button><button type="button" class="text-button" data-material-action="exit-bulk-docs">取消</button><span class="bulk-hint">删除前自动本地备份，可恢复</span></div>`:''}<div class="table-wrap material-ledger-wrap"><table class="ledger-table material-table${prefs?' is-resized':''}"${tableStyle}><caption class="sr-only">按申领单分组，逐项展示申领物料、申领数量与全部已关联站点。申领数量不等于实领数量或未分配余量。</caption><colgroup>${colgroup}</colgroup><thead><tr>${headers}</tr></thead>${docs.map(doc=>ledgerDocumentHTML(doc,sites)).join('')}</table></div>`:'<div class="material-empty"><h3>暂无匹配的物资单据</h3><p>新建申领单，或导入本地历史候选后逐单核对。待核对记录不计入确认数量。</p></div>';
    const legacy=state.legacy;const info=$('materials-legacy-info');info.textContent=legacy.available?`${legacy.source_name||'历史来源'} · ${legacy.document_count??'—'} 个候选 / ${legacy.raw_row_count??'—'} 行来源。所有候选以“待核对”导入，不直接确认领用。`:'未发现打包的历史候选文件；不会读取任意本机路径。';
    const importButton=document.querySelector('[data-material-action="import"]');importButton.disabled=state.importing||!legacy.available||!!legacy.imported;importButton.textContent=state.importing?'正在导入…':legacy.imported?'历史候选已导入':'一键导入待核对候选';
    document.querySelector('[data-testid="materials-export"]').disabled=state.exporting;
    if(typeof window.fitScrollTables==='function')requestAnimationFrame(window.fitScrollTables);
  }
  function renderHistory() {
    const body=$('material-history-body');const sheetSelect=$('material-history-sheet');
    body.setAttribute('aria-busy',String(history.loading));sheetSelect.disabled=history.loading||!history.rows;
    if(history.loading){$('material-history-count').textContent='正在读取全部原始来源…';body.innerHTML='<div class="material-empty" role="status">正在读取五表原始记录…</div>';return;}
    if(history.error){$('material-history-count').textContent='来源尚未加载';body.innerHTML=`<div class="inline-error" role="alert">读取原始来源失败：${esc(history.error)} ${button('retry-history','重试读取','secondary','data-testid="material-history-retry"')}</div>`;return;}
    const rows=history.rows||[];const sheets=[...new Set(rows.map(row=>String(row.sheet??'未知工作表')))];
    if(history.sheet!=='*'&&!sheets.includes(history.sheet))history.sheet='*';
    sheetSelect.innerHTML='<option value="*">全部工作表</option>'+sheets.map(sheet=>`<option value="${esc(sheet)}" ${history.sheet===sheet?'selected':''}>${esc(sheet)}（${rows.filter(row=>String(row.sheet??'未知工作表')===sheet).length} 行）</option>`).join('');
    sheetSelect.value=history.sheet;
    const visible=history.sheet==='*'?rows:rows.filter(row=>String(row.sheet??'未知工作表')===history.sheet);
    $('material-history-count').textContent=`全部 ${rows.length} 行原始来源 · ${sheets.length} 个工作表 · 当前显示 ${visible.length} 行`;
    $('material-history-source').textContent=`${history.source.name||history.source.source_name||'历史申领来源'}${history.source.sha256?' · SHA256 '+history.source.sha256:''}`;
    body.innerHTML=visible.length?visible.map(row=>`<details class="material-history-row" data-testid="material-history-row" data-history-sheet="${esc(row.sheet??'未知工作表')}" data-history-row="${esc(row.row)}"><summary><strong>${esc(row.sheet??'未知工作表')}</strong><span>第 ${esc(row.row)} 行</span><small>${row.document_ids?.length?`关联 ${esc(row.document_ids.length)} 个候选单据`:'参考行 · 未关联候选'}</small></summary><pre data-testid="material-history-values">${esc(JSON.stringify(row.cells??null,null,2))}</pre></details>`).join(''):'<div class="material-empty">暂无可展示的原始来源行。</div>';
    body.scrollTop=0;
  }
  async function loadHistory() {
    if(history.loading)return;history.loading=true;history.error='';renderHistory();
    try {
      const data=await host.api('/api/materials/history');
      if(!Array.isArray(data.rows))throw new Error('原始来源响应不完整');
      history.rows=data.rows;history.source=data.source||{};
    }catch(error){history.error=error.message;}
    finally{history.loading=false;renderHistory();}
  }
  function openHistory() {
    history.returnFocus=document.activeElement;history.sheet='*';
    const dialog=$('material-history-dialog');if(!dialog.open)dialog.showModal();
    $('material-history-body').scrollTop=0;
    if(history.rows&&!history.error)renderHistory();else void loadHistory();
    $('material-history-sheet').focus({preventScroll:true});
  }
  function closeHistory(){if($('material-history-dialog').open)$('material-history-dialog').close();}
  function initHistory() {
    $('material-history-sheet').addEventListener('change',event=>{history.sheet=event.target.value;renderHistory();});
    $('material-history-dialog').addEventListener('cancel',event=>{event.preventDefault();closeHistory();});
    $('material-history-dialog').addEventListener('close',()=>{const trigger=history.returnFocus?.isConnected?history.returnFocus:document.querySelector('[data-testid="materials-history"]');trigger?.focus({preventScroll:true});});
  }
  function showPageError(message){const el=$('materials-page-error');if(el){el.hidden=!message;el.textContent=message;}if(message)host.toast(message,true);}
  // Standard material catalog from the provided correspondence table; extendable without touching existing lines.
  async function loadSpecs() {
    specs.loading=true;specs.error='';renderSpecs();
    try{const data=await host.api('/api/materials/specs');if(!Array.isArray(data.specs))throw new Error('物料标准响应不完整');specs.items=data.specs;fillSpecDatalists();refreshEditorSpecs();}
    catch(error){specs.error=error.message;}
    finally{specs.loading=false;renderSpecs();}
  }
  const namePicker={open:false,input:null,active:0,items:[]};
  function materialNames(){return [...new Set(specs.items.map(s=>s.name))].sort((a,b)=>a.localeCompare(b,'zh-CN'));}
  function positionNamePicker(){
    const input=namePicker.input;if(!input)return;
    const panel=$('material-name-picker'),rect=input.getBoundingClientRect();
    panel.style.left=Math.round(rect.left)+'px';panel.style.top=Math.round(rect.bottom+4)+'px';
    panel.style.width=Math.max(Math.round(rect.width),240)+'px';
  }
  function renderNameOptions(){
    const input=namePicker.input;if(!input)return;
    const keyword=String(input.value||'').trim().toLocaleLowerCase();
    namePicker.items=materialNames().filter(name=>!keyword||name.toLocaleLowerCase().includes(keyword)).slice(0,60);
    namePicker.active=Math.min(namePicker.active,Math.max(0,namePicker.items.length-1));
    const panel=$('material-name-picker'),options=$('material-name-options');
    if(!namePicker.items.length){panel.hidden=true;return;}
    options.innerHTML=namePicker.items.map((name,index)=>{
      const count=specIndex.get(name)?.length||0;
      return `<button type="button" class="project-option${index===namePicker.active?' is-selected':''}" role="option" aria-selected="${index===namePicker.active}" data-material-name="${esc(name)}"><span class="project-option-copy"><strong>${esc(name)}</strong><small>${count} 个规格标准</small></span></button>`;
    }).join('');
    namePicker.open=true;panel.hidden=false;positionNamePicker();
  }
  function openNamePicker(input){
    namePicker.input=input;namePicker.active=0;renderNameOptions();
  }
  function closeNamePicker(){
    namePicker.open=false;namePicker.input=null;
    const panel=$('material-name-picker');if(panel)panel.hidden=true;
  }
  function chooseMaterialName(name){
    const input=namePicker.input;if(!input)return;
    input.value=name;input.dispatchEvent(new Event('input',{bubbles:true}));
    closeNamePicker();input.focus({preventScroll:true});
  }
  function fillSpecDatalists(){
    specIndex.clear();
    for(const item of specs.items){if(!specIndex.has(item.name))specIndex.set(item.name,[]);specIndex.get(item.name).push({spec:item.spec,unit:item.unit});}
    const names=[...new Set(specs.items.map(s=>s.name))].sort((a,b)=>a.localeCompare(b,'zh-CN'));
    const list=$('material-names');if(list)list.innerHTML=names.map(n=>`<option value="${esc(n)}">`).join('');
  }
  function renderSpecs() {
    const el=$('material-specs-list');if(!el)return;
    el.setAttribute('aria-busy',String(specs.loading));
    if(specs.loading&&!specs.items.length){el.innerHTML='<p class="material-specs-empty" role="status">正在读取物料标准…</p>';return;}
    if(specs.error){el.innerHTML=`<p class="inline-error" role="alert">读取物料标准失败：${esc(specs.error)} ${button('retry-specs','重试读取')}</p>`;return;}
    if(!specs.items.length){el.innerHTML='<p class="material-specs-empty">暂无物料标准。</p>';return;}
    el.innerHTML=`<div class="material-specs-scroll"><table class="site-material-table material-specs-table"><caption class="sr-only">物料标准名称、规格与单位</caption><colgroup><col class="material-specs-col-name"><col class="material-specs-col-spec"><col class="material-specs-col-unit"><col class="material-specs-col-action"></colgroup><thead><tr><th scope="col">标准名称</th><th scope="col">规格</th><th scope="col">单位</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead><tbody>${specs.items.map(s=>`<tr data-testid="material-spec-row" data-spec-id="${esc(s.id)}"><td>${esc(s.name)}</td><td>${esc(s.spec)}</td><td>${esc(s.unit)}</td><td><button type="button" class="text-button material-remove" data-material-action="delete-spec" data-spec-id="${esc(s.id)}" aria-label="删除标准 ${esc(s.name)} ${esc(s.spec)}">删除</button></td></tr>`).join('')}</tbody></table></div>`;
  }
  function openSpecs() {
    specs.returnFocus=document.activeElement;
    const dialog=$('material-specs-dialog');if(!dialog.open)dialog.showModal();
    if(specs.items.length&&!specs.error)renderSpecs();else void loadSpecs();
    $('spec-name').focus({preventScroll:true});
  }
  function closeSpecs(){if($('material-specs-dialog').open)$('material-specs-dialog').close();}
  async function submitSpec(event) {
    event.preventDefault();
    const form=event.target;const error=$('material-specs-error');
    const name=$('spec-name').value.trim(),spec=$('spec-spec').value.trim(),unit=$('spec-unit').value.trim();
    if(!name||!spec||!unit){if(error){error.hidden=false;error.textContent='名称、规格、单位均需填写。';}return;}
    const submit=$('spec-add');submit.disabled=true;
    try{const data=await host.api('/api/materials/specs',{method:'POST',body:JSON.stringify({name,spec,unit})});if(!data.spec||data.spec.name!==name)throw new Error('服务响应不完整，未确认新增');if(error)error.hidden=true;form.reset();specs.items.push(data.spec);specs.items.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN')||a.spec.localeCompare(b.spec,'zh-CN'));fillSpecDatalists();renderSpecs();host.toast('物料标准已新增');$('spec-name').focus({preventScroll:true});}
    catch(err){if(error){error.hidden=false;error.textContent=err.message;}host.toast(err.message,true);}
    finally{submit.disabled=false;}
  }
  async function deleteSpec(id) {
    const item=specs.items.find(s=>s.id===id);if(!item)return;
    if(!window.confirm(`删除物料标准“${item.name} / ${item.spec} / ${item.unit}”？已用于明细的标准会被拒绝删除。`))return;
    try{await host.api(`/api/materials/specs/${encodeURIComponent(id)}`,{method:'DELETE'});specs.items=specs.items.filter(s=>s.id!==id);fillSpecDatalists();renderSpecs();host.toast('物料标准已删除');}
    catch(error){host.toast(error.message,true);}
  }
  function initSpecs() {
    $('material-specs-form').addEventListener('submit',submitSpec);
    $('material-specs-dialog').addEventListener('cancel',event=>{event.preventDefault();closeSpecs();});
    $('material-specs-dialog').addEventListener('close',()=>{const trigger=specs.returnFocus?.isConnected?specs.returnFocus:document.querySelector('[data-testid="materials-specs"]');trigger?.focus({preventScroll:true});});
  }
  function mountPage(){refreshPage();void load();if(!specs.items.length&&!specs.loading)void loadSpecs();}
  function field(name,label,value,type='text',extra='',cls='') {return `<div class="form-field ${type==='textarea'?'full':''} ${cls}"><label for="material-${name}">${label}</label>${type==='textarea'?`<textarea id="material-${name}" data-material-field="${name}" rows="2" ${extra}>${esc(value)}</textarea>`:`<input id="material-${name}" data-material-field="${name}" type="${type}" value="${esc(value)}" ${extra}>`}</div>`;}
  function renderEditor() {
    const q=queues.get(state.selected);if(!q)return;const doc=q.draft;
    closeAllocation();
    $('material-delete').hidden=!q.exists;
    $('material-title').textContent=doc.number||'新建物资单据';
    $('material-body').innerHTML=`<div class="record-id"><span>稳定单据 ID <code>${esc(doc.id)}</code></span><span>版本 <b id="material-version">${esc(q.version??'待创建')}</b></span></div><section class="drawer-section"><h3 class="section-title">单据信息 <span>REQUISITION RECORD</span></h3><div class="form-grid material-record-grid">${field('number','外部单据编号',doc.number,'text','placeholder="纸质可空；PMS 确认单必填" maxlength="200"','material-half')}${field('person','领料人',doc.person,'text','','material-half')}<div class="form-field"><label for="material-channel">申领渠道</label><select id="material-channel" data-material-field="channel">${opts(CHANNELS,doc.channel)}</select></div><div class="form-field"><label for="material-mode">记账方式</label><select id="material-mode" data-material-field="mode">${opts(MODES,doc.mode)}</select></div><div class="form-field"><label for="material-status">单据状态（记录事实，非审批）</label><select id="material-status" data-material-field="status">${opts({...STATUSES,received:doc.mode==='writeoff'?'已冲销':'已领用'},doc.status)}</select></div>${field('date','单据日期',doc.date,'date')}${field('received_date','领回实物日期（可空）',doc.received_date,'date')}<div class="form-field full"><label for="material-project-trigger">本单关联工程（可空；PMS 确认单须选择）</label><div class="material-site-field"><input type="hidden" id="material-project_id" data-material-field="project_id" value="${esc(doc.project_id||'')}"><button id="material-project-trigger" type="button" class="material-site-trigger" data-material-action="pick-project" data-pick-mode="project" aria-haspopup="dialog" aria-expanded="false" aria-label="搜索选择关联工程"><span class="material-site-label">${doc.project_id?esc(projectLabel(doc.project_id)):'未关联正式项目（点击搜索）'}</span><span class="material-site-caret">▾</span></button></div></div>${field('notes','单据备注（选填）',doc.notes,'textarea')}</div><div class="material-context" id="material-context"></div></section><section class="drawer-section"><div class="material-section-head"><h3 class="section-title">物料与站点分配 <span>MATERIAL ALLOCATION</span></h3>${button('add-line','+ 添加物料','secondary','data-testid="material-add-line"')}</div><p class="workflow-explainer">同一单可含多个物料，每项可分配多个站点。实物已领用单按实领数分配；实领留空同申领，明确 0 表示未领，亦可填部分数量。未分配余量单列。其他物料请明确单位。</p><div id="material-lines" data-testid="material-lines"></div><div class="material-new-site">${button('new-site','+ 新增未归属站点','secondary','data-testid="material-new-site"')}<span>先建档再选择；以后在站点编辑中绑定项目，沿用原 UUID。</span></div></section><section class="drawer-section"><h3 class="section-title">关联单据（选填） <span>REFERENCES ONLY</span></h3><p class="workflow-explainer">可关联正式单或原纸质 / 预审单，仅建立参考关系，不移动数量。不必选择原领料单即可跨站点冲销。</p><div class="material-link-add"><select id="material-related-select" aria-label="选择可选关联单据"><option value="">选择关联单据…</option>${state.documents.filter(d=>d.id!==doc.id).map(d=>`<option value="${esc(d.id)}">${esc(d.number||'无编号')} · ${esc(CHANNELS[d.channel])} · ${esc(statusLabel(d))}</option>`).join('')}</select>${button('link','建立关联','secondary','data-testid="material-add-link"')}</div><div id="material-links" data-testid="material-links"></div></section><section class="drawer-section material-source-section" data-testid="material-source"><div class="material-source-head"><h3 class="section-title">来源与冲突信息 <span>SOURCE EVIDENCE</span></h3>${q.exists?`<button class="text-button danger-text" type="button" data-material-action="delete">删除单据</button>`:''}</div><div id="material-source"></div></section>`;
    $('material-status-pill')?.remove();
    const statusPill=document.createElement('span');
    statusPill.id='material-status-pill';
    statusPill.className=`material-status-pill ${doc.status||'draft'}`;
    statusPill.textContent=statusLabel(doc);
    $('material-header-meta')?.remove();
    const headerMeta=document.createElement('span');
    headerMeta.id='material-header-meta';
    headerMeta.className='material-header-meta';
    headerMeta.textContent=`${CHANNELS[doc.channel]||'渠道待填'} · ${MODES[doc.mode]||'记账待填'}`;
    $('material-title')?.after(headerMeta);
    headerMeta.after(statusPill);
    renderLines();renderLinks();renderSource();
    const recordId=$('material-body')?.querySelector('.record-id');
    if(recordId){recordId.classList.add('material-source-record-id');$('material-source')?.prepend(recordId);}
    buildMaterialRail();
    updateEditorDerived();updateStatus();$('material-body').scrollTop=0;
  }
  const siteLabel = id => id ? siteName(id) : '选择站点（可搜索）';
  const projectLabel = id => {const p=host.projects().find(item=>item.id===id);return p?(p.code?`${p.code} · ${p.name}`:p.name):'';};
  const projectOptionLabel = p => p.code?`${p.code} · ${p.name}`:p.name;
  function allocationHTML(allocation,line,doc) {const linked=!!(allocation.site_id&&allocation.site_id.trim()!=='');const externalName=String(allocation.external_site_name||'').trim();const external=!linked&&(!!externalName||externalOpen.has(allocation.id));const field=(key,placeholder)=>`<input type="text" data-allocation-field="${key}" value="${esc(allocation[key]||'')}" placeholder="${placeholder}" aria-label="${placeholder}">`;return `<div class="material-allocation${external?' is-external':''}" data-allocation-id="${esc(allocation.id)}" data-testid="material-allocation"><div class="material-site-field"><input type="hidden" data-allocation-field="site_id" value="${esc(allocation.site_id||'')}"><button type="button" class="material-site-trigger${linked||external?'':' is-empty'}" data-material-action="pick-site" aria-haspopup="dialog" aria-expanded="false" aria-label="选择分配站点，支持按名称、编码或项目搜索"><span class="material-site-label">${esc(linked?siteLabel(allocation.site_id):external?'台账外施工站点（不关联台账）':'选择站点（可搜索）')}</span><span class="material-site-caret" aria-hidden="true">▾</span></button></div><label><span class="sr-only">站点分配数量</span><input type="text" inputmode="decimal" data-allocation-field="quantity" value="${esc(allocation.quantity)}" placeholder="分配数量" aria-label="站点分配数量"></label><span class="material-unit-copy">${esc(line.unit||'单位待填')}</span>${allocation.site_id?`<button type="button" class="text-button" data-material-action="edit-allocation-site" aria-label="编辑分配站点归属">编辑站点</button>`:''}<button type="button" class="text-button material-remove" data-material-action="remove-allocation" aria-label="移除此站点分配">移除</button><div class="material-external-fields" ${external?'':'hidden'}>${field('external_site_name','台账外施工站点名称*')}${field('external_site_team','施工队/接收人')}${field('external_site_project','项目名称')}${field('external_site_code','站点编码（可空）')}${field('external_site_note','备注')}<button type="button" class="text-button" data-material-action="toggle-external-allocation">改回台账站点</button></div></div>`;}
  // Searchable site picker: 392+ sites must never be dumped into one unsearchable native select.
  const sitePicker = {open:false,row:null,keyword:'',results:[],active:0,returnFocus:null,mode:'allocation'};
  function sitePickerResults(keyword=''){
    const needle=keyword.trim().toLocaleLowerCase();
    if(sitePicker.mode==='project')return host.projects().filter(p=>!needle||[p.name,p.code].join(' ').toLocaleLowerCase().includes(needle));
    return host.sites().filter(site=>!needle||[site.name,site.code,projectName(site.project_id)].join(' ').toLocaleLowerCase().includes(needle));
  }
  const sitePickerEntries=()=>{const clear=sitePicker.mode==='filter'?[{id:'',name:'全部站点（清除站点筛选）',code:'',project_id:null,clear:true}]:sitePicker.mode==='project'?[{id:'',name:'未关联正式项目（清除关联）',code:'',project_id:null,clear:true}]:sitePicker.mode==='allocation'?[{id:'__external__',name:'＋ 使用台账外施工站点（不关联台账）',code:'',project_id:null,external:true}]:[];return clear.concat(sitePicker.results).slice(0,80);};
  function renderSitePicker(){
    const list=$('material-site-options');if(!list)return;
    const results=sitePickerEntries();
    list.innerHTML=results.length?results.map((site,index)=>`<div class="project-option${index===sitePicker.active?' is-selected':''}" role="option" data-material-action="choose-site" data-site-id="${esc(site.id)}" data-index="${index}" aria-selected="${index===sitePicker.active}"><span class="project-option-copy"><strong>${esc(site.name)}</strong>${site.clear?'':`<small>${sitePicker.mode==='project'?esc(projectOptionLabel(site)):site.external?'转交施工 · 物料仍在本申领单':esc(site.code||'无来源编码')+' · '+esc(projectName(site.project_id))}</small>`}</span></div>`).join(''):'<p class="project-search-empty">没有匹配的站点，试试其他关键字。</p>';
    $('material-site-count').textContent=(sitePicker.mode==='project'?`共 ${sitePicker.results.length} 个项目`:`共 ${sitePicker.results.length} 个站点`)+(sitePicker.results.length>80?'（显示前80个，继续输入可缩小范围）':'');
    const active=list.querySelector('.project-option.is-selected');if(active)active.scrollIntoView({block:'nearest'});
  }
  function positionSitePicker(){
    const picker=$('material-site-picker'),trigger=sitePicker.returnFocus;if(!picker||!trigger||!trigger.isConnected)return;
    const rect=trigger.getBoundingClientRect(),width=Math.min(470,window.innerWidth-24);
    picker.style.width=width+'px';
    const height=Math.min(470,picker.offsetHeight||360);
    let left=Math.min(Math.max(12,rect.left),window.innerWidth-width-12);
    let top=rect.bottom+6;if(top+height>window.innerHeight-12)top=Math.max(12,rect.top-height-6);
    picker.style.left=left+'px';picker.style.top=top+'px';
  }
  function openSitePicker(button){
    const pickMode=button.dataset.pickMode==='filter'?'filter':button.dataset.pickMode==='project'?'project':'allocation';
    const filterMode=pickMode==='filter';
    const row=pickMode==='allocation'?button.closest('[data-allocation-id]'):null;if(pickMode==='allocation'&&!row)return;
    const picker=$('material-site-picker');
    // Top-layer rule: inside the modal drawer the picker paints above it; page-level filters live on
    // body while the drawer is closed.
    const parent=filterMode?document.body:document.querySelector('#material-drawer');
    if(parent&&picker.parentElement!==parent)parent.appendChild(picker);
    picker.hidden=false;button.setAttribute('aria-expanded','true');
    sitePicker.mode=pickMode;
    sitePicker.open=true;sitePicker.row=row;sitePicker.keyword='';sitePicker.active=0;sitePicker.returnFocus=button;
    sitePicker.results=sitePickerResults('');
    $('material-site-picker-title').innerHTML=filterMode?'按站点筛选<span>SEARCHABLE · 搜索名称/编码/项目</span>':pickMode==='project'?'选择关联工程<span>SEARCHABLE · 搜索项目名称/编号</span>':'选择分配站点<span>SEARCHABLE · 搜索名称/编码/项目</span>';
    $('material-site-search').value='';renderSitePicker();positionSitePicker();
    $('material-site-search').focus({preventScroll:true});
  }
  function closeSitePicker(restore=true){
    const picker=$('material-site-picker');if(!picker||!sitePicker.open)return;
    sitePicker.open=false;picker.hidden=true;
    const trigger=sitePicker.returnFocus;if(trigger&&trigger.isConnected){trigger.setAttribute('aria-expanded','false');if(restore)trigger.focus({preventScroll:true});}
    sitePicker.row=null;sitePicker.returnFocus=null;
  }
  function switchAllocationMode(row,mode){
    if(!row)return;
    const q=queues.get(state.selected);if(!q)return;
    const line=q.draft.lines.find(l=>l.id===row.closest('[data-line-id]')?.dataset.lineId);if(!line)return;
    const allocation=line.allocations.find(a=>a.id===row.dataset.allocationId);if(!allocation)return;
    if(mode==='external'){allocation.site_id='';externalOpen.add(allocation.id);}
    else {externalOpen.delete(allocation.id);allocation.external_site_name='';allocation.external_site_code='';allocation.external_site_team='';allocation.external_site_project='';allocation.external_site_note='';}
    renderLines();
    const fresh=$('material-lines')?.querySelector('[data-allocation-id="'+allocation.id+'"]');
    if(fresh&&mode==='external')fresh.querySelector('[data-allocation-field="external_site_name"]')?.focus({preventScroll:true});
    changed(true);
  }
  function chooseSite(siteId){
    if(sitePicker.mode==='allocation'&&siteId==='__external__'){switchAllocationMode(sitePicker.row,'external');closeSitePicker();return;}
    if(sitePicker.mode==='project'){
      const trigger=sitePicker.returnFocus;
      const input=$('material-project_id');
      if(input){input.value=siteId||'';input.dispatchEvent(new Event('input',{bubbles:true}));}
      closeSitePicker();
      const label=trigger?.querySelector('.material-site-label');if(label)label.textContent=siteId?projectLabel(siteId):'未关联正式项目（点击搜索）';
      return;
    }
    if(sitePicker.mode==='filter'){
      const trigger=sitePicker.returnFocus;
      state.filter.site=siteId||'all';const field=$('material-site-filter');if(field)field.value=siteId||'all';closeSitePicker();
      const label=trigger?.querySelector('.material-site-label');if(label)label.textContent=siteId?siteName(siteId):'全部站点';
      refreshPage();return;
    }
    const row=sitePicker.row;if(!row)return;
    const input=row.querySelector('[data-allocation-field="site_id"]');if(!input)return;
    if(siteId){const q=queues.get(state.selected);const line=q&&q.draft.lines.find(l=>l.id===row.closest('[data-line-id]')?.dataset.lineId);const allocation=line&&line.allocations.find(a=>a.id===row.dataset.allocationId);if(allocation){externalOpen.delete(allocation.id);allocation.external_site_name='';allocation.external_site_code='';allocation.external_site_team='';allocation.external_site_project='';allocation.external_site_note='';}}
    input.value=siteId||'';input.dispatchEvent(new Event('input',{bubbles:true}));
    closeSitePicker();
  }
  // Standard specs follow the selected material name; unknown names keep a free-text field.
  function specChoices(name){return specIndex.get(name)||[];}
  function catalogUnit(name,spec){const hit=specChoices(name).find(s=>s.spec===spec);if(!hit)return '';return name===GLASS_NAME&&hit.unit==='公里'?'KM':hit.unit;}
  function specFieldHTML(line) {
    const choices=specChoices(line.material_name);
    if(!choices.length)return `<input type="text" data-line-field="spec" value="${esc(line.spec)}" placeholder="${specIndex.size?'先选标准名称或自定义名称':'如：24芯'}" aria-label="物料规格">`;
    const known=new Set(choices.map(s=>s.spec));
    const custom=line.spec&&!known.has(line.spec)?`<option value="${esc(line.spec)}" selected>${esc(line.spec)}（自定义）</option>`:'';
    return `<select data-line-field="spec" aria-label="物料规格（标准规格）"><option value="">选择标准规格…</option>${choices.map(s=>`<option value="${esc(s.spec)}" ${line.spec===s.spec?'selected':''}>${esc(s.spec)}（${esc(s.unit)}）</option>`).join('')}${custom}</select>`;
  }
  function refreshSpecField(article,line) {
    const control=article?.querySelector('[data-line-field="spec"]');if(!control)return;
    control.outerHTML=specFieldHTML(line);
  }
  function refreshEditorSpecs() {
    const q=queues.get(state.selected);if(!q||!$('material-drawer')?.open)return;
    for(const article of $('material-lines').querySelectorAll('[data-testid=material-line]')){const line=q.draft.lines.find(l=>l.id===article.dataset.lineId);if(line)refreshSpecField(article,line);}
  }
  const GLASS_NAME='光缆';
  function allocationChipText(line){
    const count=line.allocations.length;
    if(!count)return '分配站点';
    return `${count} 站 · ${lineAutoSum(line)??'—'} ${line.unit||''}`.trim();
  }
  function renderLines() {
    const doc=queues.get(state.selected)?.draft;if(!doc)return;
    const head=`<div class="material-table-head" aria-hidden="true"><span>物料名称</span><span>规格</span><span>单位</span><span>本单数量</span><span>实领数量</span><span>分配</span><span></span></div>`;
    const rows=doc.lines.map((line,index)=>`<article class="material-row" data-line-id="${esc(line.id)}" data-testid="material-line"><label class="material-cell material-cell-name"><span class="sr-only">物料名称</span><input type="text" data-line-field="material_name" value="${esc(line.material_name)}" placeholder="如：光缆" autocomplete="off" aria-label="物料名称" aria-autocomplete="list"></label><label class="material-cell"><span class="sr-only">规格</span>${specFieldHTML(line)}</label><label class="material-cell"><span class="sr-only">单位</span><input type="text" data-line-field="unit" value="${esc(line.unit)}" list="material-units" placeholder="KM / 个…" aria-label="物料单位" title="光缆等按 KM 填写，如 1.429" maxlength="30"></label><label class="material-cell"><span class="sr-only">本单数量</span><input type="text" inputmode="decimal" data-line-field="quantity" value="${esc(lineAutoSum(line)!==null?lineAutoSum(line):line.quantity)}"${lineAutoSum(line)!==null?' readonly title="按已分配站点自动汇总；如需改总量请调整站点分配"':''} placeholder="可留空" aria-label="物料总数量"></label><label class="material-cell material-actual-field" data-actual-field title="留空表示同申领数量；填 0 表示未领"><span class="sr-only">实领数量</span><input type="text" inputmode="decimal" data-line-field="actual_quantity" value="${esc(line.actual_quantity)}" placeholder="留空=申领" aria-label="物料实领数量"></label><div class="material-cell material-cell-alloc"><button type="button" class="material-alloc-chip" data-material-action="open-allocation" aria-label="编辑 ${esc(line.material_name||'物料')} 的站点分配"><span>${esc(allocationChipText(line))}</span></button></div><button type="button" class="material-row-remove" data-material-action="remove-line" aria-label="移除此物料行">×</button></article>`).join('');
    $('material-lines').innerHTML=head+(rows||'<div class="material-empty">尚无物料，点击下方“添加物料”开始登记。</div>');
    updateEditorDerived();
    if(state.allocLineId)renderAllocationPopover();
  }
  function updateEditorDerived() {
    const q=queues.get(state.selected);if(!q||!$('material-drawer').open&& !$('material-body').children.length)return;const doc=q.draft;
    $('material-title').textContent=doc.number||'新建物资单据';const versionLabel=$('material-version');if(versionLabel)versionLabel.textContent=String(q.version??'待创建');
    const received=$('material-status')?.querySelector('option[value="received"]');if(received)received.textContent=doc.mode==='writeoff'?'已冲销':'已领用';
    const context=$('material-context');if(context)context.textContent=doc.mode==='writeoff'?'冲销是记账记录，不增减实际领用；可跨站点，无须选择原领料单。':doc.channel==='pms'?'PMS 已申领 / 已领用须有外部单号并选择项目；选择项目后本单按“已立项”记录。分配站点须归属该项目。':'纸质 / 预审可先于项目立项记录；草稿与待核对不进入确认数量。';
    const physicalReceived=doc.mode==='physical'&&doc.status==='received';
    for(const row of $('material-lines')?.querySelectorAll('[data-line-id]')||[]){const line=doc.lines.find(l=>l.id===row.dataset.lineId);if(!line)continue;const actual=row.querySelector('[data-actual-field]');if(actual)actual.hidden=!physicalReceived;const chip=row.querySelector('.material-alloc-chip span');if(chip)chip.textContent=allocationChipText(line);}
    updateMaterialFooter();
  }
  function updateMaterialFooter(){
    const q=queues.get(state.selected);const footer=$('material-footer');if(!footer||!q)return;const doc=q.draft;
    let allocated=0,remaining=0,warn=false,count=0;
    for(const line of doc.lines){const r=remainder(line,doc);count++;if(r.remaining===null)continue;allocated+=Number(r.allocated)||0;remaining+=Number(r.remaining)||0;if(Number(r.remaining)!==0)warn=true;}
    const idx=state.documents.findIndex(d=>d.id===doc.id);const nav=`<div class="material-footer-nav"><button type="button" class="text-button" data-material-action="prev-doc" ${idx<=0?'disabled':''} aria-label="上一张单据">‹</button><span>${idx>=0?idx+1:'-'}/${state.documents.length}</span><button type="button" class="text-button" data-material-action="next-doc" ${idx<0||idx>=state.documents.length-1?'disabled':''} aria-label="下一张单据">›</button></div>`;
    footer.hidden=false;footer.classList.toggle('is-warn',warn);
    footer.innerHTML=`<div class="material-footer-sum">${physicalLabel(doc)}<strong>已分配 ${allocated.toFixed(2).replace(/\.?0+$/,'')}</strong><span class="${warn?'is-warn':''}">未分配 ${remaining.toFixed(2).replace(/\.?0+$/,'')}</span><span>${count} 行</span></div><div class="material-footer-actions"><button type="button" class="text-button" data-material-action="even-split-all" ${warn?'':'disabled'}>按实领均分</button>${nav}</div>`;
  }
  function physicalLabel(doc){return doc.mode==='physical'?'领实物 · ':'记账 · ';}

  function positionAllocationPopover(anchor){
    const el=$('material-allocation-popover'),drawer=$('material-drawer');if(!el||!drawer||!anchor)return;
    const dr=drawer.getBoundingClientRect(),r=anchor.getBoundingClientRect(),w=420,h=360;
    let left=r.right-dr.left-w;if(left<12)left=12;
    let top=r.bottom-dr.top+6;if(top+h>dr.height-80)top=Math.max(72,dr.height-h-80);
    el.style.left=`${left}px`;el.style.top=`${top}px`;
  }
  function openAllocation(anchor,line){
    state.allocLineId=line.id;renderAllocationPopover();positionAllocationPopover(anchor);
  }
  function closeAllocation(){state.allocLineId=null;const el=$('material-allocation-popover');if(el){el.hidden=true;el.innerHTML='';}}
  function renderAllocationPopover(){
    const q=queues.get(state.selected),el=$('material-allocation-popover');if(!el)return;
    const line=q?.draft.lines.find(l=>l.id===state.allocLineId);
    if(!line){el.hidden=true;return;}
    el.hidden=false;el.dataset.lineId=line.id;
    el.innerHTML=`<div class="material-alloc-pop-head"><div><strong>${esc(line.material_name||'物料待填')}</strong><span>${esc(line.spec||'无规格')} · ${esc(line.unit||'单位待填')}</span></div><button type="button" class="icon-button" data-material-action="close-allocation" aria-label="关闭分配面板">×</button></div><div class="material-allocations">${line.allocations.map(a=>allocationHTML(a,line,q.draft)).join('')||'<p class="input-help">尚未分配站点。</p>'}</div><div class="material-alloc-pop-actions"><button type="button" class="text-button" data-material-action="add-allocation">+ 站点分配</button><button type="button" class="text-button" data-material-action="add-external-allocation">+ 台账外站点</button><button type="button" class="text-button" data-material-action="even-split-line">按实领均分</button></div>`;
  }
  function evenSplitLine(line){
    if(!line?.allocations?.length)return false;
    const text=String(line.actual_quantity??'').trim()||String(line.quantity??'').trim();
    const target=decimal(text);if(target===null||target<=0n)return false;
    const n=BigInt(line.allocations.length),per=target/n,extra=target-per*n;
    line.allocations.forEach((a,i)=>a.quantity=decimalText(per+(i===n-1?extra:0n)));
    return true;
  }
  function evenSplitAll(){
    const q=queues.get(state.selected);if(!q)return;
    let changedAny=false;
    for(const line of q.draft.lines){const r=remainder(line,q.draft);if(r.remaining===null||Number(r.remaining)===0)continue;if(evenSplitLine(line))changedAny=true;}
    if(!changedAny){host.toast('没有可均分的未分配余量。');return;}
    renderLines();changed(true);host.toast('已按实领数量均分到现有站点。');
  }
  function buildMaterialRail(){
    const body=$('material-body');if(!body||$('material-rail'))return;
    const sections=[...body.children].filter(el=>el.tagName==='SECTION');if(sections.length<4)return;
    const main=document.createElement('div');main.id='material-main';
    const rail=document.createElement('aside');rail.id='material-rail';
    body.append(main,rail);main.append(sections[0],sections[1]);
    const q=queues.get(state.selected),doc=q?.draft;
    const block=(label,count)=>{const d=document.createElement('details');d.className='material-rail-block';d.innerHTML=`<summary><span>${label}</span><small>${count}</small></summary>`;return d;};
    const related=block('关联单据',doc?.related_documents?.length||0);const rs=sections[2];rs.querySelector('.section-title')?.remove();related.append(rs);
    const source=block('来源与冲突',doc?.issues?.length||0);const ss=sections[3];ss.querySelector('.section-title')?.remove();source.append(ss);
    const raw=block('原始来源行',doc?.source_rows?.length||0);const rawDetails=ss.querySelector('.source-details');if(rawDetails)raw.append(rawDetails);
    const audit=block('变更审计','›');audit.innerHTML+=`<div class="material-rail-audit"><button type="button" class="text-button" data-material-action="history">查看变更审计</button></div>`;
    rail.append(related,source,raw,audit);
  }
  async function goDocument(delta){
    const index=state.documents.findIndex(d=>d.id===state.selected);const next=state.documents[index+delta];if(!next)return;
    try{if(state.selected)await flushOne(state.selected);}catch(error){host.toast(error.message,true);return;}
    await open(next.id);
  }
  function renderSource(){const doc=queues.get(state.selected)?.draft;const el=$('material-source');if(!doc||!el)return;el.innerHTML=`<p class="input-help">${esc(doc.source_label||'本地新建，无历史来源')}。来源证据会随修改和作废保留。</p>${doc.issues?.length?`<ul class="material-issues">${doc.issues.map(issue=>`<li>${esc(issue)}</li>`).join('')}</ul>`:''}${doc.source_rows?.length?`<details class="source-details"><summary>查看 ${doc.source_rows.length} 条原始来源行（只读）</summary><pre>${esc(JSON.stringify(doc.source_rows,null,2))}</pre></details>`:'<p class="input-help">没有历史来源行。</p>'}`;}
  function renderLinks(){const doc=queues.get(state.selected)?.draft;const el=$('material-links');if(!doc||!el)return;el.innerHTML=(doc.related_documents||[]).map(d=>`<div class="material-related"><button type="button" class="record-name" data-material-action="open" data-document="${esc(d.id)}">${esc(d.number||'无编号单据')}</button><span>${esc(CHANNELS[d.channel]||'')} · ${esc(statusLabel(d))}</span><button type="button" class="text-button" data-material-action="unlink" data-related="${esc(d.id)}">解除关联</button></div>`).join('')||'<p class="input-help">未关联其他单据；关联不是必填项。</p>';}
  async function open(id) {
    await load();
    if(!specs.items.length&&!specs.loading)void loadSpecs();
    if(state.selected===id&&$('material-drawer').open){$('material-drawer').close();$('material-drawer').showModal();$('material-body').scrollTop=0;requestAnimationFrame(()=>{$('material-body').scrollTop=0;});return;}
    if(state.selected&&state.selected!==id){try{await flushOne(state.selected);}catch(error){host.toast(error.message,true);return;}}
    let doc;try{doc=(await host.api(`/api/materials/documents/${encodeURIComponent(id)}`)).document;persist(doc);}catch(error){host.toast(error.message,true);return;}
    state.returnFocus=document.activeElement;state.selected=id;state.siteContext=null;getQueue(doc);renderEditor();if($('material-drawer').open)$('material-drawer').close();$('material-drawer').showModal();$('material-body').scrollTop=0;requestAnimationFrame(()=>{$('material-body').scrollTop=0;});
  }
  async function create(siteId=null) {
    await load();
    if(!specs.items.length&&!specs.loading)void loadSpecs();
    if(state.selected){try{await flushOne(state.selected);}catch(error){host.toast(error.message,true);return;}}
    const doc={id:uuid(),number:'',channel:'unknown',mode:'unknown',status:'draft',date:host.today(),received_date:'',person:'',project_id:null,formal_confirmed:false,notes:'',lines:[lineNew(siteId)],source_rows:[],issues:[],related_documents:[]};
    const q=getQueue(doc);q.exists=false;q.revision=1;state.returnFocus=document.activeElement;state.selected=doc.id;state.siteContext=siteId;renderEditor();if($('material-drawer').open)$('material-drawer').close();$('material-drawer').showModal();$('material-body').scrollTop=0;requestAnimationFrame(()=>{$('material-body').scrollTop=0;});void pump(doc.id);
  }
  function openMaterialImport(){
    const dialog=$('material-import-dialog');if(!dialog)return;
    const result=dialog.querySelector('#material-import-result');result.hidden=true;result.innerHTML='';
    const input=dialog.querySelector('#material-import-file');if(input)input.value='';
    dialog.showModal();
  }
  async function submitMaterialImport(){
    const dialog=$('material-import-dialog'),result=$('material-import-result'),input=$('material-import-file');
    const file=input?.files?.[0];
    if(!file){result.hidden=false;result.textContent='请先选择 .xlsx 文件。';return;}
    const button=$('material-import-submit');if(button)button.disabled=true;
    try{
      const data=await host.importMaterials(file);
      const failed=data.failed||[];
      const summary=`成功导入 ${data.created?.length||0} 张单据、${data.imported_rows||0} 行物料`;
      if(failed.length){
        result.hidden=false;
        result.innerHTML=`<strong>${summary}；${failed.length} 行未导入：</strong><ul>${failed.map(f=>`<li>第 ${esc(f.row??'?')} 行${f.number?'（'+esc(f.number)+'）':''}：${esc(f.reason)}</li>`).join('')}</ul>`;
      } else {
        result.hidden=false;result.innerHTML=`<strong>${summary}。</strong>`;
        host.toast(summary);
      }
      state.bulkDocs={mode:false,ids:new Set()};
      await load(true);
      if(!failed.length)dialog.close();
    }catch(error){result.hidden=false;result.textContent=error.message;}
    finally{if(button)button.disabled=false;}
  }
  function openBulkStatus(){
    const dialog=$('material-bulk-status-dialog');if(!dialog)return;
    $('material-bulk-status-count').textContent=state.bulkDocs.ids.size;
    const order=['draft','needs_review','requested','received','voided'];
    $('material-bulk-status-value').innerHTML=order.map(value=>`<option value="${esc(value)}">${esc(STATUSES[value]||value)}</option>`).join('');
    const result=$('material-bulk-status-result');result.hidden=true;result.innerHTML='';
    dialog.showModal();
  }
  async function submitBulkStatus(){
    const result=$('material-bulk-status-result'),status=$('material-bulk-status-value').value;
    try{
      const data=await host.api('/api/materials/documents/bulk-status',{method:'POST',body:JSON.stringify({ids:[...state.bulkDocs.ids],status})});
      const failed=data.failed||[];
      if(failed.length){
        result.hidden=false;
        result.innerHTML=`<strong>已更新 ${data.updated?.length||0} 张，${failed.length} 张未修改：</strong><ul>${failed.map(f=>`<li>${esc(f.id)}：${esc(f.reason)}</li>`).join('')}</ul>`;
      } else {
        host.toast(`已批量修改 ${data.updated?.length||0} 张单据状态`);
        $('material-bulk-status-dialog').close();
      }
      state.bulkDocs={mode:false,ids:new Set()};await load(true);
    }catch(error){result.hidden=false;result.textContent=error.message;}
  }
  async function deleteDocuments(ids, fromDrawer=false) {
    if(!ids.length)return;
    const first=state.documents.find(d=>d.id===ids[0]);
    const label=fromDrawer?`删除单据“${first?.number||'未填写申领单号'}”？`:`删除选中的 ${ids.length} 张物资单据？`;
    if(!window.confirm(`${label}\n\n删除会一并移除该单据的全部物料行、站点分配和关联引用，页面内无法撤销。系统会先自动创建本地备份，如有误删可从备份恢复。`))return;
    try {
      for(const id of ids){const q=queues.get(id);if(!q)continue;if(q.timer){clearTimeout(q.timer);q.timer=null;}if(q.inFlight)await q.inFlight.catch(()=>{});}
      const localOnly=ids.filter(id=>{const q=queues.get(id);return q&&!q.exists;});
      const remote=ids.filter(id=>!localOnly.includes(id));
      let data={deleted:remote,backup:null};
      if(remote.length)data=remote.length===1
        ?await host.api(`/api/materials/documents/${encodeURIComponent(remote[0])}`,{method:'DELETE'})
        :await host.api('/api/materials/documents/delete-batch',{method:'POST',body:JSON.stringify({ids:remote})});
      const done=[...new Set([...(data.deleted||remote),...localOnly])];
      for(const id of done){state.documents=state.documents.filter(d=>d.id!==id);queues.delete(id);}
      state.bulkDocs={mode:false,ids:new Set()};
      if(fromDrawer&&$('material-drawer').open)$('material-drawer').close();
      if(done.includes(state.selected))state.selected=null;
      $('material-delete').hidden=true;
      refreshPage();
      host.toast(`已删除 ${done.length} 张单据${data.backup?`；删除前备份：${data.backup}`:''}`);
    } catch(error) { host.toast(error.message,true); }
  }
  function close(){if(!state.selected)return;const id=state.selected;const drawer=$('material-drawer');closeAllocation();$('material-footer').hidden=true;if(drawer.open)drawer.close();$('material-delete').hidden=true;state.selected=null;state.siteContext=null;state.returnFocus?.isConnected&&state.returnFocus.focus({preventScroll:true});void flushOne(id).catch(error=>{updateStatus();host.toast(`${error.message}。草稿已保留，可稍后重试保存。`,true);});}
  async function reloadConflict(){const q=queues.get(state.selected);if(!q||!confirm('重新载入会用服务器版本替换当前未保存草稿。确定放弃本次草稿并重新载入？'))return;try{const doc=(await host.api(`/api/materials/documents/${encodeURIComponent(q.draft.id)}`)).document;persist(doc);q.draft=clone(doc);q.version=doc.version;q.saved=q.revision;q.error='';q.conflict=false;renderEditor();refreshPage();}catch(error){host.toast(error.message,true);}}
  async function link(relatedId,unlink=false) {
    const id=state.selected;const q=queues.get(id);if(!relatedId||!q||q.linkBusy)return;
    q.linkBusy=true;
    try {
      await flushOne(id);
      const task=(async()=>{
        const data=await host.api(`/api/materials/documents/${encodeURIComponent(id)}/${unlink?'unlink':'links'}`,{method:'POST',body:JSON.stringify({related_id:relatedId})});
        const doc=data.document;if(!doc||doc.id!==id||!Number.isInteger(doc.version))throw new Error('关联响应不完整，未确认保存');
        persist(doc);q.version=doc.version;q.draft.related_documents=clone(doc.related_documents||[]);q.draft.version=q.version;
        if(state.selected===id){renderLinks();updateEditorDerived();}refreshPage();if(siteMounted)void refreshSite(siteMounted);
        host.toast('参考关联已更新，数量未改变。');
      })();
      q.inFlight=task;updateStatus();
      try{await task;}finally{q.inFlight=null;updateStatus();}
    }catch(error){host.toast(`关联未完成：${error.message}`,true);}
    finally{q.linkBusy=false;if(!q.error&&pending(q))void pump(id);}
  }
  function handleEdit(event) {
    const q=queues.get(state.selected);if(!q)return;const el=event.target;const immediate=el.tagName==='SELECT'||el.type==='checkbox'||el.type==='date';if(event.type!==(immediate?'change':'input')||event.isComposing)return;
    if(el.dataset.materialField){const name=el.dataset.materialField;q.draft[name]=el.type==='checkbox'?el.checked:name==='project_id'?el.value||null:el.value;if(name==='channel'||name==='project_id'){for(const row of $('material-lines').querySelectorAll('[data-allocation-id]')){const line=q.draft.lines.find(l=>l.id===row.closest('[data-line-id]').dataset.lineId);const allocation=line.allocations.find(a=>a.id===row.dataset.allocationId);row.querySelector('[data-allocation-field="site_id"]').innerHTML=siteOptions(allocation.site_id,q.draft);}}}
    else if(el.dataset.lineField||el.dataset.allocationField){const line=q.draft.lines.find(l=>l.id===el.closest('[data-line-id]')?.dataset.lineId);if(!line)return;if(el.dataset.lineField){line[el.dataset.lineField]=['quantity','actual_quantity'].includes(el.dataset.lineField)?(el.value||null):el.value;
      if(el.dataset.lineField==='material_name'){const article=el.closest('[data-line-id]');const choices=specChoices(line.material_name);if(choices.length&&line.spec&&!choices.some(s=>s.spec===line.spec)){line.spec='';line.unit='';}refreshSpecField(article,line);const unitInput=article?.querySelector('[data-line-field="unit"]');if(unitInput)unitInput.value=line.unit||'';}
      else if(el.dataset.lineField==='spec'){const unit=catalogUnit(line.material_name,line.spec);if(unit){line.unit=unit;const unitInput=el.closest('[data-line-id]')?.querySelector('[data-line-field="unit"]');if(unitInput)unitInput.value=unit;}}
    }else {const allocation=line.allocations.find(a=>a.id===el.closest('[data-allocation-id]')?.dataset.allocationId);if(!allocation)return;allocation[el.dataset.allocationField]=el.value||null;const allocationRow=el.closest('[data-allocation-id]');const edit=allocationRow.querySelector('[data-material-action="edit-allocation-site"]');if(edit)edit.disabled=!allocation.site_id;if(el.dataset.allocationField==='site_id'){const trigger=allocationRow.querySelector('.material-site-trigger');if(trigger){trigger.classList.toggle('is-empty',!allocation.site_id);trigger.querySelector('.material-site-label').textContent=siteLabel(allocation.site_id);}}if(el.dataset.allocationField==='quantity')syncLineQuantity(el.closest('[data-line-id]'),line);}}
    else return;
    changed(immediate);
  }
  async function importLegacy(){if(state.importing)return;state.importing=true;refreshPage();try{await host.flushAll();const data=await host.api('/api/materials/import-legacy',{method:'POST',body:'{}'});await load(true);host.toast(data.already_imported?'候选已导入，原有编辑保留。':'历史候选已导入为待核对，不计入确认数量。');}catch(error){showPageError(`历史候选导入失败：${error.message}`);}finally{state.importing=false;refreshPage();}}
  async function exportCSV(){if(state.exporting)return;state.exporting=true;refreshPage();try{await host.flushAll();const response=await fetch('/api/materials/export',{headers:{Accept:'text/csv'},credentials:'same-origin',cache:'no-store'});if(!response.ok){let message=`HTTP ${response.status}`;try{message=(await response.json()).error||message;}catch(_){}throw new Error(message);}if(!(response.headers.get('Content-Type')||'').toLowerCase().includes('text/csv'))throw new Error('服务未返回 CSV 文件');const blob=await response.blob();const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`通信工程_物资单据_${host.today()}.csv`;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);host.toast('物资 CSV 已生成。按分配行导出，本单总量重复行不可累加。');}catch(error){showPageError(`物资导出失败：${error.message}`);}finally{state.exporting=false;refreshPage();}}
  function siteDocumentDate(value) {
    // Reject impossible calendar dates as well as non-ISO input; Date.parse alone normalizes Feb 30.
    const text=String(value??'');if(!/^\d{4}-\d{2}-\d{2}$/.test(text))return '';
    const date=new Date(`${text}T00:00:00Z`);
    return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===text?text:'';
  }
  function siteDocumentsHTML(id,documents,allocations) {
    const byId=new Map(documents.map(doc=>[doc.id,doc]));
    // Allocation identity is the only link, and its quantity is already the per-site amount.
    const rows=allocations.filter(allocation=>allocation.site_id===id).map((allocation,index)=>{
      const doc=byId.get(allocation.document_id)||allocation;
      return {allocation,doc,index,date:siteDocumentDate(doc.date),received:siteDocumentDate(doc.received_date)};
    }).sort((a,b)=>a.date===b.date?a.index-b.index:!a.date?1:!b.date?-1:a.date>b.date?-1:1);
    return `<div data-site-material-docs class="site-material-docs"><div class="site-material-table-wrap"><table class="site-material-table site-material-documents-table"><caption class="sr-only">本站点明确关联的物料分配，按有效单据日期由新到旧。每行仅显示本站分配量，不是整单申领总量。领回日期为空表示实物尚未领回。</caption><colgroup><col class="site-material-col-document"><col class="site-material-col-date"><col class="site-material-col-type"><col class="site-material-col-quantity"></colgroup><thead><tr><th scope="col">关联单号</th><th scope="col">单据日期 / 领回</th><th scope="col">物料类型</th><th scope="col">本站长度/数量</th></tr></thead><tbody>${rows.length?rows.map(({allocation,doc,date,received})=>{
      const type=doc.mode==='physical'?{label:'领实物',kind:'physical'}:doc.mode==='writeoff'?{label:'冲销单',kind:'writeoff'}:{label:'待确认',kind:'unknown'};
      const status=doc.status==='received'&&type.kind!=='unknown'?'confirmed':doc.status==='needs_review'?'review':doc.status==='voided'?'voided':'pending';
      return `<tr data-testid="site-material-document-row" data-document="${esc(allocation.document_id)}" data-line-id="${esc(allocation.line_id)}" data-date="${esc(date)}" data-received="${esc(received)}"><td><div class="site-material-document-heading"><button type="button" class="record-name" data-material-action="open" data-document="${esc(allocation.document_id)}">${esc(doc.number||'无编号单据')}</button><span class="site-material-type-badge ${type.kind}" data-mode="${esc(doc.mode||'unknown')}">${type.label}</span></div><small class="site-material-status ${status}" data-status="${esc(doc.status)}">${esc(statusLabel(doc)||'状态待核对')}</small></td><td data-testid="site-material-date">${date?esc(date):'<span class="site-material-pending">日期待核对</span>'}${received?`<small class="site-material-received">领回 ${esc(received)}</small>`:''}</td><td data-testid="site-material-type">${esc(allocation.material_name||'物料待核对')}${allocation.spec?`<small class="site-material-spec">${esc(allocation.spec)}</small>`:''}</td><td data-testid="site-material-quantity"><span${ledgerQuantityMissing(allocation.quantity)?' class="site-material-pending"':''}>${ledgerQuantityMissing(allocation.quantity)?'数量待核对':esc(allocation.quantity)}</span> <span${String(allocation.unit??'').trim()?'':' class="site-material-pending"'}>${esc(ledgerUnit(allocation))}</span></td></tr>`;
    }).join(''):'<tr><td colspan="4" class="site-material-empty">暂无关联单据</td></tr>'}</tbody></table></div></div>`;
  }
  function siteSummaryHTML(summaries) {
    return `<details class="site-material-summary"><summary>查看分类汇总</summary>${summaries.length?`<div class="site-material-table-wrap"><table class="site-material-table site-material-summary-table"><thead><tr><th scope="col">物料 / 规格</th><th scope="col">单位</th><th scope="col">申领数量*</th><th scope="col">实际领用</th><th scope="col">冲销记账</th></tr></thead><tbody>${summaries.map(s=>`<tr data-testid="site-material-summary"><td>${esc(s.material_name)}<small>${esc(s.spec||'无规格')}</small></td><td>${esc(s.unit||'单位未知')}</td><td>${esc(s.requested_quantity)}</td><td data-testid="site-material-physical">${esc(s.physical_quantity)}</td><td data-testid="site-material-writeoff">${esc(s.writeoff_quantity)}</td></tr>`).join('')}</tbody></table></div>`:'<p class="input-help">暂无确认数量；草稿、待核对及作废不计入，未知不视为已确认 0。</p>'}<p class="input-help">* 申领数量含已申领与已领用 / 已冲销，是单独视角，不是库存余额。</p><p class="input-help">只统计分配至本站点的数量。实际领用与冲销分别显示，冲销不抵减或增加实物。物资流程节点仍需手动设置。</p></details>`;
  }
  async function refreshSite(id) {
    const container=document.querySelector('[data-testid="site-materials"]');if(!container||container.dataset.site!==id)return;
    const request=++siteRequest;const body=container.querySelector('[data-site-material-body]');
    // Replace only the read-only records; never touch the separate, possibly unsaved manual node form.
    body.setAttribute('aria-busy','true');body.innerHTML='<p class="site-material-loading" role="status">正在读取物资明细…</p>';
    try{const data=await host.api(`/api/materials/sites/${encodeURIComponent(id)}`);if(request!==siteRequest||!container.isConnected)return;for(const doc of data.documents||[])persist(doc);
      body.innerHTML=siteDocumentsHTML(id,data.documents||[],data.allocations||[])+siteSummaryHTML(data.summaries||[]);
    }catch(error){if(container.isConnected&&request===siteRequest)body.innerHTML=`<div class="inline-error" role="alert">读取物资明细失败：${esc(error.message)} ${button('reload-site','重试读取')}</div>`;}
    finally{if(container.isConnected&&request===siteRequest)body.setAttribute('aria-busy','false');}
  }
  function siteHTML(id){return `<section class="drawer-section" data-testid="site-materials" data-site="${esc(id)}"><div class="material-section-head"><h3 class="section-title">本站点物资明细 <span>MATERIAL RECORDS</span></h3>${button('new-from-site','+ 从本站点新建','secondary','data-testid="site-material-new"')}</div><p class="site-material-caption">仅显示本站分配量 · 单据日期由新到旧</p><div data-site-material-body aria-busy="true"><p class="site-material-loading" role="status">正在读取物资明细…</p></div></section>`;}
  function mountSite(id){siteMounted=id;void refreshSite(id);}
  async function handleClick(event) {
    const actionButton=event.target.closest('[data-material-action]');if(!actionButton)return;
    const action=actionButton.dataset.materialAction;
    const q=queues.get(state.selected);const line=q?.draft.lines.find(l=>l.id===actionButton.closest('[data-line-id]')?.dataset.lineId);
    try {
      if(action==='new')await create();
      else if(action==='new-from-site')await create(actionButton.closest('[data-testid="site-materials"]').dataset.site);
      else if(action==='open')await open(actionButton.dataset.document);
      else if(action==='close')await close();
      else if(action==='reload')await load(true);
      else if(action==='retry'){if(q){q.error='';await pump(q.draft.id);}}
      else if(action==='reload-conflict')await reloadConflict();
      else if(action==='add-line'){q.draft.lines.push(lineNew(state.siteContext));renderLines();changed(true);$('material-lines').lastElementChild?.querySelector('input')?.focus();}
      else if(action==='remove-line'){q.draft.lines=q.draft.lines.filter(l=>l.id!==line.id);renderLines();changed(true);}
      else if(action==='add-allocation'){const allocation={id:uuid(),site_id:null,quantity:null,...externalBlank()};line.allocations.push(allocation);actionButton.closest('[data-line-id]').querySelector('.material-allocations').insertAdjacentHTML('beforeend',allocationHTML(allocation,line,q.draft));syncLineQuantity(actionButton.closest('[data-line-id]'),line);changed(true);if(state.allocLineId)renderAllocationPopover();updateMaterialFooter();}
      else if(action==='add-external-allocation'){const allocation={id:uuid(),site_id:null,quantity:null,...externalBlank()};externalOpen.add(allocation.id);line.allocations.push(allocation);const hostRow=actionButton.closest('[data-line-id]');hostRow.querySelector('.material-allocations').insertAdjacentHTML('beforeend',allocationHTML(allocation,line,q.draft));syncLineQuantity(hostRow,line);changed(true);if(state.allocLineId)renderAllocationPopover();updateMaterialFooter();hostRow.querySelector('[data-allocation-id="'+allocation.id+'"] [data-allocation-field="external_site_name"]')?.focus({preventScroll:true});}
      else if(action==='remove-allocation'){const article=actionButton.closest('[data-line-id]');const row=actionButton.closest('[data-allocation-id]');line.allocations=line.allocations.filter(a=>a.id!==row.dataset.allocationId);externalOpen.delete(row.dataset.allocationId);row.remove();syncLineQuantity(article,line);changed(true);if(state.allocLineId)renderAllocationPopover();updateMaterialFooter();}
      else if(action==='new-site'){host.createSite(record=>{if(!record)return;refreshSiteOptions();host.toast('未归属站点已创建，稳定 ID 保留。请选择该站点分配数量。');});}
      else if(action==='edit-allocation-site'){const allocation=line.allocations.find(a=>a.id===actionButton.closest('[data-allocation-id]').dataset.allocationId);host.openSite(allocation.site_id);}      else if(action==='pick-site')openSitePicker(actionButton);
      else if(action==='toggle-external-allocation'){const row=actionButton.closest('[data-allocation-id]');const open=!row.classList.contains('is-external');switchAllocationMode(row,open?'external':'site');}      else if(action==='pick-site-filter')openSitePicker(actionButton);
      else if(action==='pick-project')openSitePicker(actionButton);
      else if(action==='import-materials')openMaterialImport();
      else if(action==='close-material-import')$('material-import-dialog').close();
      else if(action==='submit-material-import')await submitMaterialImport();
      else if(action==='close-site-picker')closeSitePicker();
      else if(action==='clear-site')chooseSite('');
      else if(action==='choose-site')chooseSite(actionButton.dataset.siteId);
      else if(action==='link')await link($('material-related-select').value);
      else if(action==='unlink')await link(actionButton.dataset.related,true);
      else if(action==='history')openHistory();
      else if(action==='close-history')closeHistory();
      else if(action==='specs')openSpecs();
      else if(action==='close-specs')closeSpecs();
      else if(action==='delete-spec')await deleteSpec(actionButton.dataset.specId);
      else if(action==='retry-specs')await loadSpecs();
      else if(action==='retry-history')await loadHistory();
      else if(action==='import')await importLegacy();
      else if(action==='export')await exportCSV();
      else if(action==='reset'){state.filter={keyword:'',channel:'all',mode:'all',status:'all',site:'all',engineering_type:'all'};state.bulkDocs={mode:false,ids:new Set()};state.sortDocs={key:'default',dir:'asc'};for(const input of document.querySelectorAll('[data-material-filter]'))input.value=state.filter[input.dataset.materialFilter];const siteLabel=document.querySelector('[data-material-action=pick-site-filter] .material-site-label');if(siteLabel)siteLabel.textContent='全部站点';refreshPage();}
      else if(action==='sort-docs'){const key=actionButton.dataset.sort;if(!key)return;state.sortDocs={key,dir:state.sortDocs.key===key&&state.sortDocs.dir==='asc'?'desc':'asc'};if(state.bulkDocs.mode)state.bulkDocs.ids=new Set();refreshPage();}
      else if(action==='toggle-bulk-docs'){state.bulkDocs={mode:!state.bulkDocs.mode,ids:new Set()};refreshPage();}
      else if(action==='exit-bulk-docs'){state.bulkDocs={mode:false,ids:new Set()};refreshPage();}
      else if(action==='select-visible-docs'){for(const doc of filtered())state.bulkDocs.ids.add(doc.id);refreshPage();}
      else if(action==='delete-bulk-docs')await deleteDocuments([...state.bulkDocs.ids]);
      else if(action==='open-bulk-status')openBulkStatus();
      else if(action==='close-bulk-status')$('material-bulk-status-dialog').close();
      else if(action==='submit-bulk-status')await submitBulkStatus();
      else if(action==='delete'){if(state.selected)await deleteDocuments([state.selected],true);}
      else if(action==='reset-columns'){saveColumnPrefs(null);refreshPage();host.toast('列宽已恢复默认');}
      else if(action==='open-ledger-line'){const targetDoc=actionButton.dataset.document,lineId=actionButton.dataset.lineId;await open(targetDoc);const targetLine=queues.get(state.selected)?.draft.lines.find(item=>item.id===lineId);const anchor=document.querySelector(`#material-lines .material-row[data-line-id="${lineId}"] .material-alloc-chip`);if(targetLine&&anchor)openAllocation(anchor,targetLine);}
      else if(action==='open-allocation')openAllocation(actionButton,line);
      else if(action==='close-allocation')closeAllocation();
      else if(action==='even-split-line'){if(evenSplitLine(line)){renderLines();changed(true);}else host.toast('当前行没有可均分的数量。');}
      else if(action==='even-split-all')evenSplitAll();
      else if(action==='prev-doc')await goDocument(-1);
      else if(action==='next-doc')await goDocument(1);
      else if(action==='reload-site')await refreshSite(siteMounted);
    }catch(error){host.toast(error.message,true);}
  }
  function refreshSiteOptions(){const q=queues.get(state.selected);if(!q)return;for(const row of $('material-lines')?.querySelectorAll('[data-allocation-id]')||[]){const line=q.draft.lines.find(l=>l.id===row.closest('[data-line-id]').dataset.lineId);const allocation=line.allocations.find(a=>a.id===row.dataset.allocationId);const trigger=row.querySelector('.material-site-trigger');const externalName=String(allocation.external_site_name||'').trim();if(trigger){trigger.classList.toggle('is-empty',!allocation.site_id&&!externalName);trigger.querySelector('.material-site-label').textContent=externalName?'台账外施工站点（不关联台账）':siteLabel(allocation.site_id);}}}
  function init(bridge){host=bridge;initHistory();initSpecs();
    if($('material-drawer')&&$('material-name-picker'))$('material-drawer').append($('material-name-picker'));
    document.addEventListener('focusin',(event)=>{const input=event.target.closest?.('[data-line-field="material_name"]');if(input){openNamePicker(input);return;}if(namePicker.open)closeNamePicker();});
    document.addEventListener('input',(event)=>{const input=event.target.closest?.('[data-line-field="material_name"]');if(input&&namePicker.input===input){namePicker.active=0;renderNameOptions();}});
    document.addEventListener('keydown',(event)=>{
      if(!$('material-drawer')?.open)return;
      const lineInput=event.target.closest?.('[data-line-field]');
      if(lineInput&&event.key==='Enter'&&!event.isComposing){
        event.preventDefault();const row=lineInput.closest('.material-row');lineInput.blur();
        if(row&&row===row.parentElement.lastElementChild){const q=queues.get(state.selected);if(q){q.draft.lines.push(lineNew(state.siteContext));renderLines();changed(true);$('material-lines').lastElementChild?.querySelector('input')?.focus();}}
        return;
      }
      if(event.key==='ArrowLeft'||event.key==='ArrowRight'){if(event.target.closest?.('input,textarea,select'))return;event.preventDefault();void goDocument(event.key==='ArrowLeft'?-1:1);}
    });
    document.addEventListener('keydown',(event)=>{
      const input=event.target.closest?.('[data-line-field="material_name"]');if(!input||!namePicker.open)return;
      if(event.key==='ArrowDown'){event.preventDefault();namePicker.active=Math.min(namePicker.active+1,namePicker.items.length-1);renderNameOptions();}
      else if(event.key==='ArrowUp'){event.preventDefault();namePicker.active=Math.max(namePicker.active-1,0);renderNameOptions();}
      else if(event.key==='Enter'&&namePicker.items[namePicker.active]){event.preventDefault();chooseMaterialName(namePicker.items[namePicker.active]);}
      else if(event.key==='Escape'){event.preventDefault();closeNamePicker();}
    });
    $('material-name-picker').addEventListener('mousedown',(event)=>event.preventDefault());
    document.addEventListener('click',(event)=>{const input=event.target.closest?.('[data-line-field="material_name"]');if(input)openNamePicker(input);});
    $('material-name-picker').addEventListener('click',(event)=>{const option=event.target.closest('[data-material-name]');if(!option)return;chooseMaterialName(option.dataset.materialName);});
    document.addEventListener('pointerdown',(event)=>{if(!namePicker.open)return;if(event.target.closest?.('#material-name-picker')||event.target.closest?.('[data-line-field="material_name"]'))return;closeNamePicker();});
    document.addEventListener('scroll',()=>{if(namePicker.open)positionNamePicker();},true);
    window.addEventListener('resize',()=>{if(namePicker.open)positionNamePicker();});
$('material-site-search').addEventListener('input',()=>{sitePicker.keyword=$('material-site-search').value;sitePicker.active=0;sitePicker.results=sitePickerResults(sitePicker.keyword);renderSitePicker();});
    $('material-site-search').addEventListener('keydown',event=>{if(!sitePicker.open)return;const list=sitePickerEntries();if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();sitePicker.active=Math.min(Math.max(0,list.length-1),Math.max(0,sitePicker.active+(event.key==='ArrowDown'?1:-1)));renderSitePicker();}else if(event.key==='Enter'){event.preventDefault();if(list[sitePicker.active])chooseSite(list[sitePicker.active].id);}else if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeSitePicker();}});
    document.addEventListener('pointerdown',event=>{if(sitePicker.open&&!$('material-site-picker').contains(event.target)&&!event.target.closest?.('[data-material-action="pick-site"],[data-material-action="pick-site-filter"]'))closeSitePicker(false);},true);    document.addEventListener('keydown',event=>{if(sitePicker.open&&event.key==='Escape'){event.preventDefault();event.stopPropagation();closeSitePicker();}},true);
    window.addEventListener('resize',()=>{if(sitePicker.open)positionSitePicker();});
    $('material-drawer').addEventListener('close',()=>{closeSitePicker(false);if(state.selected){state.selected=null;state.siteContext=null;$('material-delete').hidden=true;}});    document.addEventListener('change',event=>{const box=event.target.closest?.('[data-bulk-document]');if(!box)return;const id=box.dataset.bulkDocument;if(box.checked)state.bulkDocs.ids.add(id);else state.bulkDocs.ids.delete(id);const count=$('bulk-doc-count');if(count)count.textContent=state.bulkDocs.ids.size;const del=document.querySelector('[data-material-action=delete-bulk-docs]');if(del)del.disabled=!state.bulkDocs.ids.size;const bulkStatus=document.querySelector('[data-material-action=open-bulk-status]');if(bulkStatus)bulkStatus.disabled=!state.bulkDocs.ids.size;});document.addEventListener('pointerdown',startColumnResize);document.addEventListener('pointermove',moveColumnResize);document.addEventListener('pointerup',endColumnResize);document.addEventListener('pointercancel',endColumnResize);document.addEventListener('keydown',event=>{const handle=event.target.closest?.('.material-col-resize');if(!handle)return;if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();nudgeColumn(handle.dataset.col,event.key==='ArrowRight'?16:-16,handle);}else if(event.key==='Home'){event.preventDefault();saveColumnPrefs(null);refreshPage();host.toast('列宽已恢复默认');}});document.addEventListener('click',event=>{void handleClick(event);});document.addEventListener('input',event=>{if(event.target.dataset.materialFilter){state.filter[event.target.dataset.materialFilter]=event.target.value;refreshPage();}});document.addEventListener('change',event=>{if(event.target.dataset.materialFilter){state.filter[event.target.dataset.materialFilter]=event.target.value;refreshPage();}});for(const host of [$('material-body'),$('material-allocation-popover')]){if(!host)continue;host.addEventListener('input',handleEdit);host.addEventListener('change',handleEdit);host.addEventListener('compositionend',event=>handleEdit({target:event.target,type:'input',isComposing:false}));}$('material-drawer').addEventListener('cancel',event=>{event.preventDefault();void close();});window.addEventListener('beforeunload',event=>{if(hasPending()){void flush().catch(()=>{});event.preventDefault();event.returnValue='';}});}
  return {init,load,pageHTML,mountPage,siteHTML,mountSite,refreshSiteOptions,flush,hasPending,saveSummary,retryAll,open,create,specs,loadSpecs,helpers:{decimal,decimalText,remainder,lineAutoSum}};
})();
