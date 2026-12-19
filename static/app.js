'use strict';

/* All persisted numbers come from successful API responses. Drafts never enter stats. */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const icon = window.AppIcons.icon;

  // Native date inputs on Windows/Chromium keep the year segment open until six
  // digits are typed, so replace them with a masked text field plus a picker button.
  function enhanceDateInputs(root = document) {
    root.querySelectorAll('select').forEach(syncChoice);
    root.querySelectorAll('.clip,.material-site-label,.record-name,.focus-row-main strong,.focus-row-main small,.focus-row-note,.dash-ring-name,.site-chart-label,.site-board-meta,.design-model-name,.site-chart-column-name,.site-board-group header span,.usage-cell,.global-search-copy strong,.global-search-copy small').forEach(el=>{
      if(!el.hasAttribute('title')||el.dataset.textHint){el.title=el.textContent.trim();el.dataset.textHint='1';}
    });
    root.querySelectorAll('#drawer-body input[type=text]:not(.date-text),#drawer-body textarea,#material-drawer input[type=text]:not(.date-text),#material-body textarea').forEach(el=>{
      if(!el.title||el.dataset.valueHint){el.title=el.value;el.dataset.valueHint='1';}
    });
    root.querySelectorAll('input[type="date"]').forEach((input) => {
      if (input.closest('.date-entry') || input.dataset.dateEnhanced) return;
      input.dataset.dateEnhanced = '1';
      const wrap = document.createElement('span');
      wrap.className = 'date-entry';
      const text = document.createElement('input');
      text.type = 'text';
      for (const attr of [...input.attributes]) {
        if (['type', 'value', 'placeholder', 'class'].includes(attr.name)) continue;
        text.setAttribute(attr.name, attr.value);
      }
      text.className = `${input.className || 'field-select'} date-text`;
      text.setAttribute('inputmode', 'numeric');
      text.setAttribute('autocomplete', 'off');
      text.setAttribute('maxlength', '10');
      if(input.hasAttribute('data-node-field')){
        text.addEventListener('focus',()=>{text.placeholder='YYYY-MM-DD';});
        text.addEventListener('blur',()=>{text.placeholder='';});
      }else text.setAttribute('placeholder', '未填写');
      text.setAttribute('title', '日期格式 YYYY-MM-DD');
      text.value = input.value || '';
      const native = document.createElement('input');
      native.type = 'date';
      native.className = 'date-native';
      native.tabIndex = -1;
      native.setAttribute('aria-hidden', 'true');
      native.value = input.value || '';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'date-pick';
      button.setAttribute('aria-label', '打开日期选择器');
      button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M8 3v4M16 3v4M3 10h18"/></svg>';
      wrap.append(text, native, button);
      input.replaceWith(wrap);
      const valid = () => /^\d{4}-\d{2}-\d{2}$/.test(text.value);
      let lastGood = text.value;
      text.addEventListener('input', () => {
        const digits = text.value.replace(/\D/g, '').slice(0, 8);
        let next = digits.slice(0, 4);
        if (digits.length > 4) next += '-' + digits.slice(4, 6);
        if (digits.length > 6) next += '-' + digits.slice(6, 8);
        if (text.value !== next) text.value = next;
        if (valid()) lastGood = text.value;
        native.value = valid() ? text.value : '';
      });
      text.addEventListener('change', () => {
        // Filters and autosave listen for change, so a partial date must never
        // bubble out; fall back to the last good value when the mask is invalid.
        if (text.value && !valid()) text.value = lastGood;
        if (valid()) lastGood = text.value;
        native.value = valid() ? text.value : '';
      });
      text.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); text.blur(); }
      });
      button.addEventListener('click', () => {
        native.value = valid() ? text.value : '';
        try { native.showPicker(); } catch (_) { native.focus(); }
      });
      native.addEventListener('change', () => {
        if (!native.value) return;
        text.value = native.value;
        lastGood = native.value;
        // Some forms (for example the material drawer) persist text fields on
        // input while others listen for change; a picker selection is a
        // complete value, so notify both kinds of listeners.
        text.dispatchEvent(new Event('input', {bubbles:true}));
        text.dispatchEvent(new Event('change', {bubbles:true}));
      });
    });
  }
  let dateEnhanceQueued = false;
  function queueDateEnhance() {
    if (dateEnhanceQueued) return;
    dateEnhanceQueued = true;
    requestAnimationFrame(() => { dateEnhanceQueued = false; enhanceDateInputs(); });
  }

  const STATUSES = {unknown:'待核对',not_started:'未开始',in_progress:'办理中',done:'已完成'};
  const PROBLEM_STATUSES = {problem:'问题站点',normal:'正常',unknown:'待核对'};
  const MODES = {pending:'明确未完成',unknown:'待核对',done:'已完成'};
  const GROUPS = {main:'工程主线',materials:'物资管理',resources:'资源与归档'};
  const VIEWS = [{id:'today',label:'每日工作台',icon:'clock'},{id:'overview',label:'流程总览',icon:'grid'},{id:'daily',label:'每日信息汇总',icon:'file',hidden:true},{id:'reminders',label:'到期提醒',icon:'clock'},{id:'design',label:'设计变更',icon:'pending'},{id:'dashboard',label:'可视化看板',icon:'grid'},{id:'usage',label:'用料日报',icon:'layers'},{id:'memos',label:'备忘记录',icon:'file'},{id:'ledger',label:'全部站点台账',icon:'list'},{id:'unassigned',label:'未归属',icon:'inbox'},{id:'materials',label:'物资申领',icon:'layers'},{id:'credentials',label:'账号密码',icon:'key'},{id:'data',label:'数据与备份',icon:'database'}];
  const state = {activity:null,activityLoading:false,loading:true,error:'',nodes:[],projects:[],sites:[],meta:{},reminderRules:null,reminderRulesLoading:false,reminderRulesError:'',reminderRuleEditing:null,dashboardEditing:null,multiOpen:null,multiScroll:{},designFilter:'active',designKeyword:'',siteLayout:'table',siteSection:'base',boardGroup:'project',chartGroup:'project',chartType:'bar',activeLedgerView:null,reminderItems:null,reminderLoading:false,reminderError:'',reminderEditing:null,token:'',view:'today',mode:'pending',overviewTransposed:true,project:'all',keyword:'',status:'all',ledgerNode:'all',engineeringType:'all',problemStatus:'all',constructionCompany:'all',completionFilter:'all',actualMode:'all',actualDate:'',actualFrom:'',actualTo:'',initiationMode:'all',initiationDate:'',initiationFrom:'',initiationTo:'',nodeDateFrom:'',nodeDateTo:'',nodeDateOpen:false,usageFrom:'',usageTo:'',usageMaterial:'',usageScope:'all',usageProjects:'all',usageVarianceOnly:false,due:'overdue',dueCategory:'all',page:1,pageSize:0,selected:null,detail:null,createKind:null,backup:null,backupBusy:false,backupPrune:null,backupPruneBusy:false,backupPruneError:'',exportBusy:false,backupError:'',exportError:'',backups:null,backupsLoading:false,restoreBusy:false,restoreError:'',oneDrive:null,oneDriveLoading:false,importBusy:false,importError:'',importResult:null,aiClients:null,aiAudit:null,aiLoading:false,aiBusy:false,aiError:'',aiToken:'',aiTokenClient:'',vaultStatus:null,credentials:null,credentialsLoading:false,credentialsError:'',credentialSearch:'',credentialCategory:'all',credentialCategories:[],credentialSelected:new Set(),credentialBusy:false,credentialEditing:null,materialDocs:null,materialDocsLoading:false,materialDocsError:'',bulk:{mode:false,ids:new Set()},sort:{key:'default',dir:'asc'},siteCols:null,siteDensity:'',filtersAdvanced:false,lastBulkUndo:null,shell:null,summary:null,shellOnly:false,summaryMode:false,bootstrapped:false,pendingDeleteIds:new Set(),pendingLedgerView:null};
  const queues = new Map();
  const drafts = new Map();
  let toastTimer;
  const DELETE_UNDO_MS=Math.max(0,Number(window.__DELETE_UNDO_MS)||30000);
  let pendingDelete=null;
  let filterTimer;
  let searchComposing = false;
  let lastSiteFocus = null;
  let lastSiteFocusKey = null;
  let projectPickerOpen = false;
  let projectSearch = '';
  let materialCreateCallback = null;
  let vaultKey = null;
  let vaultLastUsed = 0;
  let credentialFilterTimer;
  const VAULT_CHECK = 'telecom-credential-vault-v1';
  const VAULT_ITERATIONS = 250000;
  const VAULT_RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const materials = window.MaterialsManager;
  const memos = window.MemoManager;
  const PAGE_SIZE = 20;
  const PAGE_SIZE_OPTIONS = [20, 40, 60, 100];
  const PAGE_SIZE_STORE = 'telecom.ledger.pageSize.v2';
  const clone = (obj) => JSON.parse(JSON.stringify(obj));
  const siteById = (id) => state.sites.find((site) => site.id === id) || ledgerServer.rows.find((site) => site.id === id);
  const projectName = (id) => state.projects.find((p) => p.id === id)?.name || (id ? '项目待核对' : '未归属');
  const nodeById = (id) => state.nodes.find((n) => n.id === id);
  const matchesMode = (status, mode) => mode === 'pending' ? status === 'not_started' || status === 'in_progress' : status === mode;
  const localDate = () => {const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;};
  const today = () => state.meta.server_date || localDate();
  const addDays = (iso, days) => {const d=new Date(`${iso}T12:00:00`);d.setDate(d.getDate()+days);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;};
  const nodeCounts = (site) => state.nodes.reduce((a,n) => {const s=site.nodes?.[n.id]?.status || 'unknown';a[s]=(a[s]||0)+1;return a;},{unknown:0,not_started:0,in_progress:0,done:0});
  const totals = (sites=state.sites) => sites.reduce((a,s) => {const c=nodeCounts(s);a.pending+=c.not_started+c.in_progress;a.unknown+=c.unknown;a.done+=c.done;if(!s.project_id)a.unassigned++;return a;},{pending:0,unknown:0,done:0,unassigned:0});
  const keywordMatches = (site, keyword=state.keyword) => !keyword.trim() || [site.name,site.code,site.id,projectName(site.project_id),site.type,site.notes,site.construction_company,site.construction_manager].join(' ').toLocaleLowerCase().includes(keyword.trim().toLocaleLowerCase());
  const projectMatches = (site, project=state.project) => project === 'all' || (Array.isArray(project) ? project.includes(site.project_id || 'unassigned') : project === 'unassigned' ? !site.project_id : site.project_id === project);
  const projectChoices = () => [{id:'unassigned',code:'UNASSIGNED',name:'未归属',unassigned:true},...state.projects];
  const selectedProjectIds = (scope=state.project) => projectChoices().filter((p)=>scope==='all'||(Array.isArray(scope)?scope.includes(p.id):scope===p.id)).map((p)=>p.id);
  const projectScopeLabel = (scope) => scope==='all'?'全部项目（含未归属）':Array.isArray(scope)?scope.length?`${scope.length} 项：${scope.map((id)=>id==='unassigned'?'未归属':projectName(id)).join('、')}`:'未选择项目（0项）':scope==='unassigned'?'未归属':projectName(scope);
  const defaultCreateProject = () => {const ids=selectedProjectIds();return state.view!=='unassigned'&&state.project!=='all'&&ids.length===1&&ids[0]!=='unassigned'?ids[0]:'';};
  const formatNumber = (n) => Number(n).toLocaleString('zh-CN');
  const countLabel = (n) => `<span class="count-pill">${formatNumber(n)}</span>`;
  const sourceNotice = () => `<div class="source-notice">${icon('info')}<div><strong>统计口径：来源任务档案，不是已核验的物理站点数。</strong> 初版候选身份尚未全部核对；待核对独立统计，不计入明确未完成。${state.meta.seed_info ? ` 初始导入 ${esc(state.meta.seed_info.task_records)} 条任务 + ${esc(state.meta.seed_info.unassigned_records)} 条未归属记录。` : ''}</div></div>`;
  const empty = (title, description, action='') => `<div class="empty-state">${icon('inbox')}<h3>${esc(title)}</h3><p>${esc(description)}</p>${action}</div>`;
  const searchControl = () => `<label class="search-box">${icon('search')}<input id="keyword-filter" type="search" placeholder="搜索名称/编码…" aria-label="搜索站点名称、编码或项目" value="${esc(state.keyword)}" autocomplete="off"></label>`;
  const projectOptions = (value='all', includeAll=true) => `${includeAll?'<option value="all">全部项目</option>':''}<option value="${includeAll?'unassigned':''}" ${value===(includeAll?'unassigned':'')?'selected':''}>未归属（无项目）</option>${state.projects.map((p) => `<option value="${esc(p.id)}" ${value===p.id?'selected':''}>${esc(p.code ? `${p.code} · ${p.name}` : p.name)}</option>`).join('')}`;
  const projectControl = () => {const ids=selectedProjectIds();const label=state.project==='all'?'全部':ids.length===0?'未选择项目':ids.length===1?(ids[0]==='unassigned'?'未归属':projectName(ids[0])):'多项目筛选';return `<button id="project-filter" type="button" class="field-select project-filter-button ${ids.length===0?'is-empty':''}" data-action="toggle-project-picker" aria-label="筛选项目，已选 ${ids.length} 项，支持多选" aria-haspopup="dialog" aria-expanded="${projectPickerOpen}" aria-controls="project-picker"><span class="project-filter-label" title="${esc(label)}">${esc(shortProject(label))}</span><span class="project-filter-count">已选 ${ids.length}</span>${icon('chevron')}</button>`;};
  const exportButton = () => `<button type="button" class="button secondary" data-action="export" ${state.exportBusy?'disabled':''}>${icon('download')}${state.exportBusy?'导出中…':'导出全部 CSV'}</button>`;
  const exportFilteredButton = (count) => `<button type="button" class="button secondary" data-action="export-filtered" ${state.exportBusy?'disabled':''}>${icon('download')}${state.exportBusy?'导出中…':`导出筛选 CSV（${count}）`}</button>`;
  const newSiteButton = () => `<button type="button" class="button primary" data-action="new-site">${icon('plus')}新增站点</button>`;
  const importSitesButton = () => `<button type="button" class="button secondary" data-action="import-sites" data-testid="import-sites">批量导入</button>`;
  // 仅用于界面显示。匹配、导出、汇报始终取原始项目名。
  const trimProject = name => String(name || '').replace(/^山东移动/,'').replace(/[ _]?滨州分公司$/,'').replace(/工程$/,'').replace(/^(\d{4})年/,'$1 · ');
  function shortProject(name) {
    const label=trimProject(name);
    return label && !state.projects.some(p=>p.name!==name && trimProject(p.name)===label) ? label : name;
  }
  function compactProject(name) {
    const compact = value => trimProject(value).replace(/^20(\d\d) · /,'$1年').replace(/第([一二三四五六七八九十]+)批/,'$1批').replace(/线路$/,'');
    const label=compact(name);
    return label && !state.projects.some(p=>p.name!==name && compact(p.name)===label) ? label : shortProject(name);
  }
  const helpTip = text => `<span class="help-tip" tabindex="0" title="${esc(text)}" aria-label="${esc(text)}">?</span>`;
  // 仅压缩有全名提示的列表，详情、筛选与导出保留原值。
  function siteLabel(name, limit=14) {
    const label=String(name||'').replace(/^滨州/,'').replace(/(?:基站)?(?:光缆)?(?:迁改)?(?:接入)?(?:光缆)?(?:单位)?工程$/,'') || name || '';
    return label.length>limit ? label.slice(0,limit-5)+'…'+label.slice(-4) : label;
  }
  const displayDay = day => day && day.slice(0,4)===today().slice(0,4) ? day.slice(5) : day||'';
  function commonProject(records) {
    const id=records[0]?.project_id;
    return id && records.every(item=>item.project_id===id) ? projectName(id) : '';
  }
  const moreMenu = content => `<details class="more"><summary aria-label="更多操作" title="更多操作">⋯</summary><div class="menu-box">${content}</div></details>`;
  function flowScale(site, navigable=false) {
    const current=state.nodes.find(n=>site.nodes?.[n.id]?.status!=='done');
    const marks=state.nodes.map(n=>{
      const item=site.nodes?.[n.id]||{};
      const due=nodeEffectiveDue(site,n.id);
      const late=due && due<today() && item.status!=='done' && !site.overdue_meta?.[n.id]?.ignored;
      const style=late?'late':item.status==='done'?'done':!item.status||item.status==='unknown'?'unknown':current===n?'current':'';
      const label=[n.label,STATUSES[item.status]||'待核对',item.date,due&&'截止 '+due,late&&'逾期'].filter(Boolean).join(' · ');
      const tick=`<i class="${style}" title="${esc(label)}"></i>`;
      if(!navigable)return tick;
      return `<button type="button" class="node-rail-dot" data-rail-node="${esc(n.id)}" data-rail-group="${esc(n.group)}" aria-label="${esc(n.label+' · '+GROUPS[n.group])}" title="${esc(label)}">${tick}</button>`;
    });
    if(navigable)return `<nav class="flow node-rail${current?'':' complete'}" aria-label="节点导航">${marks.join('')}</nav>`;
    return `<span class="flow${current?'':' complete'}" role="img" aria-label="${esc(current?.label||'全部完成')}">${[marks.slice(0,6),marks.slice(6,8),marks.slice(8)].map(group=>'<span>'+group.join('')+'</span>').join('')}</span>`;
  }
  function syncChoice(control) {
    if(!control.title||control.dataset.choiceHint){
      control.title=control.selectedOptions[0]?.textContent||'';
      control.dataset.choiceHint='1';
    }
    control.classList.toggle('is-set',!!control.value && !['all','default'].includes(control.value));
  }
  function pageHeader(index,title,description,actions='',total=null) {
    const heading=total===null?`<h1>${title}</h1>`:
      `<div class="panel-heading"><h1>${title}</h1><span class="ledger-total count-pill">${total}</span></div>`;
    return `<div class="page-head"><div class="page-title-group${total===null?'':' panel-titlebar'}" title="${esc(description)}"><span class="page-index">${index}</span><div>${heading}<p>${description}</p></div></div><div class="head-actions">${actions}</div></div>`;
  }

  // The picker lives outside main: live filtering never replaces its search or checkboxes.
  function ensureProjectPicker() {
    if($('project-picker'))return $('project-picker');
    const picker=document.createElement('div');picker.id='project-picker';picker.className='project-picker';picker.hidden=true;
    picker.setAttribute('role','dialog');picker.setAttribute('aria-labelledby','project-picker-title');picker.setAttribute('aria-describedby','project-picker-help');
    if(typeof picker.showPopover==='function')picker.setAttribute('popover','manual');
    picker.innerHTML=`<div class="project-picker-heading"><div><span class="eyebrow">PROJECT SCOPE</span><h3 id="project-picker-title">筛选项目 <span>可多选</span></h3></div><button type="button" class="icon-button" data-project-action="close" aria-label="关闭项目筛选">${icon('close')}</button></div><label class="project-picker-search" for="project-search">${icon('search')}<input id="project-search" type="search" placeholder="搜索项目编码或名称…" aria-label="搜索项目编码或名称" autocomplete="off"></label><div class="project-picker-tools"><button type="button" class="text-button" data-project-action="all" title="全选全部项目和未归属，不受搜索影响">全选</button><span class="project-picker-divider"></span><button type="button" class="text-button" data-project-action="clear" title="清空全部项目选择，结果为零条">清空</button><span id="project-selection-count" aria-live="polite"></span></div><div id="project-options" class="project-picker-options" role="group" aria-label="可多选的项目列表"></div><div id="project-search-empty" class="project-search-empty" hidden>没有匹配的项目，试试其他编码或名称。</div><div class="project-picker-footer"><span id="project-picker-help">勾选即时生效 · 清空后显示 0 条</span><button type="button" class="button secondary" data-project-action="close">完成选择</button></div>`;
    document.body.append(picker);
    picker.addEventListener('input',(event)=>{if(event.target.id==='project-search'){projectSearch=event.target.value;syncProjectPicker();}});
    picker.addEventListener('change',(event)=>{const input=event.target;if(!input.matches('input[data-project-option]'))return;const ids=new Set(selectedProjectIds());if(input.checked)ids.add(input.dataset.projectOption);else ids.delete(input.dataset.projectOption);const ordered=projectChoices().map((p)=>p.id).filter((id)=>ids.has(id));state.project=ordered.length===projectChoices().length?'all':ordered;state.page=1;renderPreserveFilter();});
    picker.addEventListener('click',(event)=>{const button=event.target.closest('[data-project-action]');if(!button)return;event.stopPropagation();const action=button.dataset.projectAction;if(action==='close'){closeProjectPicker(true);return;}if(action==='all'||action==='clear'){state.project=action==='all'?'all':[];state.page=1;renderPreserveFilter();}});
    picker.addEventListener('keydown',(event)=>{if(event.key==='ArrowDown'&&event.target.id==='project-search'){const first=[...picker.querySelectorAll('input[data-project-option]')].find((input)=>!input.closest('[data-project-row]').hidden);if(first){event.preventDefault();first.focus();}}if(event.key==='Tab'){const controls=[...picker.querySelectorAll('button,input')].filter((el)=>!el.disabled&&!el.closest('[hidden]'));const index=controls.indexOf(document.activeElement);if(event.shiftKey&&index===0){event.preventDefault();closeProjectPicker(true);}else if(!event.shiftKey&&index===controls.length-1){event.preventDefault();closeProjectPicker(false);($('keyword-filter')||$('project-filter'))?.focus();}}});
    return picker;
  }
  function syncProjectPicker() {
    const picker=$('project-picker');if(!picker)return;
    const choices=projectChoices();const signature=JSON.stringify(choices.map((p)=>[p.id,p.code,p.name]));
    if(picker.dataset.signature!==signature){
      picker.dataset.signature=signature;
      $('project-options').innerHTML=choices.map((p)=>`<label class="project-option ${p.unassigned?'unassigned-option':''}" data-project-row="${esc(p.id)}"><input type="checkbox" data-project-option="${esc(p.id)}" aria-label="${esc(p.code?`${p.code} · ${p.name}`:p.name)}"><span class="project-option-copy"><strong>${esc(p.name)}</strong><small>${esc(p.code||'无项目编码')}</small></span><span class="project-option-count" data-project-records></span></label>`).join('');
    }
    const selected=new Set(selectedProjectIds());const search=projectSearch.trim().toLocaleLowerCase();let visible=0;
    const byId=new Map(choices.map((p)=>[p.id,p]));const counts=new Map();
    for(const site of state.sites){const id=site.project_id||'unassigned';counts.set(id,(counts.get(id)||0)+1);}
    for(const input of picker.querySelectorAll('input[data-project-option]')){
      const id=input.dataset.projectOption;const choice=byId.get(id);const row=input.closest('[data-project-row]');
      input.checked=selected.has(id);row.classList.toggle('is-selected',input.checked);
      row.hidden=!!search&&![choice.code,choice.name,choice.unassigned?'无项目':'' ].join(' ').toLocaleLowerCase().includes(search);
      if(!row.hidden)visible++;
      row.querySelector('[data-project-records]').textContent=`${counts.get(id)||0} 条`;
    }
    $('project-selection-count').textContent=`已选 ${selected.size} / ${choices.length} 项`;
    $('project-search-empty').hidden=visible>0;
    const trigger=$('project-filter');if(trigger)trigger.setAttribute('aria-expanded',String(projectPickerOpen));
    if(projectPickerOpen)positionProjectPicker();
  }
  function positionProjectPicker() {
    if(!projectPickerOpen)return;
    const picker=$('project-picker'),trigger=$('project-filter');if(!picker||!trigger){closeProjectPicker(false);return;}
    const rect=trigger.getBoundingClientRect(),vw=window.innerWidth,vh=window.innerHeight;
    if(rect.bottom<0||rect.top>vh){closeProjectPicker(false);return;}
    const width=Math.min(370,vw-24),below=vh-rect.bottom-14,above=rect.top-14;
    const useAbove=below<Math.min(330,vh-24)&&above>below;
    const available=useAbove?above:below;
    const height=Math.min(470,available<180?vh-24:available);
    picker.style.width=`${width}px`;picker.style.maxHeight=`${height}px`;
    picker.style.left=`${Math.max(12,Math.min(rect.left,vw-width-12))}px`;
    // Measure after setting max-height; avoids a gap when the search yields few rows.
    const actualHeight=Math.min(picker.getBoundingClientRect().height||height,height);
    picker.style.top=`${available<180?12:useAbove?Math.max(12,rect.top-actualHeight-7):rect.bottom+7}px`;
  }
  function openProjectPicker() {
    if(projectPickerOpen&&$('project-picker')&&!$('project-picker').hidden){closeProjectPicker(true);return;}
    const picker=ensureProjectPicker();projectPickerOpen=true;projectSearch='';$('project-search').value='';
    picker.hidden=false;if(typeof picker.showPopover==='function')picker.showPopover();
    syncProjectPicker();$('project-search').focus({preventScroll:true});
  }
  function closeProjectPicker(returnFocus=false) {
    if(!projectPickerOpen)return;
    projectPickerOpen=false;const picker=$('project-picker');
    if(picker){if(typeof picker.hidePopover==='function'&&picker.matches(':popover-open'))picker.hidePopover();picker.hidden=true;}
    const trigger=$('project-filter');if(trigger){trigger.setAttribute('aria-expanded','false');if(returnFocus)trigger.focus({preventScroll:true});}
  }

  async function api(path, options={}) {
    const headers = {'Accept':'application/json',...(options.headers||{})};
    if(options.method && options.method!=='GET') {headers['Content-Type']='application/json';headers['X-Local-Token']=state.token;}
    const response = await fetch(path,{...options,headers,credentials:'same-origin',cache:'no-store'});
    let data;
    try {data=await response.json();} catch (_) {throw new Error(`服务返回无法读取的数据（HTTP ${response.status}）`);}
    if(!response.ok) {const error=new Error(data.error || `请求失败（HTTP ${response.status}）`);error.status=response.status;error.data=data;throw error;}
    return data;
  }
  function shellEnabled() {
    try {
      const params = new URLSearchParams(location.search);
      if (params.get('shell') === '0') return false;
      return localStorage.getItem('telecom.shell.v1') !== 'off';
    } catch (_) { return true; }
  }
  function renderShell() {
    renderNav();
    const view = VIEWS.find((item) => item.id === state.view);
    const main = $('main-content');
    main.dataset.view = state.view;
    main.innerHTML = `<div class="initial-loading shell-loading" role="status"><span class="spinner"></span><h1>${esc(view ? view.label : '工作台')}</h1><p>导航与统计已就绪，正在读取站点数据…</p></div>`;
    const footer = $('footer-meta');
    if (footer) footer.textContent = `${state.projects.length} 个项目 · ${state.nodes.length} 个流程节点 · ${state.summaryMode ? '摘要已加载' : '外壳已加载'}`;
  }
  async function bootstrap() {
    const firstLoad = !state.bootstrapped;
    const summaryParam = new URLSearchParams(location.search).get('summary');
    const summaryMode = firstLoad && summaryParam !== '0' && (state.view === 'ledger' || state.view === 'unassigned');
    state.loading = true; state.error = ''; state.shellOnly = false; render();
    if (summaryMode) {
      try {
        const [shell, summary] = await Promise.all([api('/api/shell'), api('/api/summary')]);
        Object.assign(state, {
          shell, summary, token: shell.token || state.token, projects: shell.projects || [],
          nodes: shell.nodes || [], meta: shell.meta || {}, sites: [], loading: false,
          shellOnly: false, summaryMode: true, bootstrapped: true
        });
        $('today-label').textContent = today().replace(/-/g, ' / ');
        render();
        return;
      } catch (_) { state.summaryMode = false; }
    }
    const fullRequest = api('/api/bootstrap');
    fullRequest.catch(() => {});
    if (firstLoad && shellEnabled()) {
      try {
        const [shell, summary] = await Promise.all([api('/api/shell'), api('/api/summary')]);
        state.summary = summary;
        if (!state.bootstrapped) {
          state.token = shell.token || state.token;
          state.projects = shell.projects || [];
          state.nodes = shell.nodes || [];
          state.meta = shell.meta || {};
          state.shell = shell;
          state.loading = false;
          state.shellOnly = true;
          renderShell();
        }
      } catch (_) { /* full bootstrap remains the source of truth */ }
    }
    try {
      const data = await fullRequest;
      if (!Array.isArray(data.sites) || !Array.isArray(data.nodes) || !Array.isArray(data.projects) || !data.token) throw new Error('初始化数据不完整，请检查本地服务。');
      let materialDocs = null;
      try { materialDocs = (await api('/api/materials/bootstrap')).documents || []; } catch (_) { materialDocs = []; }
      Object.assign(state, {sites:data.sites, nodes:data.nodes, projects:data.projects, meta:data.meta||{}, token:data.token, materialDocs, loading:false, shellOnly:false, bootstrapped:true});
      invalidateLedgerServer();
      $('today-label').textContent = today().replace(/-/g, ' / ');
      $('footer-meta').textContent = `${data.projects.length} 个项目 · ${state.nodes.length} 个流程节点 · 本地 SQLite`;
    } catch (error) {
      state.loading = false; state.shellOnly = false; state.error = error.message;
    }
    render();
    let pendingView = state.pendingLedgerView;
    if (!pendingView) { try { pendingView = sessionStorage.getItem('telecom.pending-view.v1'); } catch (_) {} }
    if (pendingView && !state.summaryMode && state.bootstrapped) {
      const pending = savedLedgerViews().find((view) => view.id === pendingView);
      state.pendingLedgerView = null;
      try { sessionStorage.removeItem('telecom.pending-view.v1'); } catch (_) {}
      if (pending) applyLedgerView(pending);
    }
  }
  function renderNav() {
    const shell = (state.shellOnly || state.summaryMode) ? state.shell : null;
    const t = shell ? {unassigned: shell.counts?.unassigned || 0} : totals();
    const siteCount = shell ? (shell.counts?.sites || 0) : state.sites.length;
    const overdue = shell ? (state.summary?.overdue || 0) : reminders('overdue').length;
    const designCount = shell ? (state.summary?.design_pending || 0) : designChangeSites().filter(site=>(site.design_change_status||'not_started')!=='done').length;
    $('navigation').innerHTML='<div class="nav-group">工作</div>'+VIEWS.map((v,i) => `${v.id==='ledger'?'<div class="nav-separator">台账</div>':''}<button type="button" class="nav-item ${state.view===v.id?'active':''}" title="${v.label}" aria-label="${v.label}" data-view="${v.id}" ${v.hidden?'hidden aria-hidden="true"':''} ${state.view===v.id?'aria-current="page"':''}>${icon(v.icon)}<span>${v.label}</span>${v.id==='ledger'?`<span class="nav-count">${siteCount}</span>`:v.id==='unassigned'?`<span class="nav-count">${t.unassigned}</span>`:v.id==='reminders'&&overdue?`<span class="nav-count">${overdue}</span>`:v.id==='design'&&designCount?`<span class="nav-count">${designCount}</span>`:''}</button>`).join('');
    $('breadcrumb-current').textContent=VIEWS.find((v)=>v.id===state.view)?.label||'流程总览';
  }
  function render() {
    if (state.shellOnly) { renderShell(); return; }
    renderNav();
    const main=$('main-content');
    if(state.loading){main.innerHTML='<div class="initial-loading" role="status"><span class="spinner"></span><h1>正在打开本地工作台</h1><p>读取工程档案与流程节点…</p></div>';return;}
    if(state.error){main.innerHTML=empty('本地工作台暂时无法连接',state.error+'。请确认本地服务已启动，数据不会被替换为演示内容。','<button class="button primary" type="button" data-action="reload">'+icon('refresh')+'重新连接</button>');return;}
    const views={today:renderTodayWorkbench,memos:()=>memos.pageHTML(),overview:renderOverview,daily:renderDailySummary,ledger:renderLedger,unassigned:renderLedger,reminders:renderReminders,design:renderDesignChanges,materials:()=>materials.pageHTML(),usage:renderUsageReport,dashboard:renderDashboard,data:renderData,credentials:renderCredentials};
    main.dataset.view=state.view;
    const filterTop=main.querySelector('.ledger-filters .filter-body')?.scrollTop||0;
    main.innerHTML=views[state.view]();
    if(state.view==='dashboard')fitDashboardChartScales();
    const filterSheet=main.querySelector('.ledger-filters .filter-body');
    if(filterSheet)filterSheet.scrollTop=filterTop;
    if(state.view==='data')mountDataIndex();
    if(state.view==='overview'){
      for(const cell of main.querySelectorAll('.matrix-number.zero')){
        cell.title=cell.getAttribute('aria-label');
        cell.textContent='';
      }
    }
    if(state.view==='ledger'||state.view==='unassigned'){
      if(state.summaryMode){
        main.querySelectorAll('[data-action="toggle-bulk-sites"],[data-action="toggle-bulk-sites-edit"],[data-action="export-filtered"],[data-action="daily-weekly"]').forEach(el=>el.hidden=true);
      }
      const table=siteLedgerTable();
      if(table){
        const hidden=new Set(table.dataset.hiddenCols.split(' '));
        table.querySelectorAll('th[data-col],td[data-col]').forEach(cell=>cell.hidden=hidden.has(cell.dataset.col));
      }
      applySiteColWidths();
    }
    if(state.view==='design')applyDesignColWidths();
    if(state.view==='usage')applyUsageColWidths();
    if(state.view==='materials')materials.mountPage();
    if(state.view==='memos')memos.mountPage();
    requestAnimationFrame(fitScrollTables);
    syncProjectPicker();
    if(state.exportError){const el=document.createElement('div');el.className='inline-error';el.setAttribute('role','alert');el.textContent=`CSV 导出失败：${state.exportError}。可再次点击“导出全部 CSV”重试。` ;main.prepend(el);}
    updateSaveStatus();
  }
  // Only main is repainted. The editing dialog is never rebuilt by autosave responses.
  function renderPreserveFilter() {
    const focused=document.activeElement;
    const id=focused?.id;
    const start=typeof focused?.selectionStart==='number'?focused.selectionStart:null;
    const end=typeof focused?.selectionEnd==='number'?focused.selectionEnd:null;
    const scroll=$('main-content').querySelector('.matrix-scroll');
    const left=scroll?.scrollLeft||0;
    render();
    const newScroll=$('main-content').querySelector('.matrix-scroll');if(newScroll)newScroll.scrollLeft=left;
    if(id && (id==='keyword-filter'||id==='usage-material'||id==='credential-search'||id==='project-filter'||id==='status-filter'||id==='node-filter'||id==='type-filter'||id==='company-filter'||id==='problem-filter'||id==='due-filter'||id.startsWith('ledger-count-'))) {
      const el=$(id);if(el){el.focus({preventScroll:true});if(start!==null&&typeof el.setSelectionRange==='function')el.setSelectionRange(start,end);}
    }
  }

  function focusButton(kind,id,active,label){
    return `<button type="button" class="focus-star${active?' is-active':''}" data-action="toggle-${kind}-focus" data-${kind === 'site'?'site':'project'}-id="${esc(id)}" aria-pressed="${active?'true':'false'}" title="${active?'取消重点关注':'标为重点关注'}" aria-label="${esc(label)}${active?'取消重点关注':'标为重点关注'}">${icon('star')}</button>`;
  }
  async function toggleFocus(kind,id,button){
    const pool=kind==='site'?state.sites:state.projects;
    const entity=pool.find(item=>item.id===id);
    if(!entity)return;
    const next=Number(entity.focus)?0:1;
    try{
      if(kind==='site'){const result=await api(`/api/sites/${id}`,{method:'PATCH',body:JSON.stringify({focus:next})});Object.assign(entity,result.site);}
      else{const result=await api(`/api/projects/${id}`,{method:'PATCH',body:JSON.stringify({focus:next})});Object.assign(entity,result.project);}
      document.querySelectorAll(`[data-action="toggle-${kind}-focus"]`).forEach(btn=>{
        const buttonId=kind==='site'?btn.dataset.siteId:btn.dataset.projectId;
        if(buttonId!==id)return;
        btn.classList.toggle('is-active',next===1);
        btn.setAttribute('aria-pressed',next===1?'true':'false');
        btn.title=next===1?'取消重点关注':'标为重点关注';
      });
      if(['today','overview','ledger'].includes(state.view)&&!document.querySelector('#site-drawer')?.open)render();
      toast(next===1?'已加入重点关注':'已取消重点关注');
    }catch(error){toast(error.message||'关注标记保存失败',true);}
  }
  function todayFocusPanelHTML(data){
    const projects=data.focusProjects||[], sites=data.focusSites||[];
    if(!projects.length&&!sites.length)return '';
    const projectRows=projects.slice(0,5).map(project=>{
      const row=(data.rows||[]).find(item=>item.id===project.id)||{unfinished:0,total:0,owner:project.owner||''};
      return `<button type="button" class="focus-row" data-action="daily-open-project" data-project-id="${esc(project.id)}"><span class="focus-row-main"><strong>${esc(project.name)}</strong><small>${esc(row.owner||'未设置负责人')} · ${formatNumber(row.total)} 个站点</small></span><span class="focus-row-value">${formatNumber(row.unfinished)}<small>未完成</small></span></button>`;
    }).join('');
    const siteRows=sites.slice(0,5).map(site=>{
      const node=state.nodes.find(item=>(site.nodes?.[item.id]?.status||'unknown')!=='done');
      const due=node?(site.nodes?.[node.id]?.due_date||computedNodeDue(site,node.id)||''):'';
      const note=String(site.notes||'').trim();
      return `<button type="button" class="focus-row" data-action="open-site" data-site="${esc(site.id)}" data-focus-node="${esc(node?.id||'')}"><span class="focus-row-main"><strong>${esc(site.name||'未命名站点')}</strong><small>${esc(projectName(site.project_id)||'未归属')}${node?` · 下一项 ${esc(node.label)}`:''}</small></span><small class="focus-row-note${note?'':' is-empty'}" title="${esc(note||'暂无备注')}">备注：${esc(note||'暂无备注')}</small><span class="focus-row-value ${due&&due<today()?'danger':''}">${due?esc(due):node?`<small>${esc(STATUSES[site.nodes?.[node.id]?.status||'unknown']||'待办理')}</small>`:'<small>已完成</small>'}</span></button>`;
    }).join('');
    const single=!projects.length||!sites.length;
    const projectCol=projects.length?`<div class="today-focus-col"><div class="today-focus-heading"><span>关注项目</span><small>${projects.length}</small></div>${projectRows}</div>`:'';
    const siteCol=sites.length?`<div class="today-focus-col"><div class="today-focus-heading"><span>关注站点</span><small>${sites.length}</small></div>${siteRows}</div>`:'';
    return `<section class="panel today-focus-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>重点关注</h3>${countLabel(projects.length+sites.length)}</div><span class="panel-subtitle">星标项目与站点 · 点击查看详情</span></div><div class="today-focus-grid${single?' single':''}">${projectCol}${siteCol}</div></section>`;
  }
  function todayWorkbenchData() {
    const dueRows = dailyDueRows();
    const buckets = dueRows.reduce((acc,row) => { const remaining = daysBetween(today(),row.due); if (remaining < 0) acc.overdue += 1; else if (remaining === 0) acc.today += 1; else acc.soon += 1; return acc; }, {overdue:0, today:0, soon:0});
    const design = dailyDesignRows();
    const missing={
      dispatch:state.sites.filter(site=>site.project_id&&!site.dispatch_date).length,
      actual:state.sites.filter(site=>site.project_id&&!actualCompleted(site)).length,
      taskcode:state.sites.filter(site=>site.project_id&&!String(site.code||'').trim()).length,
      unassigned:state.sites.filter(site=>!site.project_id).length,
    };
    const rows = dailyProjectRows();
    const totals = dailyTotals(rows);
    const trend = dailyTrendData();
    const items=[...reminders('overdue'),...reminders('today'),...reminders('soon')].sort((a,b)=>a.item.due_date.localeCompare(b.item.due_date)).slice(0,8);
    const excluded=dailyExcludedProjectIds();
    const focusProjects=state.projects.filter(project=>Number(project.focus)===1&&!excluded.has(project.id));
    const focusSites=state.sites.filter(site=>Number(site.focus)===1);
    return {buckets,design,missing,rows,totals,trend,items,focusProjects,focusSites};
  }
  function dueBySite(rows) {
    const mixed=new Set(rows.map(r=>r.site.project_id)).size>1;
    const groups=new Map();
    for(const row of rows){
      if(!groups.has(row.site.id))groups.set(row.site.id,[]);
      groups.get(row.site.id).push(row);
    }
    return [...groups.values()].map(group=>{
      // dailyDueRows 按截止日期升序，站点名与整行优先定位最早到期的节点。
      const {site,item,node}=group[0];
      const timing=dailyTiming(item.due_date);
      const nodes=group.map(row=>`<button class="text-button" title="${esc(row.item.due_date)}" data-action="open-site" data-site="${esc(row.site.id)}" data-focus-node="${esc(row.node.id)}">${esc(row.node.label)}</button>`).join('');
      return `<div class="today-task" data-site-row="${esc(site.id)}">${flowScale(site)}
        <button class="record-name" data-action="open-site" data-site="${esc(site.id)}" data-focus-node="${esc(node.id)}" title="${esc(site.name+' · '+projectName(site.project_id))}">${esc(siteLabel(site.name))}</button>
        ${mixed?projectText(projectName(site.project_id)):''}<div class="task-nodes">${nodes}</div><strong class="${timing.className}">${esc(timing.label)}</strong>${icon('chevron')}</div>`;
    }).join('');
  }
  function dueCalendar(rows) {
    const days=Array.from({length:8},(_,i)=>addDays(today(),i));
    const counts=[rows.filter(r=>r.due<today()).length,...days.map(d=>rows.filter(r=>r.due===d).length)];
    const max=Math.max(1,...counts);
    return counts.map((n,i)=>{
      const d=days[i-1];
      const label=i===0?'逾期':i===1?'今天':'日一二三四五六'[new Date(d+'T12:00:00').getDay()];
      return `<button class="week-day" data-week="${i}" title="${d||label} · ${n} 项"><b>${n||''}</b><span><i style="height:${n?Math.max(10,n/max*100):0}%"></i></span>${label}<small>${d?.slice(-2)||''}</small></button>`;
    }).join('');
  }
  let workDay=0;
  function duePanel(rows) {
    const due=rows.filter(r=>workDay?r.due===addDays(today(),workDay-1):r.due<today());
    const nodes=due.filter(r=>r.site && r.node && r.item);
    const projects=new Set(nodes.map(r=>r.site.project_id));
    const label=workDay?addDays(today(),workDay-1):'已逾期';
    return `<div class="panel-titlebar"><div class="panel-heading"><h3>${label} · ${due.length} 项</h3>
      ${projects.size===1?projectText(projectName(nodes[0].site.project_id)):''}</div>
      <button class="text-button" data-action="today-open-due" data-due="${workDay===0?'overdue':workDay===1?'today':'soon'}">全部 →</button></div>
      ${dueBySite(nodes)}${due.filter(r=>!nodes.includes(r)).map(dailyDueRowHTML).join('')}`;
  }
  function projectText(name) {
    return `<span class="clip" title="${esc(name)}">${esc(shortProject(name))}</span>`;
  }
  function todayProjectTableHTML(rows,totals){
    if(!rows.length)return '<section class="panel today-project-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>项目进度风险</h3></div><span class="panel-subtitle">未完成站点优先</span></div>'+empty('当前没有未完成项目','所有项目的五个环节都已完成，或没有被统计的项目。')+'</section>';
    const projectRows=rows.map(row=>`<tr data-today-project="${esc(row.id)}" data-unfinished="${row.unfinished}" data-daily-sites="${row.total}"><td><div class="focus-name-cell">${focusButton('project',row.id,Number(row.focus)===1,row.name)}<button type="button" class="record-name daily-project-link" data-action="daily-open-project" data-project-id="${esc(row.id)}">${esc(shortProject(row.name))}</button></div></td><td class="daily-owner-cell"><input class="daily-owner-input" data-daily-owner data-project-id="${esc(row.id)}" value="${esc(row.owner)}" placeholder="未设置" maxlength="100" aria-label="${esc(row.name)}负责人"></td><td class="number">${formatNumber(row.total)}</td><td class="number"><strong>${formatNumber(row.unfinished)}</strong></td>${DAILY_NODE_COLUMNS.map(col=>`<td class="number">${row.gaps[col.id]?`<span class="daily-gap-count">${formatNumber(row.gaps[col.id])}</span>`:'<span class="daily-zero">0</span>'}</td>`).join('')}</tr>`).join('');
    const totalRow=`<tr class="daily-total-row"><td>以上项目合计</td><td></td><td class="number">${formatNumber(totals.total)}</td><td class="number"><strong>${formatNumber(totals.unfinished)}</strong></td>${DAILY_NODE_COLUMNS.map(col=>`<td class="number">${formatNumber(totals.gaps[col.id]||0)}</td>`).join('')}</tr>`;
    return `<section class="panel today-project-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>项目进度风险</h3>${countLabel(rows.length)}</div><span class="panel-subtitle">按未完成站点排序；未完成站点 = 五个环节中至少一项未完成，按站点去重</span></div><div class="daily-table-wrap"><table class="daily-project-table" id="today-project-table"><thead><tr><th>项目</th><th>负责人</th><th class="number">站点</th><th class="number" title="五个环节中至少一项未完成的站点数，按站点去重">未完成站点</th>${DAILY_NODE_COLUMNS.map(col=>`<th class="number" title="${col.hint}">${col.label}</th>`).join('')}</tr></thead><tbody>${projectRows}</tbody><tfoot>${totalRow}</tfoot></table></div><div class="panel-footer"><span>未完成站点按站点去重；右侧环节缺口可重叠，未开工站点通常也计入未完工、未验收测试、未结算报审和未归档。</span><span>统计基准 ${esc(today())} · SQLite 本地数据</span></div></section>`;
  }
  function renderTodayWorkbench(){
    if (state.reminderRules === null && !state.reminderRulesLoading) void loadReminderRuleList();
    if (state.materialDocs === null && !state.materialDocsLoading) void loadReminderMaterials();
    const data=todayWorkbenchData();
    const focusPanel=todayFocusPanelHTML(data);
    const designList=data.design.length?`<ul class="daily-focus-list">${data.design.slice(0,5).map(dailyDesignRowHTML).join('')}</ul>`:'<div class="daily-empty">当前没有待处理的设计变更。</div>';
    const due=dailyDueRows();
    const overdueSites=new Set(due.filter(r=>r.due<today()&&r.site).map(r=>r.site.id));
    const preview=data.rows.slice(0,3).map(r=>`<div class="risk">
      <button class="record-name" data-action="daily-open-project" data-project-id="${esc(r.id)}" title="${esc(r.name)}">${esc(compactProject(r.name))}</button>
      <input class="daily-owner-input" data-daily-owner data-project-id="${esc(r.id)}" value="${esc(r.owner)}" title="负责人" maxlength="100" aria-label="${esc(r.name)}负责人">
      <span class="risk-track"><i style="width:${r.total?100*(1-r.unfinished/r.total):0}%"></i></span>
      <span title="未完成站点 / 总站点">${r.unfinished}/${r.total}</span></div>`).join('');
    return pageHeader('00','每日工作台',today(),moreMenu('<button class="text-button" data-action="daily-weekly">复制周报</button>')+`<button class="button primary" data-action="daily-copy">${icon('copy')}复制今日汇报</button>`)+`
      <section class="panel hero"><div><h2><button data-action="today-open-due" data-due="overdue"><b>${data.buckets.overdue}</b> 项逾期 · ${overdueSites.size} 个站点</button></h2>
      <div class="status-tags"><button class="chip" data-action="today-open-due" data-due="today"${data.buckets.today?'':' hidden'}>今日 ${data.buckets.today}</button>
      <button class="chip" data-action="today-open-due" data-due="soon"${data.buckets.soon?'':' hidden'}>未来 7 天 ${data.buckets.soon}</button>
      <button class="chip warn" data-action="today-open-design"${data.design.length?'':' hidden'}>设计变更 ${data.design.length}</button>
      <button class="chip" data-action="today-open-gap" data-gap="unassigned"${data.missing.unassigned?'':' hidden'}>未立项 ${data.missing.unassigned}</button></div></div>
      <div class="week">${dueCalendar(due)}</div></section>
      <div class="today-priority-grid${focusPanel?'':' single'}">
        ${focusPanel}<section class="panel today-tasks">${duePanel(due)}</section>
      </div>
      <div class="today-grid"><section class="panel"><div class="panel-titlebar"><h3>设计变更 · ${data.design.length}</h3><button class="text-button" data-action="daily-go-design">打开 →</button></div>${designList}</section>
      <section class="panel risk-panel"><div class="tabs"><button data-risk-tab="projects" aria-pressed="true">项目进度风险 ${data.rows.length} · 未完成</button><button data-risk-tab="gaps" aria-pressed="false">数据待补</button></div>
      <div data-preview="projects">${preview}<details><summary>全部项目</summary>${todayProjectTableHTML(data.rows,data.totals)}</details></div>
      <div data-preview="gaps" hidden><div class="today-gaps">
      <button data-action="today-open-gap" data-gap="dispatch">缺派单日期 ${data.missing.dispatch}</button>
      <button data-action="today-open-gap" data-gap="actual">缺现场完工 ${data.missing.actual}</button>
      <button data-action="today-open-gap" data-gap="taskcode">缺任务编码 ${data.missing.taskcode}</button>
      <details><summary>全部</summary><button data-action="today-open-gap" data-gap="unassigned">未归属 ${data.missing.unassigned}</button></details></div></div></section></div>`;
  }

  function drawerSummaryHTML(site){
    const pending=state.nodes.find(node=>(site.nodes?.[node.id]?.status||'unknown')!=='done');
    const late=state.nodes.filter(n=>{
      const due=nodeEffectiveDue(site,n.id);
      return due&&due<today()&&site.nodes[n.id]?.status!=='done'&&!site.overdue_meta?.[n.id]?.ignored;
    }).length;
    const main=stageSortStatus(site,'main');
    const design=(site.design_change_status||'na')!=='na';
    return `<div class="drawer-summary"><div class="drawer-summary-meta">${flowScale(site,true)}${late?`<span class="badge danger">${late} 个节点逾期</span>`:''}<span class="badge ${main==='done'?'done':main==='unknown'?'unknown':'pending'}">主线 ${STATUSES[main]}</span>${design?`<span class="badge pending">设计变更 ${esc(DESIGN_PAGE_LABELS[site.design_change_status]||'待发起')}</span>`:''}${pending?`<span class="drawer-summary-pending">下一项 ${esc(pending.label)}</span>`:'<span class="badge done">全部节点已完成</span>'}</div><div class="drawer-summary-actions">${focusButton('site',site.id,Number(site.focus)===1,site.name||'站点')}<button type="button" class="text-button" data-action="drawer-jump-unfinished" data-node="${esc(pending?.id||'')}">${pending?'跳到未完成节点':'查看流程节点'}</button><button type="button" class="text-button" data-action="drawer-close">关闭</button></div></div>`;
  }

  function siteHistoryHTML(site){
    return `<details class="site-history" data-site-history data-site="${esc(site.id)}"><summary>变更历史 <span>最近 20 条</span></summary><div class="site-history-body" data-site-history-body><span class="muted">展开后加载…</span></div></details>`;
  }
  const HISTORY_FIELD_LABELS={name:'站点名称',code:'任务编码',project_id:'项目归属',type:'工程类型',dispatch_date:'派单日期',actual_completed_at:'现场实际完工',notes:'备注',design_change_status:'设计变更状态',design_change_date:'设计变更日期',design_change_note:'设计变更说明',construction_company:'施工单位',construction_manager:'施工队长',problem_status:'问题站点',resource_entry_name:'资源录入名称',owner:'设计变更负责人',due_date:'设计变更时限',cost:'设计变更预计费用',ticket_no:'设计变更单号'};
  const HISTORY_NODE_LABELS={status:'状态',date:'办理日期',due_date:'截止日期',note:'备注'};
  function historyValue(value){
    if(value===null||value===undefined||value==='')return '—';
    if(typeof value==='boolean')return value?'是':'否';
    return String(value);
  }
  function projectLabelById(id){
    if(!id)return '未归属';
    const project=state.projects.find(item=>item.id===id);
    return project?project.name:'已删除或未归属';
  }
  function siteHistoryEntryHTML(item,siteId){
    const details=item.details&&typeof item.details==='object'?item.details:{};
    const parts=[];
    const fields=details.fields&&typeof details.fields==='object'?details.fields:{};
    for(const [key,change] of Object.entries(fields)){
      if(!change||typeof change!=='object')continue;
      const fmt=value=>key==='project_id'?projectLabelById(value):historyValue(value);
      parts.push(`${HISTORY_FIELD_LABELS[key]||key}：${fmt(change.before)} → ${fmt(change.after)}`);
    }
    const nodes=details.nodes&&typeof details.nodes==='object'?details.nodes:{};
    for(const [nodeId,change] of Object.entries(nodes)){
      if(!change||typeof change!=='object')continue;
      const nodeLabel=state.nodes.find(node=>node.id===nodeId)?.label||nodeId;
      const bits=[];
      for(const [key,diff] of Object.entries(change)){
        if(!diff||typeof diff!=='object')continue;
        bits.push(`${HISTORY_NODE_LABELS[key]||key} ${historyValue(diff.before)} → ${historyValue(diff.after)}`);
      }
      if(bits.length)parts.push(`${nodeLabel}：${bits.join('，')}`);
    }
    const ticket=details.design_ticket&&typeof details.design_ticket==='object'?details.design_ticket:{};
    for(const [key,change] of Object.entries(ticket)){
      if(!change||typeof change!=='object')continue;
      parts.push(`${HISTORY_FIELD_LABELS[key]||key}：${historyValue(change.before)} → ${historyValue(change.after)}`);
    }
    const parsed=new Date(item.at||'');
    const at=Number.isNaN(parsed.getTime())?String(item.at||'').replace('T',' ').slice(0,16):parsed.toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'});
    const title=String(item.summary||'更新站点').split('：')[0]||'更新站点';
    const nodeKeys=Object.keys(nodes);
    const restore=nodeKeys.length===1?`<button type="button" class="text-button history-restore" data-action="restore-history-node" data-entry="${esc(item.id)}">回退此节点</button>`:'';
    return `<li><time>${esc(at)}</time><div><strong>${esc(title)}</strong>${parts.length?`<small>${esc(parts.join('；'))}</small>`:''}</div>${restore}</li>`;
  }
  async function restoreHistoryNode(button){
    const siteId=state.selected?.id||button.closest('[data-site-history]')?.dataset.site;
    const entry=Number(button.dataset.entry||0);
    if(!siteId||!entry)return;
    if(!window.confirm('只回退这条记录中涉及的节点状态和办理日期，不会改动站点其他字段。确定继续？'))return;
    try{
      const data=await api(`/api/sites/${encodeURIComponent(siteId)}/history/${entry}/restore`,{method:'POST',body:JSON.stringify({confirm:true})});
      if(data.site)state.selected=data.site;
      render();
      toast('已回退该节点，变更历史保留原记录。');
    }catch(error){toast('回退失败：'+error.message,true);}
  }

  async function loadSiteHistory(details){
    const siteId=details.dataset.site;
    const body=details.querySelector('[data-site-history-body]');
    if(!siteId||!body)return;
    details.dataset.loaded='1';
    body.innerHTML='<span class="muted">加载中…</span>';
    try{
      const data=await api(`/api/sites/${encodeURIComponent(siteId)}/history`);
      const rows=Array.isArray(data.activity)?data.activity:[];
      body.innerHTML=rows.length?`<ul class="site-history-list">${rows.slice(0,20).map((item)=>siteHistoryEntryHTML(item,siteId)).join('')}</ul>`:'<span class="muted">暂无变更记录；修改基础信息、节点或设计变更后会出现在这里。</span>';
    }catch(error){
      body.innerHTML=`<span class="muted">加载失败：${esc(error.message)}</span>`;
    }
  }

  function renderOverview(){
    const sites=filteredBase();const t=totals(sites);
    const scope=`${selectedProjectIds().length} 项选择。明确未完成 ${t.pending} 项（未开始和办理中），待核对 ${t.unknown} 项，未归属 ${t.unassigned} 条。点击数字查看档案，合计按节点累加，站点可重复。圆点为零，待核对单列，已完成单独统计。横向滚动查看全部，节点办理日期与现场完工日期分开统计。`;
    return pageHeader('01','流程总览','按项目查缺项，按节点推进工程流程。',moreMenu(exportButton()+sourceNotice())+newSiteButton())+
      `<section class="panel" aria-label="节点与项目流程矩阵"><div class="panel-titlebar"><div class="panel-heading" aria-label="来源档案统计"><h3><strong class="stat-value">${formatNumber(sites.length)}</strong> 条档案</h3>${helpTip(scope)}</div><div class="panel-actions"><button type="button" class="text-button" data-action="toggle-overview-orientation">${state.overviewTransposed?'切换为按节点':'切换为按项目'}</button></div><div class="segment segments" role="group" aria-label="矩阵统计状态">${Object.entries(MODES).map(([k,v])=>`<button type="button" data-mode="${k}" class="${state.mode===k?'active':''}" aria-pressed="${state.mode===k}">${v}</button>`).join('')}</div></div><div class="toolbar">${projectControl()}${searchControl()}</div>${renderMatrix()}</section>`;
  }
  function filteredBase() {return state.sites.filter((s)=>projectMatches(s)&&keywordMatches(s));}
  function renderMatrix() {
    return state.overviewTransposed ? renderProjectMatrix() : renderNodeMatrix();
  }
  function renderProjectMatrix() {
    const sites=filteredBase();
    const selected=new Set(selectedProjectIds());
    const projects=state.projects.filter((p)=>selected.has(p.id)).map((p)=>({...p,unassigned:false}));
    const unassignedCount=sites.filter((site)=>!site.project_id).length;
    if(selected.has('unassigned') && unassignedCount)projects.push({id:null,name:'未归属',code:'UNASSIGNED',unassigned:true});
    const projectSites=(project)=>sites.filter((site)=>project.id===null?!site.project_id:site.project_id===project.id);
    const cellCount=(project,node)=>projectSites(project).filter((site)=>matchesMode(site.nodes[node.id].status,state.mode)).length;
    const cell=(project,node)=>{const num=cellCount(project,node);return `<td class="${project.unassigned?'unassigned-col':''}"><button type="button" class="matrix-number ${num?'nonzero':'zero'}" data-action="matrix-detail" data-node="${esc(node.id)}" data-project="${esc(project.id||'unassigned')}" aria-label="${esc(project.name)}，${esc(node.label)}，${MODES[state.mode]} ${num} 条，打开明细">${num||'—'}</button></td>`;};
    const rowTotal=(project)=>state.nodes.reduce((sum,node)=>sum+cellCount(project,node),0);
    const nodeTotals=state.nodes.map((node)=>sites.filter((site)=>matchesMode(site.nodes[node.id].status,state.mode)).length);
    const grandTotal=nodeTotals.reduce((sum,count)=>sum+count,0);
    const rows=projects.map(project=>{
      return `<tr class="${project.unassigned?'unassigned-row':''}${Number(project.focus)?' is-focused-project':''}"><th scope="row" class="project-row ${project.unassigned?'unassigned-col':''}">${project.unassigned?'<span class="project-name">未归属</span>':`<div class="matrix-project-name">${focusButton('project',project.id,Number(project.focus)===1,project.name)}<button type="button" class="record-name" data-action="daily-open-project" data-project-id="${esc(project.id)}" title="${esc(project.name)}">${esc(compactProject(project.name))}</button></div>`}</th>${state.nodes.map(node=>cell(project,node)).join('')}<td class="row-total-col"><span class="matrix-total-number" title="该行各节点数量合计，可重复计数">${rowTotal(project)}</span></td></tr>`;
    }).join('');
    const projectCount=projects.filter((project)=>!project.unassigned).length;
    const groups=[];
    for(const node of state.nodes){
      const last=groups[groups.length-1];
      if(last && last.key===node.group)last.size++;
      else groups.push({key:node.group,size:1});
    }
    const bands=groups.map(({key,size})=>`<td role="columnheader" colspan="${size}">${esc(GROUPS[key]||key)}</td>`).join('');
    const totalRow=`<tfoot><tr class="matrix-total-row"><th scope="row" class="project-row">合计</th>${state.nodes.map((node,index)=>`<td><button type="button" class="matrix-number" data-action="matrix-detail" data-node="${esc(node.id)}" data-project="all" aria-label="${esc(node.label)}，${MODES[state.mode]} 合计 ${nodeTotals[index]} 条，打开明细">${nodeTotals[index]}</button></td>`).join('')}<td class="row-total-col"><span class="matrix-total-number" title="全部节点数量总计，可重复计数">${grandTotal}</span></td></tr></tfoot>`;
    return `<div class="matrix-scroll" tabindex="0" aria-label="项目节点矩阵，可左右滚动"><table class="matrix matrix-projects" data-mode="${state.mode}"><thead><tr class="matrix-bands"><th class="project-row" scope="col" rowspan="2">项目 ${projectCount}${projects.some(p=>p.unassigned)?' + 未归属':''}</th>${bands}<th scope="col" rowspan="2" class="row-total-col">合计</th></tr><tr>${state.nodes.map(node=>`<th scope="col" class="matrix-node-head"><span class="node-label">${esc(node.short||node.label)}</span></th>`).join('')}</tr></thead><tbody>${rows}</tbody>${totalRow}</table></div>`;
  }
  function renderNodeMatrix() {
    const sites=filteredBase();
    const selected=new Set(selectedProjectIds());
    const projects=state.projects.filter((p)=>selected.has(p.id)).map((p)=>({...p,unassigned:false}));
    if(selected.has('unassigned'))projects.unshift({id:null,name:'未归属',code:'UNASSIGNED',unassigned:true});
    let previous='';
    return `<div class="matrix-scroll" tabindex="0" aria-label="流程矩阵，可左右滚动"><table class="matrix" data-mode="${state.mode}"><thead><tr><th class="node-col" scope="col">流程节点<span class="node-group">${state.nodes.length} NODES / 3 GROUPS</span></th><th class="total-col" scope="col">${state.mode==='pending'?'未完成':MODES[state.mode]}合计<span class="project-count">当前筛选范围</span></th>${projects.map((p)=>`<th scope="col" class="project-col ${p.unassigned?'unassigned-col':''}"><span class="project-code" title="${esc(p.code)}">${esc(p.code||'PROJECT')}</span><span class="project-name" title="${esc(p.name)}">${esc(shortProject(p.name))}</span><span class="project-count">${sites.filter((s)=>p.id===null?!s.project_id:s.project_id===p.id).length} 条档案</span></th>`).join('')}</tr></thead><tbody>${state.nodes.map((n,i)=>{const first=previous!==n.group;previous=n.group;const count=sites.filter((s)=>matchesMode(s.nodes[n.id].status,state.mode)).length;return `<tr class="${first&&i?'group-start':''}"><th scope="row" class="node-col">${first?`<span class="node-group">${GROUPS[n.group]||esc(n.group)}</span>`:''}<span class="node-label"><span class="node-number">${String(i+1).padStart(2,'0')}</span>${esc(n.short||n.label)}</span></th><td class="total-col"><button type="button" class="matrix-number" data-action="matrix-detail" data-node="${esc(n.id)}" data-project="all" aria-label="${esc(n.label)}，${MODES[state.mode]}合计 ${count} 条，打开明细">${count}</button></td>${projects.map((p)=>{const num=sites.filter((s)=>(p.id===null?!s.project_id:s.project_id===p.id)&&matchesMode(s.nodes[n.id].status,state.mode)).length;return `<td class="${p.unassigned?'unassigned-col':''}"><button type="button" class="matrix-number ${num?'nonzero':'zero'}" data-action="matrix-detail" data-node="${esc(n.id)}" data-project="${esc(p.id||'unassigned')}" aria-label="${esc(p.name)}，${esc(n.label)}，${MODES[state.mode]} ${num} 条，打开明细">${num||'—'}</button></td>`;}).join('')}</tr>`;}).join('')}</tbody></table></div>`;
  }
  const engineeringType = (site) => typeof site.type==='string'?site.type.trim():'';
  const archiveValueOrder = (a,b) => a===b?0:!a?1:!b?-1:a.localeCompare(b,'zh-CN');
  function constructionCompanies(site) {
    const manual = String(site.construction_company || '').trim();
    if (manual) return [manual];
    return [...new Set((site.source_records||[]).filter((record)=>record.source==='tasks')
      .map((record)=>record.record?.['施工单位']).filter((value)=>typeof value==='string')
      .map((value)=>value.trim()).filter(Boolean))].sort(archiveValueOrder);
  }
  const actualCompleted = (site) => String(site.actual_completed_at || '').slice(0, 10);
  function actualMatches(site) {
    const value = actualCompleted(site);
    if (state.actualMode === 'all') return true;
    if (state.actualMode === 'empty') return !value;
    if (state.actualMode === 'notempty') return !!value;
    if (!value) return false;
    if (state.actualMode === 'on') return !state.actualDate || value === state.actualDate;
    if (state.actualMode === 'range') {
      if (state.actualFrom && value < state.actualFrom) return false;
      if (state.actualTo && value > state.actualTo) return false;
      return true;
    }
    return true;
  }
  const initiationCompleted = (site) => String(site.initiation_date || '').slice(0, 10);
  function initiationMatches(site) {
    const value = initiationCompleted(site);
    if (state.initiationMode === 'all') return true;
    if (state.initiationMode === 'empty') return !value;
    if (state.initiationMode === 'notempty') return !!value;
    if (!value) return false;
    if (state.initiationMode === 'on') return !state.initiationDate || value === state.initiationDate;
    if (state.initiationMode === 'range') {
      if (state.initiationFrom && value < state.initiationFrom) return false;
      if (state.initiationTo && value > state.initiationTo) return false;
      return true;
    }
    return true;
  }
  const ledgerNodeDate = (site, nodeId) => String(site.nodes?.[nodeId]?.date || '').slice(0, 10);
  const nodeDateRangeActive = () => !!(state.nodeDateFrom || state.nodeDateTo);
  function nodeDateInRange(value) {
    if (!nodeDateRangeActive()) return true;
    if (!value) return false;
    if (state.nodeDateFrom && value < state.nodeDateFrom) return false;
    if (state.nodeDateTo && value > state.nodeDateTo) return false;
    return true;
  }
  function ledgerNodeDateMatches(site, nodeId = state.ledgerNode) {
    if (!nodeDateRangeActive()) return true;
    if (nodeId && nodeById(nodeId)) return nodeDateInRange(ledgerNodeDate(site, nodeId));
    return state.nodes.some(node => nodeDateInRange(ledgerNodeDate(site, node.id)));
  }
  const completionMissing = (site, kind) => {
    if (kind === 'dispatch') return !String(site.dispatch_date || '').trim();
    if (kind === 'actual') return !String(site.actual_completed_at || '').trim();
    if (kind === 'project') return !site.project_id;
    if (kind === 'code') return !String(site.code || '').trim();
    return false;
  };
  const completionCounts = () => state.summaryMode && state.shell?.counts?.completion ? ({
    dispatch: state.shell.counts.completion.dispatch || 0,
    actual: state.shell.counts.completion.actual || 0,
    project: state.shell.counts.completion.project || 0,
    code: state.shell.counts.completion.code || 0,
  }) : ({
    dispatch: state.sites.filter(site => completionMissing(site, 'dispatch')).length,
    actual: state.sites.filter(site => completionMissing(site, 'actual')).length,
    project: state.sites.filter(site => completionMissing(site, 'project')).length,
    code: state.sites.filter(site => completionMissing(site, 'code')).length,
  });
  function siteMaterialDate(siteId) {
    const dates = [];
    for (const doc of (state.materialDocs || [])) {
      const lines = Array.isArray(doc.lines) ? doc.lines : [];
      if (!lines.some(line => (line.allocations || []).some(allocation => allocation.site_id === siteId))) continue;
      const value = isoDay(doc.date) || isoDay(doc.created_at);
      if (value) dates.push(value);
    }
    return dates.sort()[0] || '';
  }
  function siteMaterialReceivedDate(siteId) {
    const dates = [];
    for (const doc of (state.materialDocs || [])) {
      const lines = Array.isArray(doc.lines) ? doc.lines : [];
      if (!lines.some(line => (line.allocations || []).some(allocation => allocation.site_id === siteId))) continue;
      const value = isoDay(doc.received_date);
      if (value) dates.push(value);
    }
    return dates.sort().pop() || '';
  }
  const COMPUTED_DUE_NODES = new Set(['supervision', 'installation', 'settlement']);
  function computedNodeDue(site, nodeId) {
    if (nodeId === 'supervision') {
      const received = siteMaterialReceivedDate(site.id);
      return received ? shiftDays(received, 7) : '';
    }
    if (nodeId === 'installation') {
      const received = siteMaterialReceivedDate(site.id);
      if (received) return shiftDays(received, 7);
      const base = isoDay(site.nodes?.supervision?.date);
      return base ? shiftDays(base, 1) : '';
    }
    if (nodeId === 'settlement') {
      const base = isoDay(site.nodes?.acceptance?.date);
      return base ? shiftDays(base, 7) : '';
    }
    return '';
  }
  function nodeEffectiveDue(site, nodeId) {
    const item = site.nodes?.[nodeId];
    if (!item) return '';
    return item.due_date || computedNodeDue(site, nodeId);
  }
  function deadlineFlag(site) {
    const candidates = state.nodes.map(node => {
      const item = site.nodes?.[node.id];
      if (!item || item.status === 'done') return null;
      const due = item.due_date || computedNodeDue(site, node.id);
      if (!due) return null;
      return {node, due, computed: !item.due_date && COMPUTED_DUE_NODES.has(node.id)};
    }).filter(Boolean).sort((a, b) => a.due.localeCompare(b.due));
    if (!candidates.length) return '';
    const next = candidates[0];
    const remaining = daysBetween(today(), next.due);
    if (remaining > 7) return '';
    const label = remaining < 0 ? `逾期 ${Math.abs(remaining)} 天` : remaining === 0 ? '今天截止' : `${remaining} 天后截止`;
    const kind = remaining < 0 ? 'overdue' : remaining === 0 ? 'today' : 'soon';
    const source = next.computed ? '自动计算' : '手工截止';
    return `<span class="deadline-flag ${kind}" data-testid="deadline-flag" title="${esc(next.node.label)} · ${esc(next.due)} · ${source}">${esc(label)}</span>`;
  }
  function completionStrip() {
    const counts = completionCounts();
    const chip = (kind, label) => `<button type="button" ${!counts[kind]&&state.completionFilter!==kind?'hidden':''} class="completion-chip ${state.completionFilter === kind ? 'is-active' : ''}" data-action="completion-filter" data-kind="${kind}" aria-pressed="${state.completionFilter === kind}">${label} <strong class="number">${counts[kind]}</strong></button>`;
    return `<div class="completion-strip tabs" role="group" aria-label="数据补全快捷筛选"><span class="completion-title">数据补全</span><button class="completion-chip" data-action="completion-filter" data-kind="all" aria-pressed="${state.completionFilter==='all'}">全部</button>${chip('dispatch', '缺派单日期')}${chip('actual', '缺现场完工')}${chip('project', '未归属项目')}${chip('code', '缺任务编码')}<button type="button" class="text-button completion-clear" data-action="completion-filter" data-kind="all" hidden>查看全部</button><span class="completion-hint">双击单元格直接补录</span></div>`;
  }
  const siteProblemStatus = (site) => Object.prototype.hasOwnProperty.call(PROBLEM_STATUSES,site.problem_status)?site.problem_status:'unknown';
  const multiValues = (value) => value === 'all' ? [] : (Array.isArray(value) ? value : [value]);
  const typeSelection = () => multiValues(state.engineeringType);
  const companySelection = () => multiValues(state.constructionCompany);
  function ledgerMultiFilter({kind, id, label, allLabel, options, selected, legacyOptions = options}) {
    const values = multiValues(selected);
    const active = values.length > 0;
    const trigger = active ? `${values.length} 项${label}` : allLabel;
    const open = state.multiOpen === kind;
    return `<div class="multi-filter" data-multi-kind="${kind}"><button type="button" id="${id}-trigger" class="field-select multi-trigger" data-multi-toggle="${kind}" aria-expanded="${open}" aria-haspopup="listbox">${esc(trigger)}<span class="multi-caret">▾</span></button><div class="multi-menu" ${open?'':'hidden'} role="listbox" aria-multiselectable="true"><div class="multi-menu-tools"><button type="button" class="text-button" data-multi-action="all" data-multi-kind="${kind}">全选</button><button type="button" class="text-button" data-multi-action="clear" data-multi-kind="${kind}">清除</button><span>已选 ${values.length} 项</span></div>${options.map(option=>`<label class="multi-option ${option.count===0?'is-empty':''}"><input type="checkbox" data-multi-kind="${kind}" data-multi-value="${esc(option.value)}" ${values.includes(option.value)?'checked':''}><span>${esc(option.label)}</span><small class="multi-option-count">${option.count??''}</small></label>`).join('')}</div><select id="${id}" class="legacy-filter-select" aria-label="${allLabel}" tabindex="-1"><option value="all">${allLabel}</option>${legacyOptions.map(option=>`<option value="${esc(option.value)}" ${values[0]===option.value?'selected':''}>${esc(option.label)}</option>`).join('')}</select></div>`;
  }
  function ledgerScope() {
    return state.sites.filter((s)=>(state.view!=='unassigned'||!s.project_id)&&projectMatches(s)&&keywordMatches(s)&&
      (()=>{const selected=typeSelection();return selected.length===0||selected.includes(`type:${engineeringType(s)}`)||(!engineeringType(s)&&selected.includes('type:'));})()&&
      (state.problemStatus==='all'||siteProblemStatus(s)===state.problemStatus)&&
      (()=>{const selected=companySelection();if(selected.length===0)return true;const names=constructionCompanies(s);return names.length===0?selected.includes('company:'):names.some(name=>selected.includes(`company:${name}`));})()&&
      actualMatches(s)&&initiationMatches(s)&&(state.completionFilter==='all'||completionMissing(s,state.completionFilter)));
  }
  function ledgerClassificationFilters() {
    if (state.summaryMode) return '';
    // Visible choices follow the current project/actual/keyword scope; keep selected values so they never disappear.
    const scopeSites = state.sites.filter(site => (state.view !== 'unassigned' || !site.project_id) && projectMatches(site) && keywordMatches(site) && actualMatches(site) && (state.problemStatus === 'all' || siteProblemStatus(site) === state.problemStatus) && (state.completionFilter === 'all' || completionMissing(site, state.completionFilter)));
    const typeCounts = new Map();
    const companyCounts = new Map();
    for (const site of scopeSites) {
      const type = engineeringType(site);
      typeCounts.set(type, (typeCounts.get(type) || 0) + 1);
      const companies = constructionCompanies(site);
      if (companies.length) for (const company of companies) companyCounts.set(company, (companyCounts.get(company) || 0) + 1);
      else companyCounts.set('', (companyCounts.get('') || 0) + 1);
    }
    for (const value of typeSelection()) if (value.startsWith('type:')) { const key = value.slice(5); if (!typeCounts.has(key)) typeCounts.set(key, 0); }
    for (const value of companySelection()) if (value.startsWith('company:')) { const key = value.slice(8); if (!companyCounts.has(key)) companyCounts.set(key, 0); }
    const typeKeys = [...typeCounts.keys()].sort(archiveValueOrder);
    const companyKeys = [...companyCounts.keys()].sort(archiveValueOrder);
    const typeOptions = typeKeys.map(type => ({value:`type:${type}`, label:type || '未填写', count:typeCounts.get(type)}));
    const companyOptions = companyKeys.map(company => ({value:`company:${company}`, label:company || '未填写', count:companyCounts.get(company)}));
    const allTypes = new Set(state.sites.map(engineeringType));
    const allCompanies = new Set();
    for (const site of state.sites) { const names = constructionCompanies(site); if (names.length) for (const name of names) allCompanies.add(name); else allCompanies.add(''); }
    for (const value of typeSelection()) if (value.startsWith('type:')) allTypes.add(value.slice(5));
    for (const value of companySelection()) if (value.startsWith('company:')) allCompanies.add(value.slice(8));
    const legacyTypeOptions = [...allTypes].sort(archiveValueOrder).map(type => ({value:`type:${type}`,label:type || '未填写'}));
    const legacyCompanyOptions = [...allCompanies].sort(archiveValueOrder).map(company => ({value:`company:${company}`,label:company || '未填写'}));
    return `<div class="ledger-filter-field"><span>工程类型</span>${ledgerMultiFilter({kind:'ledger-type',id:'type-filter',label:'类型',allLabel:'全部类型',options:typeOptions,legacyOptions:legacyTypeOptions,selected:state.engineeringType})}</div><div class="ledger-filter-field"><span>施工单位</span>${ledgerMultiFilter({kind:'ledger-company',id:'company-filter',label:'单位',allLabel:'全部单位',options:companyOptions,legacyOptions:legacyCompanyOptions,selected:state.constructionCompany})}</div><label class="ledger-filter-field" for="problem-filter"><span>问题站点</span><select id="problem-filter" class="field-select" aria-label="筛选问题站点"><option value="all" ${state.problemStatus==='all'?'selected':''}>全部问题</option>${Object.entries(PROBLEM_STATUSES).map(([key,label])=>`<option value="${key}" ${state.problemStatus===key?'selected':''}>${esc(label)}</option>`).join('')}</select></label>`;
  }
  function ledgerNodeStatus(site,id=state.ledgerNode) {
    const raw=site.nodes?.[id]?.status;
    return Object.prototype.hasOwnProperty.call(STATUSES,raw)?raw:'unknown';
  }
  function ledgerSites() {
    return ledgerScope().filter((s)=>{
      if(!ledgerNodeDateMatches(s))return false;
      if(state.status==='all')return true;
      if(nodeById(state.ledgerNode))return matchesMode(ledgerNodeStatus(s),state.status);
      const ranged=nodeDateRangeActive();
      const activeNodes=ranged?state.nodes.filter(n=>nodeDateInRange(ledgerNodeDate(s,n.id))):state.nodes;
      if(!activeNodes.length)return false;
      if(!ranged){
        const states=activeNodes.map(n=>s.nodes?.[n.id]?.status||'unknown');
        if(state.status==='done')return states.every(v=>v==='done');
        if(state.status==='pending')return states.some(v=>matchesMode(v,'pending'));
        return states.includes(state.status);
      }
      if(state.status==='pending')return activeNodes.some(n=>matchesMode(ledgerNodeStatus(s,n.id),'pending'));
      if(state.status==='done')return state.nodes.every(n=>ledgerNodeStatus(s,n.id)==='done');
      return activeNodes.some(n=>ledgerNodeStatus(s,n.id)===state.status);
    });
  }
  function ledgerNodeCounts() {
    const counts={all:0,done:0,pending:0,unknown:0,in_progress:0,not_started:0};
    const nodeId=state.ledgerNode;
    if(!nodeById(nodeId))return counts;
    if(state.summaryMode&&ledgerServerFresh()&&ledgerServer.nodeStatusCounts)return {...ledgerServer.nodeStatusCounts};
    for(const site of ledgerScope()){
      if(!ledgerNodeDateMatches(site,nodeId))continue;
      const status=ledgerNodeStatus(site,nodeId);counts.all++;counts[status]++;
      if(matchesMode(status,'pending'))counts.pending++;
    }
    return counts;
  }
  function ledgerNodeDateCounts() {
    if(state.summaryMode&&ledgerServerFresh()&&ledgerServer.nodeDateCounts){
      return state.nodes.map(node=>({node,count:Number(ledgerServer.nodeDateCounts[node.id])||0}));
    }
    const active=nodeDateRangeActive();
    const counts=new Map(state.nodes.map(node=>[node.id,0]));
    for(const site of ledgerScope()){
      for(const node of state.nodes){
        if(active&&!nodeDateInRange(ledgerNodeDate(site,node.id)))continue;
        counts.set(node.id,(counts.get(node.id)||0)+1);
      }
    }
    return state.nodes.map(node=>({node,count:counts.get(node.id)||0}));
  }
  const LEDGER_VIEW_STORE = 'telecom.ledger.views.v1';
  let ledgerViewCache = null;
  function savedLedgerViews() {
    if (ledgerViewCache) return ledgerViewCache;
    try {
      const saved = JSON.parse(localStorage.getItem(LEDGER_VIEW_STORE) || '[]');
      ledgerViewCache = Array.isArray(saved) ? saved.filter(view => view && typeof view.name === 'string' && view.state) : [];
    } catch (_) { ledgerViewCache = []; }
    return ledgerViewCache;
  }
  function persistLedgerViews(views) { ledgerViewCache = views; try { localStorage.setItem(LEDGER_VIEW_STORE, JSON.stringify(views)); } catch (_) {} }
  function captureLedgerView() {
    const keys = ['project','keyword','status','ledgerNode','engineeringType','problemStatus','constructionCompany','completionFilter','actualMode','actualDate','actualFrom','actualTo','initiationMode','initiationDate','initiationFrom','initiationTo','nodeDateFrom','nodeDateTo'];
    const stateSnapshot = {};
    for (const key of keys) stateSnapshot[key] = Array.isArray(state[key]) ? [...state[key]] : state[key];
    return {state: stateSnapshot, sort: {...state.sort}, widths: {...(loadSiteColWidths() || {})}};
  }
  function ledgerViewSelect() {
    const views = savedLedgerViews();
    return `<div class="ledger-view-control"><span>视图</span><select id="ledger-view-select" class="field-select" aria-label="选择台账视图"><option value="" ${!state.activeLedgerView?'selected':''}>临时筛选</option>${views.map(view => `<option value="${esc(view.id)}" ${state.activeLedgerView===view.id?'selected':''}>${esc(view.name)}</option>`).join('')}</select><button type="button" class="text-button" data-action="open-ledger-view">保存视图</button><button type="button" class="text-button" data-action="delete-ledger-view">删除</button><label class="ledger-sort-quick"><span>排序</span><select id="ledger-sort-quick" class="field-select" aria-label="台账排序">${[['default','默认排序'],['updated','最近更新'],['dispatch','派单日期'],['initiation','立项日期']].map(([key,label])=>`<option value="${key}" ${state.sort.key===key?'selected':''}>${label}</option>`).join('')}</select></label></div>`;
  }
  async function applyLedgerView(view) {
    if (!view || !view.state) return;
    const needsFull = state.summaryMode && ((view.state.engineeringType && view.state.engineeringType !== 'all') || (view.state.constructionCompany && view.state.constructionCompany !== 'all') || (view.state.initiationMode && view.state.initiationMode !== 'all'));
    if (needsFull) {
      state.summaryMode = false; state.shellOnly = true; state.loading = true; renderShell();
      await bootstrap();
      Object.assign(state, view.state);
      if(!('nodeDateFrom' in view.state)) state.nodeDateFrom='';
      if(!('nodeDateTo' in view.state)) state.nodeDateTo='';
      state.sort = view.sort && SITE_SORT_VALUES[view.sort.key] ? {...view.sort} : {key:'default',dir:'asc'};
      state.page = 1; state.activeLedgerView = view.id; state.bulk = {mode:false,ids:new Set()};
      render();
      toast(`已应用视图：${view.name}`);
      return;
    }
    Object.assign(state, view.state);
    if(!('nodeDateFrom' in view.state)) state.nodeDateFrom='';
    if(!('nodeDateTo' in view.state)) state.nodeDateTo='';
    const sort = view.sort && SITE_SORT_VALUES[view.sort.key] ? {...view.sort} : {key:'default',dir:'asc'};
    state.sort = sort;
    state.page = 1;
    state.activeLedgerView = view.id;
    state.bulk = {mode:false,ids:new Set()};
    state.multiOpen = null;
    if (view.widths && Object.keys(view.widths).length) {
      siteColWidths = {...view.widths};
      persistSiteColWidths();
    }
    render();
    toast(`已应用视图：${view.name}`);
  }
  function openLedgerViewDialog() {
    const select = $('ledger-view-select');
    const view = savedLedgerViews().find(item => item.id === select?.value);
    $('ledger-view-name').value = view?.name || '';
    $('ledger-view-error').hidden = true;
    $('ledger-view-dialog').showModal();
    $('ledger-view-name').focus();
  }
  function saveLedgerViewFromDialog() {
    const name = $('ledger-view-name').value.trim();
    if (!name) {
      $('ledger-view-error').hidden = false;
      $('ledger-view-error').textContent = '请填写视图名称';
      return;
    }
    const views = savedLedgerViews().slice();
    const existing = views.find(view => view.name === name);
    const payload = {id: existing?.id || `view-${Date.now().toString(36)}`, name, createdAt: existing?.createdAt || new Date().toISOString(), ...captureLedgerView()};
    const index = views.findIndex(view => view.id === payload.id);
    if (index >= 0) views[index] = payload; else views.push(payload);
    persistLedgerViews(views);
    $('ledger-view-dialog').close();
    state.activeLedgerView = payload.id;
    render();
    toast('视图已保存');
  }
  function deleteLedgerView() {
    const select = $('ledger-view-select');
    const id = select?.value;
    const view = savedLedgerViews().find(item => item.id === id);
    if (!view) { toast('请先选择一个已保存视图', true); return; }
    if (!window.confirm(`删除视图“${view.name}”？`)) return;
    persistLedgerViews(savedLedgerViews().filter(item => item.id !== id));
    state.activeLedgerView = null;
    render();
    toast('视图已删除');
  }
  function ledgerFilters() {
    const node=nodeById(state.ledgerNode),counts=node?ledgerNodeCounts():null;
    const choices=node?[['all','全部状态'],['done','已完成'],['pending','未完成'],['unknown','待核对'],['in_progress','办理中'],['not_started','未开始']]:[['all','全部状态'],['pending','含明确未完成节点'],['unknown','含待核对节点'],['in_progress','含办理中节点'],['not_started','含未开始节点'],['done','全部节点已完成']];
    return `${searchControl()}${state.view==='unassigned'?'':projectControl()}<select id="node-filter" class="field-select" aria-label="筛选流程环节"><option value="all" ${!node?'selected':''}>全部环节</option>${state.nodes.map((n,i)=>`<option value="${esc(n.id)}" ${state.ledgerNode===n.id?'selected':''}>${String(i+1).padStart(2,'0')} · ${esc(n.label)}</option>`).join('')}</select>
      <button class="button" data-action="toggle-advanced-filters" aria-expanded="${state.filtersAdvanced}">更多筛选</button>
      ${state.filtersAdvanced?'<button class="sheet-mask" aria-label="关闭更多筛选" data-action="toggle-advanced-filters"></button>':''}
      <aside class="filter-sheet ledger-filters" ${state.filtersAdvanced?'':'hidden'}>
      <div class="dialog-head"><h3>更多筛选</h3><button class="icon-button" data-action="toggle-advanced-filters">×</button></div>
      <div class="filter-body">${ledgerClassificationFilters()}<label class="ledger-filter-field" data-advanced for="status-filter"><span>${node?'环节状态':'整条流程状态'}</span><select id="status-filter" class="field-select" aria-label="${node?'筛选所选环节状态':'筛选整条流程状态'}">${choices.map(([k,v])=>`<option value="${k}" ${state.status===k?'selected':''}>${v}${counts?`（${counts[k]}）`:''}</option>`).join('')}</select></label><div class="ledger-filter-field actual-filter" data-advanced><span>现场实际完工</span><div class="actual-filter-controls"><select id="actual-mode" class="field-select" aria-label="筛选现场实际完工"><option value="all" ${state.actualMode==='all'?'selected':''}>全部</option><option value="on" ${state.actualMode==='on'?'selected':''}>指定日期</option><option value="range" ${state.actualMode==='range'?'selected':''}>时间段</option><option value="empty" ${state.actualMode==='empty'?'selected':''}>空</option><option value="notempty" ${state.actualMode==='notempty'?'selected':''}>不为空</option></select>${state.actualMode==='on'?`<input type="date" id="actual-date" class="field-select" value="${esc(state.actualDate)}" aria-label="现场实际完工日期">`:''}${state.actualMode==='range'?`<input type="date" id="actual-from" class="field-select" value="${esc(state.actualFrom)}" aria-label="现场实际完工起始日期"><span class="actual-range-sep">至</span><input type="date" id="actual-to" class="field-select" value="${esc(state.actualTo)}" aria-label="现场实际完工结束日期">`:''}</div></div><div class="ledger-filter-field actual-filter initiation-filter" data-advanced><span>立项日期</span><div class="actual-filter-controls"><select id="initiation-mode" class="field-select" aria-label="筛选立项日期"><option value="all" ${state.initiationMode==='all'?'selected':''}>全部</option><option value="on" ${state.initiationMode==='on'?'selected':''}>指定日期</option><option value="range" ${state.initiationMode==='range'?'selected':''}>时间段</option><option value="empty" ${state.initiationMode==='empty'?'selected':''}>空</option><option value="notempty" ${state.initiationMode==='notempty'?'selected':''}>不为空</option></select>${state.initiationMode==='on'?`<input type="date" id="initiation-date" class="field-select" value="${esc(state.initiationDate)}" aria-label="立项日期">`:''}${state.initiationMode==='range'?`<input type="date" id="initiation-from" class="field-select" value="${esc(state.initiationFrom)}" aria-label="立项起始日期"><span class="actual-range-sep">至</span><input type="date" id="initiation-to" class="field-select" value="${esc(state.initiationTo)}" aria-label="立项结束日期">`:''}</div></div>${ledgerNodeDateControl()}</div>
      <div class="dialog-actions"><button class="text-button" data-action="reset-filters">重置筛选</button><button class="button primary" data-action="toggle-advanced-filters">完成</button></div></aside>`;
  }
  function ledgerNodeSummary() {
    const node=nodeById(state.ledgerNode);
    if(!node)return '';
    const counts=ledgerNodeCounts();
    return `<section class="ledger-node-summary" aria-label="所选环节档案数量"><div class="ledger-summary-heading"><strong>${esc(node.label)}</strong><span>当前项目、工程类型、施工单位、问题标记及关键词范围 · 来源档案数量</span></div><div class="ledger-counts">${[['all','范围合计'],['done','已完成'],['pending','未完成'],['unknown','待核对']].map(([key,label])=>`<button type="button" id="ledger-count-${key}" class="ledger-filter-count ${key}" data-action="ledger-status" data-status="${key}" aria-pressed="${state.status===key}" aria-label="${esc(node.label)}，${label} ${counts[key]} 条，点击筛选"><span>${label}</span><strong data-count-value>${formatNumber(counts[key])}</strong><small>条</small></button>`).join('')}</div><p>未完成 = 未开始 ${counts.not_started} + 办理中 ${counts.in_progress}；待核对单列，不计入未完成。点击数量查看清单。</p></section>`;
  }
  function ledgerNodeDatePanel() {
    const counts=ledgerNodeDateCounts();
    const active=nodeDateRangeActive();
    const rangeLabel=active?`${esc(state.nodeDateFrom||'不限')} 至 ${esc(state.nodeDateTo||'不限')}`:'全部时间';
    return `<section class="ledger-node-date-panel" aria-label="流程节点办理日期与站点数量"><div class="ledger-node-date-head"><strong>节点办理日期</strong><span>${rangeLabel} · 按当前其他筛选条件统计站点数，点击节点筛选</span><div class="ledger-node-date-inputs"><label for="node-date-from">开始<input type="date" id="node-date-from" class="field-select" value="${esc(state.nodeDateFrom)}" aria-label="节点办理开始日期"></label><label for="node-date-to">至<input type="date" id="node-date-to" class="field-select" value="${esc(state.nodeDateTo)}" aria-label="节点办理结束日期"></label>${active?'<button type="button" class="text-button" data-action="clear-node-date">清除日期</button>':''}</div></div><div class="ledger-node-date-counts">${counts.map(({node,count})=>`<button type="button" class="ledger-node-date-chip ${state.ledgerNode===node.id?'is-active':''}" data-action="ledger-node-pick" data-node="${esc(node.id)}" aria-pressed="${state.ledgerNode===node.id}" aria-label="${esc(node.label)}，${count} 个站点，点击筛选"><span>${esc(node.label)}</span><strong data-node-date-count="${esc(node.id)}">${formatNumber(count)}</strong></button>`).join('')}</div></section>`;
  }
  function ledgerNodeDateControl() {
    const active=nodeDateRangeActive();
    const rangeTitle=active?`节点办理日期：${esc(state.nodeDateFrom||'不限')} 至 ${esc(state.nodeDateTo||'不限')}`:'按流程节点办理日期筛选并查看各节点站点数';
    return `<span class="ledger-node-date-filter"><button type="button" class="text-button ledger-node-date-toggle${active?' is-active':''}" data-action="toggle-node-date" aria-expanded="${state.nodeDateOpen?'true':'false'}" title="${rangeTitle}">日期${active?' · 已设':''}</button>${state.nodeDateOpen?ledgerNodeDatePanel():''}</span>`;
  }
  function ledgerWorkflowCells(site,nodeId) {
    if(!nodeId){
      const current=state.nodes.find(n=>site.nodes?.[n.id]?.status!=='done');
      const meta=`${designChangeMark(site)}${deadlineFlag(site)}${site.issues?.length?'<span title="待核对来源">⚑</span>':''}`;return `<td data-col="main"><div class="ledger-main-cell">${flowScale(site)}<span hidden>${workflowStageBadge(site,'main')}</span></div></td><td data-col="resources">${esc(current?.label||'全部完成')}${meta?`<div class="ledger-main-meta">${meta}</div>`:''}<span hidden>${workflowStageBadge(site,'resources')}</span></td>`;}
    const status=ledgerNodeStatus(site,nodeId);
    return `<td data-col="node"><span class="workflow-stage ${status}" data-testid="ledger-node-status" data-node="${esc(nodeId)}" data-status="${status}">${STATUSES[status]}</span></td><td class="number" data-col="nodedate" data-testid="ledger-node-date">${esc(site.nodes?.[nodeId]?.date||'—')}</td>`;
  }
  function workflowStageBadge(site,group) {
    const nodes=state.nodes.filter((n)=>n.group===group);
    // Only recorded completion advances this group; later done nodes never skip an unknown.
    const node=nodes.find((n)=>site.nodes?.[n.id]?.status!=='done')||nodes[nodes.length-1];
    const recordedStatus=node?site.nodes?.[node.id]?.status:undefined;
    const status=typeof recordedStatus==='string'&&Object.prototype.hasOwnProperty.call(STATUSES,recordedStatus)?recordedStatus:'unknown';
    const label=node?(node.short||node.label||'流程待核对'):'流程待核对';
    const description=`${label} · ${STATUSES[status]}`;
    const text=status==='done'||status==='not_started'?label:description;
    return `<span class="workflow-stage ${status}" data-testid="workflow-stage" data-workflow-group="${esc(group)}" data-node="${esc(node?.id||'')}" data-status="${status}" title="${esc(description)}" aria-label="${esc(description)}">${esc(text)}</span>`;
  }
  function ledgerTypeCell(site) {
    const type=engineeringType(site);
    return `<td class="inline-cell" data-col="type" data-testid="site-engineering-type" data-inline-field="type" data-site="${esc(site.id)}" data-engineering-type="${esc(type)}" title="双击修改工程类型"><span class="site-engineering-type${type?'':' empty'}">${esc(type||'未填写')}</span></td>`;
  }
  function ledgerCompanyCell(site) {
    const companies=constructionCompanies(site),text=companies.join('、');
    return `<td class="construction-company-cell inline-cell" data-col="company" data-testid="site-construction-company" data-inline-field="construction_company" data-site="${esc(site.id)}" title="双击修改施工单位（手工）">${text?esc(text):'<span class="empty-company">未填写</span>'}</td>`;
  }
  function ledgerManagerCell(site) {
    const manager=String(site.construction_manager||'').trim();
    return `<td class="construction-manager-cell" data-col="manager" data-testid="site-construction-manager" title="${esc(manager||'未填写施工队长')}">${manager?esc(manager):'<span class="empty-company">未填写</span>'}</td>`;
  }
  function siteProblemBadge(site) {
    const status=siteProblemStatus(site);
    return `<span class="site-problem-flag ${status}" data-testid="site-problem-flag" data-problem-status="${status}" title="${esc(PROBLEM_STATUSES[status])} · 打开站点可手动修改">${PROBLEM_STATUSES[status]}</span>`;
  }
  function siteNotesCell(site) {
    const notes=String(site.notes??'');
    return `<td class="site-notes-cell" data-col="notes" data-testid="site-ledger-notes"><span class="site-note-preview${notes.trim()?'':' empty'}" title="${esc(notes.trim()?notes:'暂无备注 · 打开站点可填写档案备注')}">${notes.trim()?esc(notes):'—'}</span></td>`;
  }
  const SORT_STATUS_RANK={not_started:0,in_progress:1,unknown:2,done:3};
  const SORT_PROBLEM_RANK={problem:0,normal:1,unknown:2};
  function stageSortStatus(site,group){const nodes=state.nodes.filter((n)=>n.group===group);const node=nodes.find((n)=>site.nodes?.[n.id]?.status!=='done')||nodes[nodes.length-1];const raw=node?site.nodes?.[node.id]?.status:undefined;return typeof raw==='string'&&Object.prototype.hasOwnProperty.call(STATUSES,raw)?raw:'unknown';}
  const SITE_SORT_VALUES={
    dispatch:(s)=>String(s.dispatch_date||'').trim(),
    initiation:(s)=>String(s.initiation_date||'').trim(),
    type:(s)=>engineeringType(s),
    name:(s)=>String(s.name||'').trim(),
    company:(s)=>constructionCompanies(s).join('、').trim(),
    manager:(s)=>String(s.construction_manager||'').trim(),
    project:(s)=>String(projectName(s.project_id)).trim(),
    main:(s)=>SORT_STATUS_RANK[stageSortStatus(s,'main')],
    resources:(s)=>SORT_STATUS_RANK[stageSortStatus(s,'resources')],
    node:(s)=>SORT_STATUS_RANK[ledgerNodeStatus(s)],
    nodedate:(s)=>s.nodes?.[state.ledgerNode]?.date||'',
    actual:(s)=>s.actual_completed_at||'',
    taskcode:(s)=>s.code||'',
    problem:(s)=>SORT_PROBLEM_RANK[siteProblemStatus(s)],
    notes:(s)=>String(s.notes||'').trim(),
    updated:(s)=>String(s.updated_at||'').trim(),
  };
  function sortedLedgerSites(sites) {
    const {key,dir}=state.sort;const get=SITE_SORT_VALUES[key];
    if(key==='default'||!get)return sites;
    const mult=dir==='desc'?-1:1;
    return sites.slice().sort((a,b)=>{
      const va=get(a),vb=get(b);
      let cmp=typeof va==='number'&&typeof vb==='number'?va-vb:String(va).localeCompare(String(vb),'zh-CN');
      if(cmp===0)cmp=String(a.name||'').localeCompare(String(b.name||''),'zh-CN');
      return cmp*mult;
    });
  }
  const SITE_COL_STORAGE = 'telecom.site-columns.v1';
  const DESIGN_COL_STORAGE = 'telecom.design-columns.v1';
  const USAGE_COL_STORAGE = 'telecom.usage-columns.v1';
  let siteColWidths = null;
  let designColWidths = null;
  let usageColWidths = null;
  function loadColWidths(table){
    if(table?.classList.contains('usage-table')){
      if(!usageColWidths){
        try { usageColWidths = JSON.parse(localStorage.getItem(USAGE_COL_STORAGE) || '{}') || {}; }
        catch (_) { usageColWidths = {}; }
      }
      return usageColWidths;
    }
    if(table?.classList.contains('design-table')){
      if(!designColWidths){
        try { designColWidths = JSON.parse(localStorage.getItem(DESIGN_COL_STORAGE) || '{}') || {}; }
        catch (_) { designColWidths = {}; }
      }
      return designColWidths;
    }
    return loadSiteColWidths();
  }
  function persistColWidths(table){
    if(table?.classList.contains('usage-table')){
      try { localStorage.setItem(USAGE_COL_STORAGE, JSON.stringify(usageColWidths || {})); } catch (_) {}
      return;
    }
    if(table?.classList.contains('design-table')){
      try { localStorage.setItem(DESIGN_COL_STORAGE, JSON.stringify(designColWidths || {})); } catch (_) {}
      return;
    }
    persistSiteColWidths();
  }
  function loadSiteColWidths(){
    if(siteColWidths) return siteColWidths;
    try { siteColWidths = JSON.parse(localStorage.getItem(SITE_COL_STORAGE) || '{}') || {}; }
    catch (_) { siteColWidths = {}; }
    return siteColWidths;
  }
  function persistSiteColWidths(){
    try { localStorage.setItem(SITE_COL_STORAGE, JSON.stringify(siteColWidths || {})); } catch (_) {}
  }
  function fitScrollTables(){
    for(const wrap of document.querySelectorAll('.site-ledger-wrap,.material-ledger-wrap')){
      if(!wrap.isConnected) continue;
      const top=wrap.getBoundingClientRect().top;
      const ledger=wrap.classList.contains('site-ledger-wrap');
      if(ledger){
        const footer=wrap.closest('.panel')?.querySelector('.panel-footer');
        const footerHeight=footer?.getBoundingClientRect().height||0;
        const available=Math.max(220, Math.floor(window.innerHeight-top-footerHeight-18));
        wrap.style.maxHeight=available+'px';
        continue;
      }
      const base=Math.max(240, Math.min(window.innerHeight-90, window.innerHeight-top-28));
      const cap=window.innerHeight*0.9;
      const available=Math.max(base, Math.min(Math.round(cap), base*2));
      wrap.style.maxHeight=Math.round(available)+'px';
    }
  }
  window.fitScrollTables=fitScrollTables;
  function siteLedgerTable(){ return document.querySelector('.site-ledger-table'); }
  function siteColThs(table){ return table ? [...table.querySelectorAll('thead th[data-col]')] : []; }
  function siteColComplete(widths, ths){
    const keys = ths.map(th => th.dataset.col);
    return keys.length > 0 && Object.keys(widths).length === keys.length && keys.every(key => Number(widths[key]) > 0);
  }
  function applyColWidths(table){
    const ths = siteColThs(table);
    if(!ths.length) return;
    const widths = loadColWidths(table);
    if(!siteColComplete(widths, ths)) return;
    for(const th of ths) th.style.width = Number(widths[th.dataset.col]) + 'px';
    const head = table.querySelector('thead tr');
    const total = head ? [...head.children].reduce((sum, cell) => sum + (cell.dataset.col ? cell.hidden?0:Number(widths[cell.dataset.col]) || 0 : cell.getBoundingClientRect().width), 0) : 0;
    if(total > 0){ table.style.width = Math.ceil(total) + 'px'; table.style.minWidth = Math.ceil(total) + 'px'; }
  }
  function applySiteColWidths(){ applyColWidths(siteLedgerTable()); }
  function applyDesignColWidths(){ applyColWidths(document.querySelector('.design-table')); }
  function applyUsageColWidths(){ applyColWidths(document.querySelector('.usage-table')); }
  function captureColWidths(table){
    const ths = siteColThs(table);
    if(!table || !ths.length) return {};
    if(siteColComplete(loadColWidths(table), ths)) return loadColWidths(table);
    const fresh = {};
    for(const th of ths) fresh[th.dataset.col] = th.hidden?120:Math.round(th.getBoundingClientRect().width);
    if(table.classList.contains('usage-table')) usageColWidths = fresh;
    else if(table.classList.contains('design-table')) designColWidths = fresh;
    else siteColWidths = fresh;
    applyColWidths(table);
    return loadColWidths(table);
  }
  function captureSiteColWidths(){ return captureColWidths(siteLedgerTable()); }
  function resizeSiteTableToWidths(table){
    const head = table?.querySelector('thead tr');
    if(!head) return;
    const total = [...head.children].reduce((sum, cell) => {
      if(cell.hidden)return sum;
      const width = Number.parseFloat(cell.style.width);
      return sum + (width > 0 ? width : cell.getBoundingClientRect().width);
    }, 0);
    if(total > 0){ table.style.width = Math.ceil(total) + 'px'; table.style.minWidth = Math.ceil(total) + 'px'; }
  }
  function resetSiteColWidths(){
    siteColWidths = {};
    try { localStorage.removeItem(SITE_COL_STORAGE); } catch (_) {}
    const table = siteLedgerTable(); if(table){ table.style.width = ''; table.style.minWidth = ''; }
    for(const th of siteColThs(siteLedgerTable())) th.style.width = '';
    render();
    toast('列宽已恢复默认');
  }
  let siteColDrag = null;
  function startSiteColResize(event, handle){
    if(event.button !== undefined && event.button !== 0) return;
    event.preventDefault(); event.stopPropagation();
    const table = handle.closest('table'); const th = handle.closest('th'); if(!table || !th) return;
    const widths = captureColWidths(table);
    siteColDrag = {table, th, key: th.dataset.col, startX: event.clientX, startWidth: th.getBoundingClientRect().width, moved: false};
    try { handle.setPointerCapture?.(event.pointerId); } catch (_) {}
    document.body.classList.add('is-col-resizing');
  }
  function moveSiteColResize(event){
    if(!siteColDrag) return;
    event.preventDefault();
    const width = Math.max(50, Math.round(siteColDrag.startWidth + event.clientX - siteColDrag.startX));
    siteColDrag.moved = true;
    siteColDrag.th.style.width = width + 'px';
    siteColDrag.widths = null;
    loadColWidths(siteColDrag.table)[siteColDrag.key] = width;
    resizeSiteTableToWidths(siteColDrag.table);
  }
  function endSiteColResize(){
    if(!siteColDrag) return;
    if(siteColDrag.moved) persistColWidths(siteColDrag.table);
    document.body.classList.remove('is-col-resizing');
    siteColDrag = null;
  }

  const SITE_COL_STORE='telecom.site.columns.v1', SITE_DENSITY_STORE='telecom.site.density.v1';
  const SITE_COLUMN_DEFS=[['dispatch','派单日期'],['initiation','立项日期'],['type','工程类型'],['project','项目归属'],['taskcode','任务编码'],['company','施工单位'],['manager','施工队长'],['main','流程进度'],['resources','当前环节'],['node','环节状态'],['nodedate','办理日期'],['actual','现场完工'],['problem','问题标记'],['notes','备注']];
  function siteColumns(){
    if(!state.siteCols){
      let saved={};try{saved=JSON.parse(localStorage.getItem(SITE_COL_STORE)||'{}')||{};}catch(_){}
      state.siteCols={};for(const [key] of SITE_COLUMN_DEFS)state.siteCols[key]=saved[key]??['project','main','resources','node','nodedate','actual'].includes(key);
    }
    return state.siteCols;
  }
  function hiddenSiteColumns(){const required={dispatch:'dispatch',actual:'actual',project:'project',code:'taskcode'}[state.completionFilter];return SITE_COLUMN_DEFS.filter(([key])=>key!==required&&!siteColumns()[key]).map(([key])=>key).join(' ');}
  function toggleSiteColumn(key){const cols=siteColumns();cols[key]=!cols[key];try{localStorage.setItem(SITE_COL_STORE,JSON.stringify(cols));}catch(_){}render();}
  function siteColumnPicker(){
    const cols=siteColumns();
    return `<details class="ledger-col-details"><summary class="text-button" title="选择台账显示列">列设置<span class="text-button-count">${SITE_COLUMN_DEFS.filter(([k])=>cols[k]).length}/${SITE_COLUMN_DEFS.length}</span></summary><div class="ledger-column-menu"><div class="ledger-column-title"><span>显示列</span><button type="button" class="text-button" data-action="reset-site-columns-visible">全显</button></div>${SITE_COLUMN_DEFS.map(([key,label])=>`<label><input type="checkbox" data-site-col-toggle="${key}" ${cols[key]?'checked':''}> ${esc(label)}</label>`).join('')}</div></details>`;
  }
  function siteDensity(){if(!state.siteDensity){try{state.siteDensity=localStorage.getItem(SITE_DENSITY_STORE)||'standard';}catch(_){state.siteDensity='standard';}}return state.siteDensity;}
  function toggleSiteDensity(){state.siteDensity=siteDensity()==='compact'?'standard':'compact';try{localStorage.setItem(SITE_DENSITY_STORE,state.siteDensity);}catch(_){}render();}
  function ledgerPageSize(){
    let value=Number(state.pageSize)||0;
    if(!value){try{value=Number(localStorage.getItem(PAGE_SIZE_STORE))||0;}catch(_){value=0;}}
    value=PAGE_SIZE_OPTIONS.includes(value)?value:PAGE_SIZE;
    state.pageSize=value;
    return value;
  }
  function setLedgerPageSize(value){
    state.pageSize=PAGE_SIZE_OPTIONS.includes(Number(value))?Number(value):PAGE_SIZE;
    state.page=1;
    try{localStorage.setItem(PAGE_SIZE_STORE,String(state.pageSize));}catch(_){}
    renderPreserveFilter();
  }


  // Server-driven ledger page. Full /api/bootstrap remains the source for
  // filter options and non-ledger views; this only replaces the table rows.
  const LEDGER_QUERY_SORTS = new Set(['default','updated','dispatch','code','type','actual','problem','manager','notes','company','project','taskcode']);
  const ledgerServer = {key:'',rows:[],total:0,nodeDateCounts:null,nodeStatusCounts:null,loading:false,error:'',timer:null,seq:0,pendingKey:'',stamp:0};
  function ledgerServerRequested(){
    try { if (new URLSearchParams(location.search).get('ledger') === 'client') return false; } catch (_) {}
    return true;
  }
  function ledgerServerActive(){
    return ledgerServerRequested() && state.siteLayout === 'table' && LEDGER_QUERY_SORTS.has(state.sort.key);
  }
  function ledgerServerFresh(){
    return ledgerServerActive() && ledgerServer.key === ledgerQueryKey();
  }
  function ledgerQueryPayload(){
    const projects = state.project === 'all' ? ['all'] : (Array.isArray(state.project) ? [...state.project] : [state.project]);
    const types = multiValues(state.engineeringType).map(value => String(value).replace(/^type:/, ''));
    const companies = multiValues(state.constructionCompany).map(value => String(value).replace(/^company:/, ''));
    const payload = {
      view: state.view === 'unassigned' ? 'unassigned' : 'all',
      project_ids: projects,
      keyword: state.keyword,
      types,
      companies,
      problem_status: state.problemStatus,
      actual_mode: state.actualMode,
      actual_date: state.actualDate,
      actual_from: state.actualFrom,
      actual_to: state.actualTo,
      initiation_mode: state.initiationMode,
      initiation_date: state.initiationDate,
      initiation_from: state.initiationFrom,
      initiation_to: state.initiationTo,
      node_date_from: state.nodeDateFrom,
      node_date_to: state.nodeDateTo,
      completion: state.completionFilter,
      status: state.status,
      sort: state.sort.key,
      dir: state.sort.dir,
      offset: Math.max(0, (Number(state.page) - 1) * ledgerPageSize()),
      limit: ledgerPageSize(),
    };
    if (state.ledgerNode !== 'all') payload.node_id = state.ledgerNode;
    return payload;
  }
  function ledgerQueryKey(){
    return JSON.stringify({...ledgerQueryPayload(), stamp:ledgerServer.stamp});
  }
  function invalidateLedgerServer(){
    ledgerServer.key=''; ledgerServer.rows=[]; ledgerServer.total=0; ledgerServer.nodeDateCounts=null; ledgerServer.nodeStatusCounts=null; ledgerServer.error=''; ledgerServer.pendingKey=''; ledgerServer.stamp += 1;
    if (ledgerServer.timer) { clearTimeout(ledgerServer.timer); ledgerServer.timer=null; }
  }
  function scheduleLedgerQuery(){
    if (!ledgerServerActive()) return;
    const key = ledgerQueryKey();
    if (ledgerServer.key === key) return;
    if (ledgerServer.loading && ledgerServer.pendingKey === key) return;
    ledgerServer.pendingKey = key;
    if (ledgerServer.timer) clearTimeout(ledgerServer.timer);
    ledgerServer.timer = setTimeout(() => { ledgerServer.timer = null; void loadLedgerQuery(key); }, 0);
  }
  async function loadLedgerQuery(key){
    if (!ledgerServerActive() || ledgerQueryKey() !== key) return;
    const seq = ++ledgerServer.seq;
    ledgerServer.loading = true;
    try {
      const payload = JSON.parse(key); delete payload.stamp;
      const params = new URLSearchParams();
      for (const [name, value] of Object.entries(payload)) {
        if (Array.isArray(value)) value.forEach(item => params.append(name, String(item)));
        else if (value !== '' && value != null) params.set(name, String(value));
      }
      const data = await api('/api/sites/query?' + params.toString(), {headers:{'X-Local-Token':state.token}});
      if (seq !== ledgerServer.seq || ledgerQueryKey() !== key) return;
      ledgerServer.key = key; ledgerServer.rows = Array.isArray(data.rows) ? data.rows.map((row) => ({...row, _queryRow:true})) : [];
      ledgerServer.total = Number(data.total) || 0; ledgerServer.error = '';
      ledgerServer.nodeDateCounts = data.node_date_counts || null;
      ledgerServer.nodeStatusCounts = data.node_status_counts || null;
    } catch (error) {
      if (seq !== ledgerServer.seq) return;
      ledgerServer.error = error.message || String(error);
      ledgerServer.key = key; ledgerServer.rows = []; ledgerServer.total = 0; ledgerServer.nodeDateCounts = null; ledgerServer.nodeStatusCounts = null;
    } finally {
      if (seq === ledgerServer.seq) { ledgerServer.loading = false; ledgerServer.pendingKey = ''; renderPreserveFilter(); }
    }
  }

  const sortableTh=(key,label)=>{
    const active=state.sort.key===key;
    const aria=active?(state.sort.dir==='asc'?'ascending':'descending'):'none';
    return `<th scope="col" data-sort-key="${key}" data-col="${key}" title="${key==='main'?'主线 6 · 物资 2 · 归档 2。蓝色已完成，蓝框当前，红色逾期，灰色未开始，虚框待核对，整条淡绿为全部完成。按工程主线排序':key==='resources'?'按资源归档排序':esc(label)}" aria-sort="${aria}"><button type="button" class="th-sort${active?' is-active':''}" data-action="sort-sites" data-sort="${key}" aria-label="按${esc(label)}排序">${esc(({main:'流程进度',resources:'当前环节',actual:'现场完工'})[key]||label)}</button><span class="site-col-resize" data-col="${key}" role="separator" tabindex="0" aria-label="调整“${esc(label)}”列宽" title="拖动调整列宽，双击恢复默认"></span></th>`;
  };
  function toggleBulkSites(action) {
    const active=state.bulk.mode&&(state.bulk.action||'delete')===action;
    state.bulk={mode:!active,ids:new Set(),action};
    render();
  }
  function selectBulkFilteredSites() {
    state.bulk.ids = new Set(ledgerSites().map(site => site.id));
    render();
  }
  function openBulkPreview() {
    const ids = [...state.bulk.ids];
    const sites = state.sites.filter(site => ids.includes(site.id));
    const action = state.bulk.action || 'delete';
    state.detail = {siteIds:ids, project:'all', mode:'pending', scope:'all', keyword:'', heading:action === 'delete' ? '批量删除预览' : '批量修改预览', description:action === 'delete' ? `已选 ${ids.length} 条站点；确认后会先自动本地备份，再执行删除。` : `已选 ${ids.length} 条站点；这里只预览范围，回到批量修改设置并勾选要修改的字段后才会应用。`};
    renderDetail();
    $('detail-dialog').showModal();
  }
  function openBulkEditSites() {
    const dialog=$('bulk-edit-sites-dialog');if(!dialog)return;
    $('bulk-edit-count').textContent=state.bulk.ids.size;
    $('bulk-edit-type-options').innerHTML=[...new Set(state.sites.map(engineeringType))].filter(Boolean).sort(archiveValueOrder).map(t=>`<option value="${esc(t)}"></option>`).join('');
    $('project_id').innerHTML='<option value="">未归属（清空项目归属）</option>'+state.projects.map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    $('node-key').innerHTML=state.nodes.map(n=>`<option value="${esc(n.id)}">${esc(n.label)}</option>`).join('');
    $('node-status').value='not_started';
    for(const toggle of dialog.querySelectorAll('[data-bulk-edit-toggle]')){
      toggle.checked=false;const input=$(toggle.dataset.bulkEditToggle);if(input){input.disabled=true;input.value=input.tagName==='SELECT'?(input.options[0]?.value||''):'';}
      if(toggle.dataset.bulkEditToggle==='nodes'){$('node-key').disabled=true;$('node-status').disabled=true;}
    }
    $('node-status').value='not_started';
    const result=$('bulk-edit-result');result.hidden=true;result.textContent='';
    dialog.showModal();
  }

  async function undoBulkEdit(){
    if(!state.lastBulkUndo){toast('没有可撤销的批量修改');return;}
    const previous=state.lastBulkUndo.previous;
    try{
      for(const item of previous){
        const patch={...item.fields};
        if(Object.keys(item.nodes).length)patch.nodes=item.nodes;
        if(Object.keys(patch).length)await api(`/api/sites/${encodeURIComponent(item.id)}`,{method:'PATCH',body:JSON.stringify(patch)});
      }
      state.lastBulkUndo=null;toast(`已撤销 ${previous.length} 个站点的批量修改`);await bootstrap();
    }catch(error){toast('撤销失败：'+error.message);}
  }

  async function submitBulkEditSites() {
    const dialog=$('bulk-edit-sites-dialog'),result=$('bulk-edit-result');
    const updates={};
    for(const toggle of dialog.querySelectorAll('[data-bulk-edit-toggle]')){
      if(!toggle.checked)continue;
      const field=toggle.dataset.bulkEditToggle;
      if(field==='nodes'){updates.nodes={[$('node-key').value]:$('node-status').value};continue;}
      const input=$(field);if(!input)continue;
      updates[field]=field==='project_id'?(input.value||null):String(input.value||'').trim();
    }
    if(!Object.keys(updates).length){result.hidden=false;result.textContent='请先勾选要修改的字段。';return;}
    try{
      const ids=[...state.bulk.ids];
      const previous=ids.map(id=>siteById(id)).filter(Boolean).map(site=>({id:site.id,fields:Object.fromEntries(Object.keys(updates).filter(key=>key!=='nodes').map(key=>[key,key==='project_id'?(site[key]??null):(site[key]??'')])),nodes:updates.nodes?Object.fromEntries(Object.keys(updates.nodes).map(nodeId=>[nodeId,{...(site.nodes?.[nodeId]||{status:'unknown'})}])):{}}));
      const data=await api('/api/sites/bulk-update',{method:'POST',body:JSON.stringify({ids,updates})});
      state.lastBulkUndo={previous,at:Date.now()};
      toast(`已批量修改 ${data.updated?.length||0} 个站点`);
      dialog.close();state.bulk={mode:false,ids:new Set()};await bootstrap();
    }catch(error){result.hidden=false;result.textContent=error.message;}
  }
  function ledgerName(name) {
    const match=/^(滨州)?(.+?)((?:基站)?(?:光缆)?(?:接入)?工程)$/.exec(name);
    if(!match || match[2].length<4)return esc(name);
    return `<span class="name-context">${esc(match[1])}</span>${esc(match[2])}<span class="name-context">${esc(match[3])}</span>`;
  }
  function siteRows(sites,detailNode='',ledgerNode='',bulk=false) {
    return sites.map((s,index)=>{const node=detailNode?s.nodes[detailNode]:null;const focus=ledgerNode||detailNode;const bulkCell=bulk?`<td class="bulk-cell"><input type="checkbox" data-bulk-site="${esc(s.id)}" ${state.bulk.ids.has(s.id)?'checked':''} aria-label="选择${esc(s.name||'站点')}"></td>`:'';const dispatchCell=detailNode?'':`<td class="dispatch-cell number inline-cell" data-col="dispatch" data-inline-field="dispatch_date" data-site="${esc(s.id)}" title="双击补录派单日期">${esc(s.dispatch_date||'—')}</td><td class="dispatch-cell number inline-cell" data-col="initiation" data-inline-field="initiation_date" data-site="${esc(s.id)}" title="双击补录立项日期">${esc(s.initiation_date||'—')}</td>`;
    const projectCell=`<td class="project-cell inline-cell" data-col="project" data-inline-field="project_id" data-site="${esc(s.id)}" title="${esc(projectName(s.project_id))} · 双击调整项目归属">${s.project_id && !detailNode && s.project_id===sites[index-1]?.project_id?`<span class="same-project" aria-label="${esc(projectName(s.project_id))}">〃</span>`:s.project_id?projectText(projectName(s.project_id)):'<span class="badge unknown">未归属</span>'}</td>`;
    const taskCodeCell=detailNode?'':`<td class="task-code number" data-col="taskcode" title="${esc(s.code||'')}">${s.project_id?(esc(s.code||'—')):''}</td>`;
    const complete=!detailNode && state.nodes.length>0 && state.nodes.every(n=>s.nodes?.[n.id]?.status==='done');
    return `<tr data-site-row="${esc(s.id)}" class="${bulk?'is-bulk':''}${Number(s.focus)?' is-focused':''}${complete?' is-complete':''}">${bulkCell}${detailNode?projectCell:''}<td class="name-cell"><span class="focus-site-name">${focusButton('site',s.id,Number(s.focus)===1,s.name||'站点')}<button type="button" class="record-name" data-action="open-site" data-site="${esc(s.id)}" data-focus-node="${esc(focus)}" title="${esc(s.name||'未命名站点')}" aria-label="${esc(s.name||'未命名站点')}">${detailNode?esc(s.name||'未命名站点'):ledgerName(s.name||'未命名站点')}</button><small class="hover-code">${esc(s.code)}</small></span>${(detailNode||ledgerNode)&&s.issues?.length?'<span class="record-code">⚑ 待核对来源</span>':''}</td>${detailNode?'':projectCell+dispatchCell+ledgerTypeCell(s)+taskCodeCell+ledgerCompanyCell(s)+ledgerManagerCell(s)}${node?`<td><span class="badge ${node.status==='unknown'?'unknown':node.status==='done'?'done':'pending'}">${STATUSES[node.status]}</span></td><td class="number">${esc(node.date||'—')}</td>`:`${ledgerWorkflowCells(s,ledgerNode)}<td class="number inline-cell" data-col="actual" data-inline-field="actual_completed_at" data-site="${esc(s.id)}" title="${esc(s.actual_completed_at||'')} 双击补录现场实际完工日期">${esc(s.actual_completed_at||'')}</td><td class="inline-cell" data-col="problem" data-inline-field="problem_status" data-site="${esc(s.id)}" title="双击调整问题标记">${siteProblemBadge(s)}</td>${siteNotesCell(s)}`}<td class="row-actions"><button type="button" class="icon-button" data-action="preview-site" data-site="${esc(s.id)}" aria-label="快速预览${esc(s.name)}" title="快速预览">${icon('eye')}</button><button type="button" class="icon-button" data-action="open-site" data-site="${esc(s.id)}" data-focus-node="${esc(focus)}" aria-label="打开${esc(s.name)}详情页" title="完整详情">${icon('chevron')}</button></td></tr>`;}).join('');
  }
  const INLINE_CONFIG = {
    dispatch_date: {kind: 'date'}, initiation_date: {kind: 'date'}, actual_completed_at: {kind: 'date'},
    type: {kind: 'text', maxlength: 100}, construction_company: {kind: 'text', maxlength: 200},
    project_id: {kind: 'project'}, problem_status: {kind: 'problem'},
  };
  function inlineCellText(field, site) {
    if (field === 'dispatch_date') return site.dispatch_date || '—';
    if (field === 'initiation_date') return site.initiation_date || '—';
    if (field === 'actual_completed_at') return site.actual_completed_at || '—';
    if (field === 'type') return engineeringType(site) || '未填写';
    if (field === 'construction_company') return constructionCompanies(site).join('、') || '未填写';
    if (field === 'project_id') return site.project_id ? projectName(site.project_id) : '未归属';
    if (field === 'problem_status') return PROBLEM_STATUSES[siteProblemStatus(site)];
    return '';
  }
  function startInlineEdit(cell) {
    if (!cell.closest('.site-ledger-table') || cell.dataset.saving === '1' || cell.querySelector('input,select')) return;
    const site = siteById(cell.dataset.site); const field = cell.dataset.inlineField; const config = INLINE_CONFIG[field];
    if (!site || !config) return;
    cell.dataset.originalHtml = cell.innerHTML;
    cell.classList.add('is-editing');
    let editor;
    if (config.kind === 'date') {
      editor = document.createElement('input');
      editor.type = 'text';
      editor.className = 'date-text inline-date-text';
      editor.placeholder = 'YYYY-MM-DD';
      editor.maxLength = 10;
      editor.inputMode = 'numeric';
      editor.value = (site[field] || '').slice(0, 10);
      editor.addEventListener('input', () => {
        const digits = editor.value.replace(/\D/g, '').slice(0, 8);
        let next = digits.slice(0, 4);
        if (digits.length > 4) next += '-' + digits.slice(4, 6);
        if (digits.length > 6) next += '-' + digits.slice(6, 8);
        if (editor.value !== next) editor.value = next;
      });
    } else if (config.kind === 'text') {
      editor = document.createElement('input'); editor.type = 'text'; editor.maxLength = config.maxlength || 200;
      editor.value = field === 'type' ? engineeringType(site) : String(site.construction_company || '');
    } else if (config.kind === 'project') {
      editor = document.createElement('select');
      editor.innerHTML = '<option value="">未归属</option>' + state.projects.map(project => `<option value="${esc(project.id)}">${esc(project.name)}</option>`).join('');
      editor.value = site.project_id || '';
    } else {
      editor = document.createElement('select');
      editor.innerHTML = Object.entries(PROBLEM_STATUSES).map(([key, label]) => `<option value="${key}">${esc(label)}</option>`).join('');
      editor.value = siteProblemStatus(site);
    }
    cell.innerHTML = ''; cell.appendChild(editor);
    const finish = async (save) => {
      if (cell.dataset.saving === '1') return;
      const value = editor.value;
      const current = field === 'project_id' ? (site.project_id || '') : field === 'problem_status' ? siteProblemStatus(site) : (field === 'type' ? engineeringType(site) : field === 'construction_company' ? String(site.construction_company || '') : String(site[field] || ''));
      if (!save || String(value) === String(current)) { cell.innerHTML = cell.dataset.originalHtml; cell.classList.remove('is-editing'); return; }
      cell.dataset.saving = '1';
      try {
        const payload = {[field]: field === 'project_id' ? (value || null) : value};
        const data = await api(`/api/sites/${encodeURIComponent(site.id)}`, {method: 'PATCH', body: JSON.stringify(payload)});
        Object.assign(site, data.site || payload);
        const wrap = document.querySelector('.site-ledger-wrap'); const scrollTop = wrap ? wrap.scrollTop : 0; const pageY = window.scrollY;
        renderPreserveFilter();
        requestAnimationFrame(() => { const next = document.querySelector('.site-ledger-wrap'); if (next) next.scrollTop = scrollTop; window.scrollTo(0, pageY); });
      } catch (error) {
        toast(error.message, true);
        cell.innerHTML = cell.dataset.originalHtml; cell.classList.remove('is-editing');
      } finally {
        delete cell.dataset.saving;
      }
    };
    editor.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); void finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); void finish(false); }
      event.stopPropagation();
    });
    editor.addEventListener('change', () => { if (editor.tagName === 'SELECT') void finish(true); });
    editor.addEventListener('blur', () => { void finish(true); });
    editor.focus();
    if (editor.select) editor.select();
  }
  function siteLayoutTabs() {
    const tabs = [['table','表格'],['board','看板'],['list','列表'],['chart','图表']];
    return `<div class="site-layout-tabs segments" role="tablist" aria-label="站点视图类型">${tabs.map(([key,label])=>`<button type="button" class="site-layout-tab ${state.siteLayout===key?'is-active':''}" data-action="set-site-layout" data-layout="${key}" role="tab" aria-selected="${state.siteLayout===key}">${label}</button>`).join('')}</div>${ledgerViewSelect()}`;
  }
  function siteLayoutSites() { return sortedLedgerSites(ledgerLites()); }
  function ledgerLites() { return ledgerSites(); }
  function boardGroupData(sites) {
    if (state.boardGroup === 'status') {
      const order = ['not_started','in_progress','unknown','done'];
      return order.map(status => ({key:status,label:STATUSES[status],sites:sites.filter(site => stageSortStatus(site,'main')===status)})).filter(group => group.sites.length);
    }
    const groups = state.projects.map(project => ({key:project.id,label:project.name,sites:sites.filter(site => site.project_id===project.id)})).filter(group => group.sites.length);
    const unassigned = sites.filter(site => !site.project_id);
    if (unassigned.length) groups.push({key:'unassigned',label:'未归属',sites:unassigned});
    return groups;
  }
  function siteBoardCard(site) {
    const type = engineeringType(site) || '未填写类型';
    const company = constructionCompanies(site).join('、') || '未填写单位';
    return `<button type="button" class="site-board-card" data-action="open-site" data-site="${esc(site.id)}"><strong>${esc(site.name || '未命名站点')}</strong><span class="site-board-meta">${esc(type)} · ${esc(company)}</span><span class="site-board-badges">${workflowStageBadge(site,'main')}${site.problem_status==='problem'?'<span class="badge danger">问题</span>':''}${site.dispatch_date?`<span class="badge neutral">派单 ${esc(site.dispatch_date)}</span>`:''}</span></button>`;
  }
  function renderSiteBoard(sites) {
    const groups = boardGroupData(sites);
    return `<div class="site-board-toolbar"><span>分组</span><div class="segment"><button type="button" class="${state.boardGroup==='project'?'is-active':''}" data-action="set-board-group" data-group="project">项目</button><button type="button" class="${state.boardGroup==='status'?'is-active':''}" data-action="set-board-group" data-group="status">整条流程状态</button></div><span class="muted">共 ${sites.length} 个站点 · ${groups.length} 组</span></div><div class="site-board">${groups.map(group=>`<section class="site-board-group"><header><span>${esc(group.label)}</span><strong class="number">${group.sites.length}</strong></header><div class="site-board-cards">${group.sites.map(siteBoardCard).join('')}</div></section>`).join('')}</div>`;
  }
  function renderSiteList(sites) {
    return `<div class="table-wrap site-list-wrap"><table class="ledger-table site-list-table"><thead><tr><th>站点工程名称</th><th>项目归属</th><th>工程类型</th><th>施工单位</th><th>工程主线</th><th>现场实际完工</th><th>问题站点</th></tr></thead><tbody>${sites.map(site=>`<tr><td><button type="button" class="record-name" data-action="open-site" data-site="${esc(site.id)}">${esc(site.name||'未命名站点')}</button></td><td class="project-cell">${esc(projectName(site.project_id))}</td><td>${esc(engineeringType(site)||'未填写')}</td><td>${esc(constructionCompanies(site).join('、')||'未填写')}</td><td>${workflowStageBadge(site,'main')}</td><td class="number">${esc(site.actual_completed_at||'—')}</td><td>${siteProblemBadge(site)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  function siteChartGroups(sites) {
    const map = new Map();
    const keyFor = site => {
      if (state.chartGroup === 'type') return engineeringType(site) || '未填写类型';
      if (state.chartGroup === 'company') return constructionCompanies(site).join('、') || '未填写单位';
      if (state.chartGroup === 'status') return STATUSES[stageSortStatus(site,'main')];
      return site.project_id ? projectName(site.project_id) : '未归属';
    };
    for (const site of sites) {
      const key = keyFor(site);
      map.set(key, (map.get(key) || 0) + 1);
    }
    return [...map.entries()].map(([label,count]) => ({label,count})).sort((a,b)=>b.count-a.count||a.label.localeCompare(b.label,'zh-CN'));
  }
  function renderSiteChart(sites) {
    const groups = siteChartGroups(sites);
    const total = sites.length;
    const colors = ['#3f87a6','#b8863f','#b45f4d','#7fb3c4','#5f9f7a','#9a7fb3','#c9973e','#6d8fa8'];
    let body = '';
    if (state.chartType === 'number') {
      body = `<div class="site-chart-number"><strong>${formatNumber(total)}</strong><span>站点</span><small>当前筛选范围 · 按${state.chartGroup==='project'?'项目':state.chartGroup==='type'?'工程类型':state.chartGroup==='company'?'施工单位':'流程状态'}分组</small></div>`;
    } else if (state.chartType === 'donut') {
      const circumference = 2 * Math.PI * 64;
      let offset = 0;
      const segments = groups.map((group, index) => {
        const length = total ? group.count / total * circumference : 0;
        const segment = `<circle class="site-chart-seg" cx="90" cy="90" r="64" fill="none" stroke="${colors[index%colors.length]}" stroke-width="26" stroke-dasharray="${Math.max(0.8,length)} ${circumference-Math.max(0.8,length)}" stroke-dashoffset="${-offset}" transform="rotate(-90 90 90)" data-action="site-chart-drill" data-group="${esc(group.label)}" tabindex="0" role="button" aria-label="${esc(group.label)} ${group.count} 个站点"><title>${esc(group.label)} · ${group.count} 个站点 (${total?Math.round(group.count/total*100):0}%)</title></circle>`;
        offset += length;
        return segment;
      }).join('');
      body = `<div class="site-chart-donut-wrap"><div class="site-chart-donut"><svg viewBox="0 0 180 180" role="img" aria-label="站点占比环形图">${segments}</svg><div class="site-chart-donut-center"><strong>${formatNumber(total)}</strong><span>站点</span></div></div><ul class="site-chart-legend">${groups.map((group,index)=>`<li><button type="button" data-action="site-chart-drill" data-group="${esc(group.label)}" title="${esc(group.label)} · ${group.count} 个站点"><i style="background:${colors[index%colors.length]}"></i><span>${esc(group.label)}</span><strong class="number">${group.count}</strong></button></li>`).join('')}</ul></div>`;
    } else if (state.chartType === 'column') {
      const max = Math.max(1,...groups.map(group=>group.count));
      body = `<div class="site-chart-columns">${groups.map((group,index)=>`<button type="button" class="site-chart-column" data-action="site-chart-drill" data-group="${esc(group.label)}" title="${esc(group.label)} · ${group.count} 个站点"><span class="site-chart-column-value">${group.count}</span><span class="site-chart-column-track"><i style="height:${Math.max(8,Math.round(group.count/max*100))}%;background:${colors[index%colors.length]}"></i></span><span class="site-chart-column-name">${esc(group.label)}</span></button>`).join('')}</div>`;
    } else {
      const max = Math.max(1,...groups.map(group=>group.count));
      body = `<div class="site-chart-bars">${groups.map((group,index)=>`<button type="button" class="site-chart-row" data-action="site-chart-drill" data-group="${esc(group.label)}"><span class="site-chart-label">${esc(group.label)}</span><span class="site-chart-track"><i style="width:${Math.max(3,group.count/max*100)}%;background:${colors[index%colors.length]}"></i></span><strong class="number">${group.count}</strong></button>`).join('')}</div>`;
    }
    return `<div class="site-chart-layout"><div class="site-chart-canvas">${body}</div><aside class="site-chart-settings"><h4>图表设置</h4><label>分组依据<select id="site-chart-group" class="field-select"><option value="project" ${state.chartGroup==='project'?'selected':''}>项目</option><option value="type" ${state.chartGroup==='type'?'selected':''}>工程类型</option><option value="company" ${state.chartGroup==='company'?'selected':''}>施工单位</option><option value="status" ${state.chartGroup==='status'?'selected':''}>整条流程状态</option></select></label><label>图表类型<select id="site-chart-type" class="field-select"><option value="bar" ${state.chartType==='bar'?'selected':''}>条形图</option><option value="column" ${state.chartType==='column'?'selected':''}>柱状图</option><option value="donut" ${state.chartType==='donut'?'selected':''}>环形图</option><option value="number" ${state.chartType==='number'?'selected':''}>数字卡</option></select></label><p>图表只统计当前筛选后的站点；点击色块、柱子或图例可回到台账查看对应分组。</p></aside></div>`;
  }
  function renderSiteLayoutView() {
    const sites = siteLayoutSites();
    const content = state.siteLayout === 'board' ? renderSiteBoard(sites) : state.siteLayout === 'list' ? renderSiteList(sites) : renderSiteChart(sites);
    const title = state.siteLayout === 'board' ? '项目看板' : state.siteLayout === 'list' ? '站点列表' : '站点图表';
    return `<section class="panel site-layout-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>${title}</h3>${countLabel(sites.length)}</div><span class="panel-subtitle">与表格共用同一批筛选结果；点击站点打开档案</span></div>${content}</section>`;
  }
  const SITE_LAYOUT_STORE = 'telecom.site.layout';
  function saveSiteLayout() {
    try { localStorage.setItem(SITE_LAYOUT_STORE, JSON.stringify({layout:state.siteLayout,boardGroup:state.boardGroup,chartGroup:state.chartGroup,chartType:state.chartType})); } catch (_) {}
  }
  function renderLedger() {
    const unassigned=state.view==='unassigned';const node=nodeById(state.ledgerNode);
    const server=ledgerServerActive();const serverKey=server?ledgerQueryKey():'';
    if(server)scheduleLedgerQuery();
    const serverReady=server&&ledgerServer.key===serverKey;
    const pendingIds=state.pendingDeleteIds||new Set();
    const clientSites=server?[]:sortedLedgerSites(ledgerSites()).filter((s)=>!pendingIds.has(s.id));
    const siteCount=server?Math.max(0,(serverReady?ledgerServer.total:(ledgerServer.total||0))-pendingIds.size):clientSites.length;
    const pageSize=ledgerPageSize();const pages=Math.max(1,Math.ceil(siteCount/pageSize));
    if((!server||serverReady)&&state.page>pages){state.page=pages;if(server)scheduleLedgerQuery();}
    const sites=server?(serverReady?ledgerServer.rows.filter((s)=>!pendingIds.has(s.id)):[]):clientSites;
    const rows=server?sites:sites.slice((state.page-1)*pageSize,state.page*pageSize);
    const extra=exportFilteredButton(ledgerLites().length)+exportButton()+importSitesButton()+siteColumnPicker()+`<button type="button" class="text-button" data-action="toggle-site-density">${siteDensity()==='compact'?'标准密度':'紧凑密度'}</button><button type="button" class="text-button" data-action="reset-site-columns" title="恢复默认列宽">重置列宽</button><button class="text-button" data-action="daily-weekly">复制周报</button>${sourceNotice()}`;
    const bulk=state.siteLayout==='table'?`<button type="button" class="text-button ledger-bulk-toggle" data-action="toggle-bulk-sites-edit">${state.bulk.mode&&state.bulk.action==='edit'?'退出批量修改':'批量修改'}</button><button type="button" class="text-button" data-action="undo-bulk-edit" ${state.lastBulkUndo?'':'hidden'}>撤销上次批量修改</button><button type="button" class="text-button ledger-bulk-toggle" data-action="toggle-bulk-sites">${state.bulk.mode&&(state.bulk.action||'delete')==='delete'?'退出批量删除':'批量删除'}</button>`:'';
    const header=pageHeader('02',unassigned?'未归属':'站点台账',siteCount+' 条',ledgerFilters()+bulk+newSiteButton()+moreMenu(extra),siteCount);
    const activeFilters=[
      ['type-filter',typeSelection().length?'工程类型 '+typeSelection().length:''],
      ['company-filter',companySelection().length?'施工单位 '+companySelection().length:''],
      ['problem-filter',state.problemStatus!=='all'?PROBLEM_STATUSES[state.problemStatus]:''],
      ['status-filter',state.status!=='all'?'流程状态':''],
      ['actual-mode',state.actualMode!=='all'?'现场完工':''],
      ['initiation-mode',state.initiationMode!=='all'?'立项日期':'']
    ].filter(([,label])=>label).map(([id,label])=>`<button class="chip" data-choice="${id}" data-value="all">${esc(label)} ×</button>`).join('');
    const tabs=`<div class="ledger-tabs">${state.siteLayout==='table'?completionStrip():''}${siteLayoutTabs()}</div>${activeFilters}${nodeDateRangeActive()?'<button class="chip" data-action="clear-node-date">办理日期 ×</button>':''}`;
    if(state.siteLayout!=='table')return header+tabs+renderSiteLayoutView();
    return header+`<section class="panel">${tabs}${state.summaryMode?`<span class="ledger-summary-note" title="摘要模式已先显示当前页，类型和施工单位筛选需加载完整台账"><button type="button" class="text-button" data-action="load-full-ledger">加载完整台账</button></span>`:''}${ledgerNodeSummary()}${state.bulk.mode?`<div class="ledger-bulkbar" role="region" aria-label="${(state.bulk.action||'delete')==='delete'?'批量删除站点':'批量修改站点'}"><span>已选 <strong class="number" id="bulk-count">${state.bulk.ids.size}</strong> 条</span><button type="button" class="text-button" data-action="select-page-sites">全选本页</button><button type="button" class="text-button" data-action="select-bulk-filtered">全选筛选结果（${siteCount}）</button><button type="button" class="text-button" data-action="bulk-preview" ${state.bulk.ids.size?'':'disabled'}>预览所选</button>${(state.bulk.action||'delete')==='delete'?`<button type="button" class="button danger" data-action="delete-bulk-sites" ${state.bulk.ids.size?'':'disabled'}>删除所选</button>`:`<button type="button" class="button primary" data-action="open-bulk-edit-sites" ${state.bulk.ids.size?'':'disabled'}>应用修改</button>`}<button type="button" class="text-button" data-action="exit-bulk-sites">取消</button><span class="bulk-hint">${(state.bulk.action||'delete')==='delete'?'删除前自动本地备份，可恢复':'只修改勾选的字段，其余保持原值'}</span></div>`:''}${server&&!serverReady?empty('正在读取台账','已切换到分页查询接口，正在读取当前页。'):rows.length?`<div class="table-wrap site-ledger-wrap"><table class="ledger-table site-ledger-table${state.bulk.mode?' is-bulk':''}${siteDensity()==='compact'?' density-compact':''}" data-hidden-cols="${hiddenSiteColumns()}"><thead><tr>${state.bulk.mode?'<th class="bulk-cell"><input type="checkbox" id="bulk-all" aria-label="全选本页站点"></th>':''}${sortableTh('name','站点工程名称')}${sortableTh('project','项目归属')}${sortableTh('dispatch','派单日期')}${sortableTh('initiation','立项日期')}${sortableTh('type','工程类型')}${sortableTh('taskcode','任务编码')}${sortableTh('company','施工单位')}${sortableTh('manager','施工队长')}${node?`${sortableTh('node',node.label)}${sortableTh('nodedate','办理日期')}`:`${sortableTh('main','工程主线')}${sortableTh('resources','资源归档')}`}${sortableTh('actual','现场实际完工')}${sortableTh('problem','问题站点')}${sortableTh('notes','备注')}<th aria-label="操作"></th></tr></thead><tbody>${siteRows(rows,'',node?.id||'',state.bulk.mode)}</tbody></table></div>`:empty(unassigned?'暂无匹配的未归属站点':'没有匹配的档案','')}<div class="panel-footer"><span class="ledger-page-meta">每页 <select id="ledger-page-size" class="ledger-page-size" aria-label="每页显示数量">${PAGE_SIZE_OPTIONS.map((size)=>`<option value="${size}" ${size===pageSize?'selected':''}>${size}</option>`).join('')}</select> 条</span><div class="pagination"><button type="button" class="button secondary" data-page="${state.page-1}" ${state.page<=1?'disabled':''}>上一页</button><span class="number">${state.page} / ${pages}</span><button type="button" class="button secondary" data-page="${state.page+1}" ${state.page>=pages?'disabled':''}>下一页</button></div></div></section>`;
  }
  function reminders(mode=state.due,sites=state.sites) {
    const date=today(),soon=addDays(date,7);const result=[];
    for(const site of sites)for(const n of state.nodes){
      const item=site.nodes[n.id];
      if(!item||item.status==='done')continue;
      const due=item.due_date||computedNodeDue(site,n.id);
      if(!due)continue;
      const meta=site.overdue_meta?.[n.id]||{};
      const ignored=!!meta.ignored;
      if(mode==='ignored'?!ignored:ignored)continue;
      const match=mode==='ignored'||mode==='all'||(mode==='overdue'&&due<date)||(mode==='today'&&due===date)||(mode==='soon'&&due>date&&due<=soon);
      if(match)result.push({site,node:n,item:{...item,due_date:due,overdue_reason:meta.reason||'',overdue_ignored:ignored},computed:!item.due_date});
    }
    return result.sort((a,b)=>a.item.due_date.localeCompare(b.item.due_date)||a.site.name.localeCompare(b.site.name,'zh-CN'));
  }
  const MATERIAL_STATUS_LABELS = {draft:'草稿',requested:'已申领未领取',received:'已领用',voided:'作废',needs_review:'待核对'};
  const pad2 = value => String(value).padStart(2, '0');
  const dateText = date => `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const isoDay = value => { const match = /^\d{4}-\d{2}-\d{2}/.exec(String(value || '')); return match ? match[0] : ''; };
  const shiftDays = (day, count) => { const date = new Date(day + 'T00:00:00'); date.setDate(date.getDate() + count); return dateText(date); };
  const shiftMonths = (day, count) => { const date = new Date(day + 'T00:00:00'); date.setMonth(date.getMonth() + count); return dateText(date); };
  const daysBetween = (from, to = today()) => Math.round((Date.parse(to + 'T00:00:00') - Date.parse(from + 'T00:00:00')) / 86400000);
  const ruleDueBadge = due => {
    const remaining = daysBetween(today(), due);
    if (remaining < 0) return `<span class="badge danger">已逾期 ${-remaining} 天</span>`;
    if (remaining === 0) return '<span class="badge unknown">今日到期</span>';
    return `<span class="badge ${remaining <= 7 ? 'pending' : 'neutral'}">${remaining} 天后到期</span>`;
  };
  const dueWithHours = (day, hours) => {
    const date = new Date(day + 'T00:00:00');
    date.setHours(date.getHours() + Number(hours || 0));
    return dateText(date);
  };
  const RULE_NODE_LABELS = {installation: '安装单', 'material-receive': '物料领取'};
  const ruleNodeLabel = (id) => RULE_NODE_LABELS[id] || state.nodes.find(n => n.id === id)?.label || id;
  const ruleDue = (day, amount, unit) => unit === 'hours' ? dueWithHours(day, amount) : shiftDays(day, Number(amount));
  let materialDocsRefresh = null;
  async function refreshMaterialDocs() {
    if (materialDocsRefresh) return materialDocsRefresh;
    materialDocsRefresh = (async () => {
      try {
        const data = await api('/api/materials/bootstrap');
        state.materialDocs = data.documents || [];
        const site = state.selected ? siteById(state.selected) : null;
        const usageHost = $('site-material-usage');
        if (site && $('site-drawer').open && usageHost && !usageHost.contains(document.activeElement)) renderSiteMaterialUsages(site);
      } catch (_) {
        // Keep the last known ledger; the next open/save retries.
      } finally {
        materialDocsRefresh = null;
      }
    })();
    return materialDocsRefresh;
  }
  async function loadReminderMaterials() {
    if (state.materialDocsLoading) return;
    state.materialDocsLoading = true; state.materialDocsError = '';
    try {
      const data = await api('/api/materials/bootstrap');
      state.materialDocs = data.documents || [];
    } catch (error) {
      state.materialDocs = []; state.materialDocsError = error.message;
    } finally {
      state.materialDocsLoading = false;
    }
    render();
  }
  async function loadReminderRuleList() {
    if (state.reminderRulesLoading) return;
    state.reminderRulesLoading = true; state.reminderRulesError = '';
    try {
      const data = await api('/api/reminder-rules');
      state.reminderRules = data.rules || [];
    } catch (error) {
      state.reminderRules = []; state.reminderRulesError = error.message;
    } finally {
      state.reminderRulesLoading = false;
    }
    if (state.view === 'reminders' || state.view === 'daily' || state.view === 'today') render();
  }
  function reminderRuleRows(scopeSites) {
    const rows = [];
    for (const rule of (state.reminderRules || []).filter(rule => rule.enabled)) {
      if (rule.kind === 'material') {
        if (rule.target_node === 'installation') {
          continue;
        } else {
          for (const doc of (state.materialDocs || []).filter(doc => doc.status === 'requested' && !doc.received_date)) {
            const submitted = isoDay(doc.date) || isoDay(doc.created_at);
            if (!submitted) continue;
            rows.push({rule, kind: 'material', doc, due: ruleDue(submitted, rule.amount, rule.unit), triggerDate: submitted});
          }
        }
      } else {
        for (const site of scopeSites) {
          const trigger = site.nodes?.[rule.trigger_node];
          const completed = isoDay(trigger?.date);
          if (trigger?.status !== 'done' || !completed) continue;
          const target = site.nodes?.[rule.target_node];
          if (target?.status === 'done') continue;
          rows.push({rule, kind: 'node', site, due: ruleDue(completed, rule.amount, rule.unit), triggerDate: completed, targetStatus: target?.status || 'unknown'});
        }
      }
    }
    return rows.sort((a, b) => a.due.localeCompare(b.due));
  }
  const ruleDueState = row => daysBetween(today(), row.due);
  function reminderRuleBasis(row) {
    const unit = row.rule.unit === 'hours' ? '小时' : '天';
    if (row.kind === 'material') return `单据日期 ${row.triggerDate} + ${row.rule.amount} ${unit}`;
    return `${ruleNodeLabel(row.rule.trigger_node)} ${row.triggerDate} + ${row.rule.amount} ${unit}`;
  }
  function reminderTaskRows(scopeSites, ignored = false) {
    const tasks = [];
    const byKey = new Map();
    for (const row of reminders(ignored ? 'ignored' : 'all', scopeSites)) {
      const task = {kind:'node', site:row.site, node:row.node, item:row.item, computed:row.computed, due:row.item.due_date, nodeDue:row.item.due_date, ruleIds:[], ruleNames:[], merged:false, fromRule:false, ignored};
      tasks.push(task);
      if (!ignored) byKey.set(`${row.site.id}|${row.node.id}`, task);
    }
    if (ignored || state.reminderRules === null) return tasks.sort((a,b) => a.due.localeCompare(b.due) || String(a.site?.name||'').localeCompare(String(b.site?.name||''),'zh-CN'));
    for (const row of reminderRuleRows(scopeSites)) {
      if (row.kind === 'material-install') continue;
      if (row.kind === 'node') {
        if (row.site.overdue_meta?.[row.rule.target_node]?.ignored) continue;
        const key = `${row.site.id}|${row.rule.target_node}`;
        const existing = byKey.get(key);
        if (existing) {
          existing.ruleIds.push(row.rule.id);
          existing.ruleNames.push(row.rule.name);
          existing.merged = true;
          if (!existing.mergedDue || row.due < existing.mergedDue) {
            existing.mergedDue = row.due;
            existing.due = row.due;
            existing.ruleBasis = reminderRuleBasis(row);
          }
          continue;
        }
        const node = state.nodes.find(node => node.id === row.rule.target_node) || {id:row.rule.target_node, label:ruleNodeLabel(row.rule.target_node)};
        const target = row.site.nodes?.[row.rule.target_node];
        tasks.push({kind:'node', site:row.site, node, item:{status:target?.status || 'unknown', due_date:row.due}, computed:true, due:row.due, nodeDue:row.due, ruleIds:[row.rule.id], ruleNames:[row.rule.name], merged:true, fromRule:true, ruleBasis:reminderRuleBasis(row), targetStatus:row.targetStatus, ignored:false});
      } else {
        tasks.push({kind:'material', doc:row.doc, due:row.due, triggerDate:row.triggerDate, ruleIds:[row.rule.id], ruleNames:[row.rule.name], ruleBasis:reminderRuleBasis(row), ignored:false});
      }
    }
    return tasks.sort((a,b) => a.due.localeCompare(b.due) || String(a.site?.name || a.doc?.number || '').localeCompare(String(b.site?.name || b.doc?.number || ''),'zh-CN'));
  }
  function reminderTaskCategory(task) { return task.kind === 'material' ? 'material-receive' : task.node.id; }
  function reminderTaskCategoryLabel(task) { return task.kind === 'material' ? '物料领取' : task.node.label; }
  function reminderTaskMatchesDue(due, mode) {
    if (mode === 'all' || mode === 'ignored') return true;
    const remaining = daysBetween(today(), due);
    if (mode === 'overdue') return remaining < 0;
    if (mode === 'today') return remaining === 0;
    if (mode === 'soon') return remaining > 0 && remaining <= 7;
    return true;
  }
  function reminderTaskRow(task, shared) {
    const remaining = daysBetween(today(), task.due);
    const timing = remaining < 0 ? `逾期 ${Math.abs(remaining)} 天` : remaining === 0 ? '今天到期' : `${remaining} 天后到期`;
    const timingClass = remaining < 0 ? 'danger' : remaining === 0 ? 'warn' : 'neutral';
    const due = `<td><span class="badge ${timingClass} number" title="${esc(task.due)}">${esc(displayDay(task.due))} · ${timing}</span></td>`;
    const projectCell = id => shared ? '' : `<td class="project-cell">${projectText(projectName(id))}</td>`;
    const evidence = text => `<details class="reminder-evidence"><summary class="help-tip" title="${esc(text)}" aria-label="${esc(text)}">?</summary><span class="reminder-basis">${esc(text)}</span></details>`;
    if (task.kind === 'material') {
      const doc = task.doc;
      const lines = doc.lines || [];
      const summary = lines.slice(0, 2).map(line => `${line.material_name || '未填物料'}${line.spec ? ' ' + line.spec : ''}`).join('；') + (lines.length > 2 ? ` 等 ${lines.length} 项` : '');
      const status = MATERIAL_STATUS_LABELS[doc.status] || doc.status;
      return `<tr data-doc-row="${esc(doc.id)}">${due}<td class="reminder-site-cell"><button type="button" class="record-name" data-action="open-rule-doc" data-doc="${esc(doc.id)}" title="${esc(summary)}">${esc(doc.number || '未填写申领单号')}</button></td>${projectCell(doc.project_id)}<td><span class="reminder-type">物料领取</span></td><td><span class="badge pending">${esc(status)}</span></td><td class="reminder-actions">${evidence(`规则：${task.ruleBasis}；${status}`)}<button type="button" class="icon-button" data-action="open-rule-doc" data-doc="${esc(doc.id)}" aria-label="打开申领单">${icon('chevron')}</button></td></tr>`;
    }
    const site = task.site, node = task.node, item = task.item;
    const source = task.fromRule ? '规则' : task.ruleIds.length ? '节点+规则' : (task.computed ? '自动' : '节点');
    let basis = reminderDueBasis(site, node, item, task.computed);
    if (task.fromRule) basis = `${task.ruleBasis}；${STATUSES[item.status] || '待核对'}`;
    else if (task.mergedDue && task.mergedDue < task.nodeDue) basis = `规则更早：${task.ruleNames.join('、')}；原节点依据：${basis}`;
    else if (task.ruleIds.length) basis = `${basis}；关联规则：${task.ruleNames.join('、')}`;
    const status = STATUSES[item.status] || '待核对';
    return `<tr data-site-row="${esc(site.id)}" data-node-row="${esc(node.id)}">${due}<td class="reminder-site-cell"><button type="button" class="record-name" data-action="open-site" data-site="${esc(site.id)}" title="${esc([site.name,site.code].filter(Boolean).join(' · '))}">${esc(siteLabel(site.name))}</button><span class="record-code">${esc(site.code)}</span></td>${projectCell(site.project_id)}<td><span class="reminder-type" title="${esc(source)}">${esc(node.label)}</span></td><td>${status!==node.label?`<span class="badge ${item.status==='unknown'?'unknown':'pending'}">${status}</span>`:''}</td><td class="reminder-actions">${evidence(`${source}：${basis}`)}${task.ignored ? `<button type="button" class="text-button" data-action="restore-reminder" data-site="${esc(site.id)}" data-node="${esc(node.id)}">恢复</button>` : `<button type="button" class="text-button" data-action="ignore-reminder" data-site="${esc(site.id)}" data-node="${esc(node.id)}" aria-label="忽略该条提醒">忽略</button>`}<button type="button" class="icon-button" data-action="open-site" data-site="${esc(site.id)}" data-focus-node="${esc(node.id)}" aria-label="编辑${esc(site.name)}的${esc(node.label)}">${icon('chevron')}</button></td></tr>`;
  }
  function ruleRemindersHTML(scopeSites, tasks) {
    if (state.reminderRules === null) {
      return `<section class="panel reminder-rules" data-testid="reminder-rules"><div class="panel-titlebar"><div class="panel-heading"><h3>提醒规则</h3>${countLabel(0)}</div><span class="panel-subtitle">${state.reminderRulesError ? '读取失败：' + esc(state.reminderRulesError) : '正在读取提醒规则…'}</span></div></section>`;
    }
    const rules = state.reminderRules;
    const rows = tasks || [];
    if (!rules.length) {
      return `<section class="panel reminder-rules" data-testid="reminder-rules"><div class="panel-titlebar"><div class="panel-heading"><h3>提醒规则</h3>${countLabel(0)}</div><span class="panel-subtitle">规则只负责计算，待办统一显示在上方列表</span><button type="button" class="text-button" data-action="new-rule">+ 新增规则</button></div>${empty('还没有提醒规则', '新增规则后，系统会按规则计算截止日期，并把待办并入上方列表。')}</section>`;
    }
    const blocks = rules.map(rule => {
      let count = 0;
      if (rule.kind === 'material' && rule.target_node === 'installation') count = rows.filter(task => task.kind === 'node' && task.node?.id === 'installation' && siteMaterialReceivedDate(task.site.id)).length;
      else count = rows.filter(task => (task.ruleIds || []).includes(rule.id)).length;
      const heading = `<div class="reminder-rule-heading"><h4>${esc(rule.name)} <span class="count-pill" data-testid="rule-count-${esc(rule.id)}">${count}</span>${rule.enabled ? '' : '<span class="badge neutral">已停用</span>'}</h4><div class="reminder-rule-actions"><button type="button" class="text-button" data-action="edit-rule" data-rule="${esc(rule.id)}">编辑</button><button type="button" class="text-button" data-action="toggle-rule" data-rule="${esc(rule.id)}">${rule.enabled ? '停用' : '启用'}</button><button type="button" class="text-button material-remove" data-action="delete-rule" data-rule="${esc(rule.id)}">删除</button></div></div>`;
      if (!rule.enabled) return `<div class="reminder-rule-block is-disabled" data-testid="rule-block-${esc(rule.id)}">${heading}<p class="input-help">规则已停用，不再生成提醒。</p></div>`;
      const basis = rule.kind === 'material' ? (rule.target_node === 'installation' ? '以申领单的领回实物日期为起点；安装单完成后自动完成' : '以申领单的单据日期为起点；录入领回实物日期后自动完成') : `以「${ruleNodeLabel(rule.trigger_node)}」完成日期为起点；「${ruleNodeLabel(rule.target_node)}」完成后自动完成`;
      return `<div class="reminder-rule-block" data-testid="rule-block-${esc(rule.id)}">${heading}<p class="input-help">${esc(basis)}。该规则的 ${count} 条待办已并入上方“待办提醒”列表。</p></div>`;
    }).join('');
    return `<section class="panel reminder-rules" data-testid="reminder-rules"><div class="panel-titlebar"><div class="panel-heading"><h3>提醒规则</h3><span class="count-pill">${rules.length}</span></div><span class="panel-subtitle">规则只负责计算，待办统一显示在上方列表</span><button type="button" class="text-button" data-action="new-rule">+ 新增规则</button></div>${blocks}</section>`;
  }
  function updateReminderRulePreview() {
    const kind = $('rule-kind')?.value || 'node';
    const amount = Number($('rule-amount')?.value || 0) || 1;
    const unit = $('rule-unit')?.value || 'hours';
    const unitLabel = unit === 'hours' ? '小时' : '天';
    const targetValue = $('rule-target')?.value || '';
    const triggerValue = kind === 'material' ? 'materials' : ($('rule-trigger')?.value || '');
    let sentence = '';
    if (kind === 'material' && targetValue === 'material-receive') sentence = `申领单提交后，需在 <strong>${amount} ${unitLabel}</strong>内完成「物料领取」；录入领回实物日期后自动完成。`;
    else if (kind === 'material') sentence = `领回实物后，需在 <strong>${amount} ${unitLabel}</strong>内完成「安装单」；安装单完成后自动完成。`;
    else sentence = `「${esc(ruleNodeLabel(triggerValue))}」完成后，需在 <strong>${amount} ${unitLabel}</strong>内完成「${esc(ruleNodeLabel(targetValue))}」；目标节点完成后自动完成。`;
    const preview = $('rule-preview');
    if (preview) preview.innerHTML = `<span class="rule-preview-label">规则预览</span><p>${sentence}</p>`;
    const footer = $('rule-footer');
    if (footer) footer.textContent = kind === 'material' ? (targetValue === 'installation' ? '按申领单领回实物日期 + 期限计算截止日期' : '按申领单单据日期 + 期限计算截止日期') : '按触发节点办理日期 + 期限计算截止日期';
  }
  function syncReminderRuleKind(resetDefaults = false) {
    const material = $('rule-kind').value === 'material';
    const trigger = $('rule-trigger'), target = $('rule-target');
    if (!trigger || !target) return;
    const previousTarget = target.value;
    const previousTrigger = trigger.value;
    if (material) {
      trigger.innerHTML = '<option value="materials">物资申领单</option>';
      trigger.value = 'materials';
      trigger.disabled = true;
      target.innerHTML = '<option value="material-receive">物料领取</option><option value="installation">安装单</option>';
      if (resetDefaults) {
        target.value = 'material-receive';
        $('rule-amount').value = 30;
        $('rule-unit').value = 'days';
      } else {
        target.value = ['material-receive', 'installation'].includes(previousTarget) ? previousTarget : 'material-receive';
        if (!['hours', 'days'].includes($('rule-unit').value)) $('rule-unit').value = 'days';
      }
      $('rule-trigger-help').textContent = '物资申领单的提交/单据日期或领回实物日期，由目标环节决定起算点。';
    } else {
      trigger.innerHTML = state.nodes.map(node => `<option value="${esc(node.id)}">${esc(node.label)}</option>`).join('');
      trigger.disabled = false;
      target.innerHTML = state.nodes.map(node => `<option value="${esc(node.id)}">${esc(node.label)}</option>`).join('');
      if (resetDefaults) {
        trigger.value = 'supervision';
        target.value = 'installation';
        $('rule-amount').value = 24;
        $('rule-unit').value = 'hours';
      } else {
        trigger.value = state.nodes.some(node => node.id === previousTrigger) ? previousTrigger : 'supervision';
        target.value = state.nodes.some(node => node.id === previousTarget) ? previousTarget : 'installation';
        if (target.value === trigger.value) target.value = state.nodes.find(node => node.id !== trigger.value)?.id || 'installation';
      }
      $('rule-trigger-help').textContent = '从触发节点标记完成的办理日期开始计算。';
    }
    updateReminderRulePreview();
  }
  function syncMaterialRuleDefaultAmount() {
    if ($('rule-kind')?.value !== 'material') return;
    const target = $('rule-target')?.value;
    const amount = Number($('rule-amount')?.value || 0);
    if (target === 'installation' && amount === 30) $('rule-amount').value = 7;
    else if (target === 'material-receive' && amount === 7) $('rule-amount').value = 30;
    $('rule-unit').value = 'days';
    updateReminderRulePreview();
  }
  function openReminderRuleEdit(id = null) {
    const dialog = $('reminder-rule-dialog'); if (!dialog) return;
    const rule = id ? (state.reminderRules || []).find(item => item.id === id) : null;
    state.reminderRuleEditing = rule ? rule.id : null;
    $('rule-name').value = rule?.name || '';
    $('rule-kind').value = rule?.kind || 'node';
    $('rule-trigger').innerHTML = state.nodes.map(node => `<option value="${esc(node.id)}">${esc(node.label)}</option>`).join('') + '<option value="materials">物资申领单</option>';
    $('rule-target').innerHTML = state.nodes.map(node => `<option value="${esc(node.id)}">${esc(node.label)}</option>`).join('') + '<option value="material-receive">物料领取</option>';
    $('rule-trigger').value = rule?.trigger_node || 'supervision';
    $('rule-target').value = rule?.target_node || 'installation';
    $('rule-amount').value = rule?.amount || 24;
    $('rule-unit').value = rule?.unit || 'hours';
    $('rule-enabled').checked = rule ? !!rule.enabled : true;
    $('rule-result').hidden = true;
    $('reminder-rule-title').textContent = rule ? '编辑提醒规则' : '新增提醒规则';
    syncReminderRuleKind();
    dialog.showModal();
  }
  async function saveReminderRule() {
    const result = $('rule-result');
    const kind = $('rule-kind').value;
    const payload = {name: $('rule-name').value.trim(), kind, trigger_node: kind === 'material' ? 'materials' : $('rule-trigger').value, target_node: $('rule-target').value, amount: Number($('rule-amount').value), unit: $('rule-unit').value, enabled: $('rule-enabled').checked};
    try {
      if (state.reminderRuleEditing) await api(`/api/reminder-rules/${encodeURIComponent(state.reminderRuleEditing)}`, {method: 'PATCH', body: JSON.stringify(payload)});
      else await api('/api/reminder-rules', {method: 'POST', body: JSON.stringify(payload)});
      $('reminder-rule-dialog').close();
      state.reminderRules = null;
      await loadReminderRuleList();
      toast('提醒规则已保存');
    } catch (error) { result.hidden = false; result.textContent = error.message; }
  }
  async function toggleReminderRule(id) {
    const rule = (state.reminderRules || []).find(item => item.id === id); if (!rule) return;
    try { await api(`/api/reminder-rules/${encodeURIComponent(id)}`, {method: 'PATCH', body: JSON.stringify({enabled: !rule.enabled})}); state.reminderRules = null; await loadReminderRuleList(); }
    catch (error) { toast(error.message, true); }
  }
  async function deleteReminderRule(id) {
    if (!window.confirm('删除这条提醒规则？')) return;
    try { await api(`/api/reminder-rules/${encodeURIComponent(id)}`, {method: 'DELETE'}); state.reminderRules = null; await loadReminderRuleList(); }
    catch (error) { toast(error.message, true); }
  }
  function reminderDueBasis(site,node,item,computed) {
    let base = '';
    if (computed) {
      if (node.id === 'supervision') {
        const source = siteMaterialReceivedDate(site.id);
        base = `领回实物 ${source} + 7 天`;
      } else if (node.id === 'installation') {
        const received = siteMaterialReceivedDate(site.id);
        if (received) base = `领回实物 ${received} + 7 天`;
        else {
          const source = isoDay(site.nodes?.supervision?.date);
          base = `数字监理 ${source} + 24 小时`;
        }
      } else if (node.id === 'settlement') {
        const source = isoDay(site.nodes?.acceptance?.date);
        base = `验收测试 ${source} + 7 天`;
      }
    }
    if (!base) base = `手工设置截止日期 ${item.due_date}`;
    return `${base}；${STATUSES[item.status] || '待核对'}`;
  }
  function reminderRow(site,node,item,computed) {
    const remaining=daysBetween(today(),item.due_date);
    const timing=remaining<0?`逾期 ${Math.abs(remaining)} 天`:remaining===0?'今天到期':`${remaining} 天后到期`;
    const ignored=!!item.overdue_ignored;
    return `<tr data-site-row="${esc(site.id)}" data-node-row="${esc(node.id)}"${ignored?' class="is-ignored"':''}><td><span class="badge ${remaining<0?'danger':remaining===0?'warn':'neutral'} number">${esc(item.due_date)} · ${timing}</span></td><td class="reminder-site-cell"><button type="button" class="record-name" data-action="open-site" data-site="${esc(site.id)}" title="${esc(site.name)}">${esc(site.name)}</button><span class="record-code" title="${esc(site.code||'无来源编码')}">${esc(site.code||'无来源编码')}</span></td><td class="project-cell" title="${esc(projectName(site.project_id))}">${esc(shortProject(projectName(site.project_id)))}</td><td>${esc(node.label)}${computed?' <span class="badge neutral">自动</span>':''}</td><td class="reminder-basis-cell"><span class="reminder-basis">${esc(reminderDueBasis(site,node,item,computed))}</span></td><td><span class="badge ${item.status==='unknown'?'unknown':'pending'}">${STATUSES[item.status]}</span></td><td class="reminder-actions"><button type="button" class="text-button" data-action="${ignored?'restore-reminder':'ignore-reminder'}" data-site="${esc(site.id)}" data-node="${esc(node.id)}" aria-label="${ignored?'恢复该条提醒':'忽略该条提醒'}">${ignored?'恢复':'忽略'}</button><button type="button" class="icon-button" data-action="open-site" data-site="${esc(site.id)}" data-focus-node="${esc(node.id)}" aria-label="编辑${esc(site.name)}的${esc(node.label)}">${icon('chevron')}</button></td></tr>`;
  }
  async function setReminderIgnored(siteId,nodeId,ignored) {
    try {
      const data=await api(`/api/sites/${encodeURIComponent(siteId)}`,{method:'PATCH',body:JSON.stringify({nodes:{[nodeId]:{overdue_ignored:ignored}}})});
      const site=siteById(siteId);if(site&&data.site)Object.assign(site,data.site);
      toast(ignored?'已忽略该提醒':'已恢复该提醒');
      render();
    } catch(error) { toast(error.message,true); }
  }
  const DAILY_NODE_COLUMNS = [
    {id:'start', label:'未开工', hint:'开工节点未完成'},
    {id:'completion', label:'未完工', hint:'完工节点未完成'},
    {id:'acceptance', label:'未验收测试', hint:'单站验收节点未完成'},
    {id:'settlement', label:'未结算报审', hint:'结算报审节点未完成'},
    {id:'archive', label:'未归档', hint:'资源归档节点未完成'},
  ];
  const dailyNodePending = (site,nodeId) => site.nodes?.[nodeId]?.status !== 'done';
  const dailyExcludedProjectIds = () => new Set(state.projects.filter(project => String(project.name || '').trim() === '未立项').map(project => project.id));
  const dailyAssignedSiteCount = () => { const excluded = dailyExcludedProjectIds(); return state.sites.filter(site => site.project_id && !excluded.has(site.project_id)).length; };
  async function saveDailyOwner(input) {
    const id=input.dataset.projectId||'';
    if(!id)return;
    const owner=input.value.trim();
    input.disabled=true;
    try {
      const data=await api(`/api/projects/${encodeURIComponent(id)}`,{method:'PATCH',body:JSON.stringify({owner})});
      const project=state.projects.find(item=>item.id===id);
      if(project)project.owner=data.project.owner;
      input.defaultValue=data.project.owner;
      input.value=data.project.owner;
      // 风险预览和展开表格显示同一负责人，保留另一处尚未提交的编辑。
      for(const peer of document.querySelectorAll('[data-daily-owner]')){
        if(peer===input||peer.dataset.projectId!==id||peer.value!==peer.defaultValue)continue;
        peer.defaultValue=peer.value=data.project.owner;
      }
      toast(owner?`已保存负责人：${owner}`:'已清除负责人');
    } catch (error) {
      input.value=input.defaultValue;
      toast(error.message||'负责人保存失败',true);
    } finally {
      input.disabled=false;
    }
  }
  function dailyProjectRows() {
    const excluded = dailyExcludedProjectIds();
    const rows = state.projects.filter(project => !excluded.has(project.id)).map(project => ({id:project.id, name:project.name, owner:String(project.owner || ''), focus:Number(project.focus) === 1, unassigned:false, total:0, unfinished:0, gaps:{}}));
    const byId = new Map(rows.map(row => [row.id, row]));
    for (const site of state.sites) {
      const row = site.project_id ? byId.get(site.project_id) : null;
      if (!row) continue;
      row.total += 1;
      let unfinished = false;
      for (const col of DAILY_NODE_COLUMNS) if (dailyNodePending(site,col.id)) { row.gaps[col.id] = (row.gaps[col.id] || 0) + 1; unfinished = true; }
      if (unfinished) row.unfinished += 1;
    }
    const gapTotal = row => DAILY_NODE_COLUMNS.reduce((sum,col) => sum + (row.gaps[col.id] || 0), 0);
    return rows.filter(row => DAILY_NODE_COLUMNS.some(col => (row.gaps[col.id] || 0) > 0)).sort((a,b) => b.unfinished - a.unfinished || gapTotal(b) - gapTotal(a) || String(a.name).localeCompare(String(b.name),'zh-CN'));
  }
  function dailyTrendData() {
    const days = Array.from({length:7}, (_,index) => addDays(today(), index - 6));
    const counts = new Map(days.map(day => [day, 0]));
    const excluded = dailyExcludedProjectIds();
    for (const site of state.sites) {
      if (!site.project_id || excluded.has(site.project_id)) continue;
      for (const col of DAILY_NODE_COLUMNS) {
        const item = site.nodes?.[col.id];
        if (!item || item.status !== 'done') continue;
        const day = String(item.date || '').slice(0,10);
        if (counts.has(day)) counts.set(day, counts.get(day) + 1);
      }
    }
    return days.map(day => ({day, count:counts.get(day) || 0}));
  }
  function dailyTotals(rows) {
    const totals = {total:0, unfinished:0, gaps:{}};
    for (const row of rows) {
      totals.total += row.total;
      totals.unfinished += row.unfinished || 0;
      for (const col of DAILY_NODE_COLUMNS) totals.gaps[col.id] = (totals.gaps[col.id] || 0) + (row.gaps[col.id] || 0);
    }
    return totals;
  }
  function dailyDueRows() {
    const soon = addDays(today(), 7);
    const nodeRows = reminders('all').filter(row => row.item.due_date <= soon);
    const represented = new Set(nodeRows.map(row => `${row.site.id}|${row.node.id}`));
    const rows = nodeRows.map(row => ({kind:'node', due:row.item.due_date, site:row.site, node:row.node, item:row.item, computed:row.computed}));
    if (state.reminderRules !== null) {
      for (const row of reminderRuleRows(state.sites)) {
        if (row.due > soon || row.kind === 'material-install') continue;
        if (row.kind === 'node') {
          if (row.site.overdue_meta?.[row.rule.target_node]?.ignored) continue;
          if (represented.has(`${row.site.id}|${row.rule.target_node}`)) continue;
        }
        rows.push({kind:'rule', ...row});
      }
    }
    return rows.sort((a,b) => a.due.localeCompare(b.due));
  }
  function dailyDesignRows() {
    const order = {not_started:0, in_progress:1, done:2};
    return designChangeSites().filter(site => (site.design_change_status || 'not_started') !== 'done').sort((a,b) => (order[a.design_change_status || 'not_started'] ?? 9) - (order[b.design_change_status || 'not_started'] ?? 9) || String(a.design_change_date || '').localeCompare(String(b.design_change_date || '')));
  }
  function dailyTiming(due) {
    const remaining = daysBetween(today(), due);
    if (remaining < 0) return {label:`逾期 ${-remaining} 天`, className:'danger'};
    if (remaining === 0) return {label:'今日到期', className:'warn'};
    return {label:`${remaining} 天后到期`, className:'pending'};
  }
  function dailyDueRowHTML(row) {
    const timing = dailyTiming(row.due);
    let title = '';
    let meta = '';
    if (row.kind === 'node') {
      title = `<button type="button" class="record-name" data-action="open-site" data-site="${esc(row.site.id)}" data-focus-node="${esc(row.node.id)}">${esc(row.site.name || '未命名站点')}</button>`;
      meta = `${projectName(row.site.project_id)} · ${row.node.label}${row.computed ? ' · 自动计算' : ''}`;
    } else if (row.kind === 'material') {
      title = `<button type="button" class="record-name" data-action="open-rule-doc" data-doc="${esc(row.doc.id)}">${esc(row.doc.number || '物料申领单')}</button>`;
      meta = `${row.rule.name} · 物料领取 · 单据 ${row.triggerDate}`;
    } else if (row.kind === 'material-install') {
      title = `<button type="button" class="record-name" data-action="open-rule-site" data-site="${esc(row.site.id)}" data-rule-target="installation">${esc(row.site.name || '未命名站点')}</button>`;
      meta = `${projectName(row.site.project_id)} · 安装单 · 领回 ${row.triggerDate}`;
    } else {
      title = `<button type="button" class="record-name" data-action="open-rule-site" data-site="${esc(row.site.id)}" data-rule-target="${esc(row.rule.target_node)}">${esc(row.site.name || '未命名站点')}</button>`;
      meta = `${projectName(row.site.project_id)} · ${row.rule.name} · 需完成 ${ruleNodeLabel(row.rule.target_node)}`;
    }
    return `<li class="daily-focus-row" data-daily-due="${esc(row.due)}"><div class="daily-focus-date"><strong class="number">${esc(row.due)}</strong><span class="badge ${timing.className}">${timing.label}</span></div><div class="daily-focus-main">${title}<span class="record-code">${esc(meta)}</span></div><span class="daily-focus-source">${row.kind === 'node' ? '节点' : '规则'}</span></li>`;
  }
  function dailyDesignRowHTML(site) {
    const status = site.design_change_status || 'not_started';
    const badge = status === 'not_started' ? 'warn' : status === 'in_progress' ? 'pending' : 'neutral';
    const variance = siteUsageVariance(site).length;
    const modelChecks = siteModelChecks(site).filter(row => ['型号不一致','无申领'].includes(row.status)).length;
    const note = String(site.design_change_note || '').trim();
    if(state.view==='today'){
      const info=[site.name,projectName(site.project_id),variance&&`用料差异 ${variance} 项`,modelChecks&&`型号待核对 ${modelChecks} 项`].filter(Boolean).join(' · ');
      return `<li class="daily-focus-row daily-design-row" data-daily-design="${esc(site.id)}">
        <div class="daily-focus-date"><span class="badge ${badge}">${esc(DESIGN_PAGE_LABELS[status]||'待发起')}</span><span class="record-code number" title="${esc(site.design_change_date)}">${esc(displayDay(site.design_change_date))}</span></div>
        <div class="daily-focus-main"><button type="button" class="record-name" data-action="open-site" data-site="${esc(site.id)}" title="${esc(info)}">${esc(siteLabel(site.name))}</button>
        ${note?`<p class="daily-focus-note" title="${esc(note)}">${esc(note.split(/[。\n]/)[0])}</p>`:''}</div></li>`;
    }
    return `<li class="daily-focus-row daily-design-row" data-daily-design="${esc(site.id)}"><div class="daily-focus-date"><span class="badge ${badge}">${esc(DESIGN_PAGE_LABELS[status] || '待发起')}</span><span class="record-code number">${esc(site.design_change_date || '日期未填')}</span></div><div class="daily-focus-main"><button type="button" class="record-name" data-action="open-site" data-site="${esc(site.id)}">${esc(site.name || '未命名站点')}</button><span class="record-code">${esc(projectName(site.project_id))}${variance ? ` · 用料差异 ${variance} 项` : ''}${modelChecks ? ` · 型号待核对 ${modelChecks} 项` : ''}</span>${note ? `<p class="daily-focus-note" title="${esc(note)}">${esc(note)}</p>` : ''}</div></li>`;
  }
  function dailySummaryText() {
    const rows = dailyProjectRows();
    const totals = dailyTotals(rows);
    const dueRows = dailyDueRows();
    const designRows = dailyDesignRows();
    const lines = [`每日信息汇总（${today()}）`, `已立项站点 ${dailyAssignedSiteCount()} 个 · 项目 ${state.projects.filter(project => String(project.name || '').trim() !== '未立项').length} 个`, '', '一、项目进度'];
    const gapText = row => DAILY_NODE_COLUMNS.map(col => `${col.label} ${row.gaps[col.id] || 0}`).join('，');
    for (const row of rows) lines.push(`${row.name}${row.owner ? `（负责人 ${row.owner}）` : ''}：站点 ${row.total}，${gapText(row)}`);
    lines.push(`合计：站点 ${totals.total}，${gapText(totals)}`, '', '二、重点关注', `到期提醒（未来 7 天，含逾期）：${dueRows.length} 项`);
    for (const row of dueRows.slice(0, 20)) {
      const timing = dailyTiming(row.due);
      if (row.kind === 'node') lines.push(`- ${row.due} ${row.site.name} · ${row.node.label}（${timing.label}）`);
      else if (row.kind === 'material') lines.push(`- ${row.due} ${row.doc.number || '物料申领单'} · ${row.rule.name}（${timing.label}）`);
      else lines.push(`- ${row.due} ${row.site.name} · ${row.rule.name}（${timing.label}）`);
    }
    if (dueRows.length > 20) lines.push(`- 另有 ${dueRows.length - 20} 项，请打开到期提醒查看。`);
    if (!dueRows.length) lines.push('- 无');
    lines.push(`设计变更提醒：${designRows.length} 项`);
    for (const site of designRows.slice(0, 20)) {
      const status = DESIGN_PAGE_LABELS[site.design_change_status || 'not_started'] || '待发起';
      lines.push(`- ${site.name}（${projectName(site.project_id)}）· ${status}${site.design_change_note ? ' · ' + site.design_change_note : ''}`);
    }
    if (designRows.length > 20) lines.push(`- 另有 ${designRows.length - 20} 项，请打开设计变更查看。`);
    if (!designRows.length) lines.push('- 无');
    return lines.join('\n');
  }
  function dailyWeeklyText() {
    const rows = dailyProjectRows();
    const totals = dailyTotals(rows);
    const trend = dailyTrendData();
    const done = trend.reduce((sum,day) => sum + day.count, 0);
    const dueRows = dailyDueRows();
    const designRows = dailyDesignRows();
    const gapText = row => DAILY_NODE_COLUMNS.map(col => `${col.label} ${row.gaps[col.id] || 0}`).join('，');
    const lines = [`工程周报（${trend[0].day} 至 ${trend[trend.length - 1].day}）`, `已立项站点 ${dailyAssignedSiteCount()} 个 · 项目 ${state.projects.filter(project => String(project.name || '').trim() !== '未立项').length} 个`, '', '一、本周完成', `节点完成合计：${done} 个`, ...trend.map(day => `${day.day}：${day.count} 个`), '', '二、剩余缺口（按风险排序）'];
    for (const row of rows.slice(0,10)) lines.push(`${row.name}${row.owner ? `（负责人 ${row.owner}）` : ''}：站点 ${row.total}，${gapText(row)}`);
    if (rows.length > 10) lines.push(`另有 ${rows.length - 10} 个项目，请打开每日信息汇总查看。`);
    lines.push(`合计：站点 ${totals.total}，${gapText(totals)}`, '', '三、重点关注', `到期提醒（未来 7 天，含逾期）：${dueRows.length} 项`, `设计变更：${designRows.length} 项`);
    return lines.join('\n');
  }
  async function copyReportText(text, successMessage) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable');
      await navigator.clipboard.writeText(text);
      toast(successMessage);
    } catch (error) {
      const area = document.createElement('textarea');
      area.value = text; area.setAttribute('readonly',''); area.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(area); area.select();
      const copied = document.execCommand('copy'); area.remove();
      toast(copied ? successMessage : '复制失败，请手动选择汇报文本', !copied);
    }
  }
  async function copyDailySummary() { await copyReportText(dailySummaryText(), '今日汇报已复制'); }
  async function copyDailyWeekly() { await copyReportText(dailyWeeklyText(), '本周周报已复制'); }
  function renderDailySummary() {
    if (state.reminderRules === null && !state.reminderRulesLoading) void loadReminderRuleList();
    if (state.materialDocs === null && !state.materialDocsLoading) void loadReminderMaterials();
    const rows = dailyProjectRows();
    const totals = dailyTotals(rows);
    const dueRows = dailyDueRows();
    const designRows = dailyDesignRows();
    const buckets = dueRows.reduce((acc,row) => { const remaining = daysBetween(today(),row.due); if (remaining < 0) acc.overdue += 1; else if (remaining === 0) acc.today += 1; else acc.soon += 1; return acc; }, {overdue:0, today:0, soon:0});
    const trend = dailyTrendData();
    const trendMax = Math.max(1, ...trend.map(day => day.count));
    const trendTotal = trend.reduce((sum,day) => sum + day.count, 0);
    const trendBars = trendTotal === 0
      ? `<div class="daily-trend-empty"><strong>近 7 天暂无完成记录</strong><span>完工、验收测试、结算报审、归档节点办理后会出现在这里</span></div>`
      : `<div class="daily-trend-bars">${trend.map(day => `<div class="daily-trend-day" title="${day.day} 完成 ${day.count} 个节点"><span class="daily-trend-count">${day.count}</span><span class="daily-trend-bar"><i style="height:${Math.max(3,Math.round(day.count / trendMax * 100))}%"></i></span><span class="daily-trend-label">${day.day.slice(5)}</span></div>`).join('')}</div>`;
    const trendHTML = `<section class="panel daily-trend"><div class="panel-titlebar"><div class="panel-heading"><h3>近 7 天完成趋势</h3>${countLabel(trendTotal)}</div><span class="panel-subtitle">按完工、验收测试、结算报审、归档节点办理日期统计；不含未立项</span></div>${trendBars}</section>`;
    const projectRows = rows.map(row => `<tr data-daily-project="${esc(row.id)}" data-daily-sites="${row.total}" data-daily-start="${row.gaps.start || 0}" data-daily-completion="${row.gaps.completion || 0}" data-daily-acceptance="${row.gaps.acceptance || 0}" data-daily-settlement="${row.gaps.settlement || 0}" data-daily-archive="${row.gaps.archive || 0}"${row.unassigned ? ' class="is-unassigned"' : ''}><td><button type="button" class="record-name daily-project-link" data-action="daily-open-project" data-project-id="${esc(row.id)}">${esc(row.name)}</button>${row.unassigned ? '<span class="record-code">未归属站点</span>' : ''}</td><td class="daily-owner-cell"><input class="daily-owner-input" data-daily-owner data-project-id="${esc(row.id)}" value="${esc(row.owner)}" placeholder="未设置" maxlength="100" aria-label="${esc(row.name)}负责人"></td><td class="number">${formatNumber(row.total)}</td>${DAILY_NODE_COLUMNS.map(col => `<td class="number">${row.gaps[col.id] ? `<span class="daily-gap-count">${formatNumber(row.gaps[col.id])}</span>` : '<span class="daily-zero">0</span>'}</td>`).join('')}</tr>`).join('');
    const totalRow = `<tr class="daily-total-row"><td>以上项目合计</td><td></td><td class="number">${formatNumber(totals.total)}</td>${DAILY_NODE_COLUMNS.map(col => `<td class="number">${formatNumber(totals.gaps[col.id] || 0)}</td>`).join('')}</tr>`;
    const dueList = dueRows.length ? `<ul class="daily-focus-list">${dueRows.slice(0,8).map(dailyDueRowHTML).join('')}</ul>` : '<div class="daily-empty">未来 7 天没有到期节点，继续保持。</div>';
    const designList = designRows.length ? `<ul class="daily-focus-list">${designRows.slice(0,6).map(dailyDesignRowHTML).join('')}</ul>` : '<div class="daily-empty">当前没有待处理的设计变更。</div>';
    return pageHeader('00','每日信息汇总',`截至 ${today()}，按项目汇总开工、完工、验收测试、结算报审与归档缺口；重点关注未来 7 天到期提醒和待处理设计变更。`,`<span class="page-actions"><button type="button" class="button secondary" data-action="daily-weekly">${icon('copy')}复制周报</button><button type="button" class="button secondary" data-action="daily-copy">${icon('copy')}复制今日汇报</button></span>`)+
      `<section class="daily-hero"><div class="daily-date-card"><span class="eyebrow">DAILY BRIEFING</span><strong class="number">${esc(today())}</strong><p>${formatNumber(dailyAssignedSiteCount())} 个已立项站点 · ${state.projects.filter(project => String(project.name || '').trim() !== '未立项').length} 个项目</p></div><div class="daily-kpis">${DAILY_NODE_COLUMNS.map((col,index) => `<div class="daily-kpi tone-${index + 1}"><span>${col.label}</span><strong>${formatNumber(totals.gaps[col.id] || 0)}</strong><small>${col.hint}</small></div>`).join('')}</div></section>`+
      trendHTML+
      `<section class="panel daily-project-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>项目进度缺口 · 风险排序</h3>${countLabel(rows.length)}</div><span class="panel-subtitle">按缺口总数排序；仅显示仍有未完成节点的项目，未立项不纳入统计</span></div><div class="daily-table-wrap"><table class="daily-project-table" id="daily-project-table"><thead><tr><th>项目</th><th>负责人</th><th class="number">站点</th>${DAILY_NODE_COLUMNS.map(col => `<th class="number" title="${col.hint}">${col.label}</th>`).join('')}</tr></thead><tbody>${projectRows}</tbody><tfoot>${totalRow}</tfoot></table></div><div class="panel-footer"><span>计数可重叠：未开工站点通常也计入未完工、未验收测试、未结算报审和未归档。</span><span>统计基准 ${esc(today())} · SQLite 本地数据</span></div></section>`+
      `<div class="daily-focus-grid"><section class="panel daily-focus-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>重点关注 · 到期提醒</h3>${countLabel(dueRows.length)}</div><span class="panel-subtitle">提前 7 天提醒，含已逾期</span></div><div class="daily-focus-buckets"><span class="daily-bucket danger">已逾期 <strong>${buckets.overdue}</strong></span><span class="daily-bucket warn">今日 <strong>${buckets.today}</strong></span><span class="daily-bucket pending">7 天内 <strong>${buckets.soon}</strong></span></div>${dueList}<div class="panel-footer"><span>${dueRows.length > 8 ? `仅显示前 8 项，共 ${dueRows.length} 项` : '节点截止日期与自动提醒规则合并排序'}</span><button type="button" class="text-button" data-action="daily-go-reminders">查看到期提醒 →</button></div></section><section class="panel daily-focus-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>重点关注 · 设计变更</h3>${countLabel(designRows.length)}</div><span class="panel-subtitle">待发起 + 办理中</span></div>${designList}<div class="panel-footer"><span>一个站点只保留一条设计变更</span><button type="button" class="text-button" data-action="daily-go-design">打开设计变更 →</button></div></section></div>`;
  }
  function renderReminders() {
    const scopeSites=filteredBase();
    const allTasks=reminderTaskRows(scopeSites,false);
    const ignoredTasks=reminderTaskRows(scopeSites,true);
    if(state.materialDocs===null&&!state.materialDocsLoading)void loadReminderMaterials();
    if(state.reminderRules===null&&!state.reminderRulesLoading)void loadReminderRuleList();
    const countMode = mode => mode === 'ignored' ? ignoredTasks.length : allTasks.filter(task => reminderTaskMatchesDue(task.due, mode)).length;
    const summary=`<div class="reminder-summary"><span><strong>${countMode('overdue')}</strong>项已逾期</span><span><strong class="sub-count">${countMode('today')}</strong>项今日到期</span><span><strong class="sub-count">${countMode('soon')}</strong>项未来 7 天到期</span><button type="button" class="text-button reminder-ignored-count" data-action="due-filter-ignored"><strong class="sub-count">${countMode('ignored')}</strong>项已忽略</button><span class="muted">统计基准 ${esc(today())} · 节点截止 + 提醒规则统一去重</span></div>`;
    const dueTabs=[['overdue','已逾期'],['today','今日到期'],['soon','未来 7 天'],['all','全部有截止日期'],['ignored','已忽略']];
    const tabs=dueTabs.map(([key,label])=>`<button data-choice="due-filter" data-value="${key}" aria-pressed="${key===state.due}">${label} ${countMode(key)}</button>`).join('');
    const filter=`<select hidden id="due-filter"  class="field-select" aria-label="提醒日期范围">${[['overdue','已逾期'],['today','今日到期'],['soon','未来 7 天'],['all','全部有截止日期'],['ignored','已忽略']].map(([k,v])=>`<option value="${k}" ${state.due===k?'selected':''}>${v}</option>`).join('')}</select>${projectControl()}${searchControl()}`;
    const dueTasks=state.due==='ignored'?ignoredTasks:allTasks.filter(task => reminderTaskMatchesDue(task.due, state.due));
    const categories=[{id:'all',label:'全部',count:dueTasks.length}];
    const seen=new Set();
    for(const task of dueTasks){const id=reminderTaskCategory(task);if(seen.has(id))continue;seen.add(id);categories.push({id,label:reminderTaskCategoryLabel(task),count:dueTasks.filter(item=>reminderTaskCategory(item)===id).length});}
    const selectedCategory=categories.some(category=>category.id===state.dueCategory)?state.dueCategory:'all';
    state.dueCategory=selectedCategory;
    const items=selectedCategory==='all'?dueTasks:dueTasks.filter(task=>reminderTaskCategory(task)===selectedCategory);
    const categoryBar=`<div class="reminder-categories" role="group" aria-label="待办分类"><span class="reminder-categories-label">待办分类</span>${categories.map(category=>`<button type="button" class="reminder-category ${category.id===selectedCategory?'is-active':''}" data-action="reminder-category" data-category="${esc(category.id)}" aria-pressed="${category.id===selectedCategory}"><span>${esc(category.label)}</span><strong>${formatNumber(category.count)}</strong></button>`).join('')}</div>`;
    const shared=commonProject(items.map(task=>task.site||task.doc));
    const table=items.length?`<div class="table-wrap"><table class="ledger-table reminder-table"><thead><tr><th>截止日期</th><th>事项</th>${shared?'':'<th>项目 / 对象</th>'}<th>类型 / 环节</th><th>状态</th><th aria-label="操作" title="逾期依据与操作">逾期依据</th></tr></thead><tbody>${items.map(task=>reminderTaskRow(task,shared)).join('')}</tbody></table></div>`:empty(state.due==='ignored'?'没有已忽略的提醒':'当前范围没有到期事项','');
    return pageHeader('04','到期提醒','节点截止日期与提醒规则合并为一张待办清单；同一站点同一节点只保留更早的截止日期。',filter+newSiteButton()+`<details class="filters"><summary title="提醒规则">⋯</summary><div class="filter-sheet">
        <div class="dialog-head"><h3>提醒规则</h3><button data-dismiss>×</button></div>
        <div class="filter-body">${ruleRemindersHTML(scopeSites,allTasks)}${summary}</div></div></details>`)+
      `<section class="panel"><div class="panel-titlebar"><div class="panel-heading"><h3>待办提醒</h3>${helpTip(`节点截止日期与提醒规则统一去重，同站同节点取更早日期。物料领取按申领单显示。日期依据本地服务 ${today()}。悬停站名看编码，行尾 ? 查看依据。点忽略可移至已忽略。`)}${shared?projectText(shared):''}</div></div><div class="tabs">${tabs}</div>${categoryBar}${table}</section>`;
  }
  const DASH_STORE = 'telecom.dashboard.v1';
  const DASH_METRICS = {
    supervision: {label: '未进行数字监理', node: 'supervision', color: '#b8863f'},
    acceptance: {label: '未验收测试', node: 'acceptance', color: '#b45f4d'},
    archive: {label: '未归档', node: 'archive', color: '#3f87a6'},
    node: {label: '所选流程节点', node: null, color: '#3f87a6'},
  };
  const DASH_TYPES = {ring: '项目环形图', bar: '项目条形图', number: '汇总数字卡'};
  const DASH_DEFAULTS = [
    {id: 'dash-supervision', title: '未进行数字监理', metric: 'supervision', type: 'bar', filters: {node: 'supervision', nodeState: 'pending'}},
    {id: 'dash-acceptance', title: '未验收测试', metric: 'acceptance', type: 'bar', filters: {node: 'acceptance', nodeState: 'pending'}},
    {id: 'dash-archive', title: '未归档', metric: 'archive', type: 'bar', filters: {node: 'archive', nodeState: 'pending'}},
  ];
  const DASH_FILTER_DEFAULTS = {project: 'all', type: 'all', company: 'all', node: 'all', nodeState: 'all', actualMode: 'all', actualDate: '', actualFrom: '', actualTo: ''};
  const normalizeDashChart = chart => ({...chart, filters: {...DASH_FILTER_DEFAULTS, ...(chart.filters || {})}});
  const DASH_FILTER_STORE = 'telecom.dashboard.filters.v1';
  let dashFilterCache = null;
  function loadDashboardFilters() {
    if (dashFilterCache) return dashFilterCache;
    try {
      const saved = JSON.parse(localStorage.getItem(DASH_FILTER_STORE) || 'null');
      dashFilterCache = {...DASH_FILTER_DEFAULTS, ...(saved || {})};
    } catch (_) { dashFilterCache = {...DASH_FILTER_DEFAULTS}; }
    return dashFilterCache;
  }
  function saveDashboardFilters(filters) {
    dashFilterCache = {...DASH_FILTER_DEFAULTS, ...(filters || {})};
    try { localStorage.setItem(DASH_FILTER_STORE, JSON.stringify(dashFilterCache)); } catch (_) {}
  }
  function dashSiteMatches(site, filters) {
    const facetMatch = (value, actual) => {
      if (value === 'all') return true;
      if (value === 'none' || (Array.isArray(value) && !value.length)) return false;
      const list = Array.isArray(value) ? value : [value];
      return list.includes(actual);
    };
    if (!facetMatch(filters.project, site.project_id)) return false;
    if (!facetMatch(filters.type, engineeringType(site))) return false;
    if (filters.company !== 'all' && !(Array.isArray(filters.company) && !filters.company.length)) {
      const wanted = Array.isArray(filters.company) ? filters.company : [filters.company];
      if (!constructionCompanies(site).some(company => wanted.includes(company))) return false;
    }
    if (!dashActualMatches(site, filters)) return false;
    if (filters.node !== 'all') {
      const status = site.nodes?.[filters.node]?.status || 'unknown';
      if (filters.nodeState === 'done' && status !== 'done') return false;
      if (filters.nodeState === 'pending' && status === 'done') return false;
    }
    return true;
  }
  function mergedDashboardFilters(chart) {
    return {...DASH_FILTER_DEFAULTS, ...((chart && chart.filters) || {})};
  }

  let dashChartsCache = null;
  function dashboardCharts() {
    if (dashChartsCache) return dashChartsCache;
    try {
      const saved = JSON.parse(localStorage.getItem(DASH_STORE) || 'null');
      if (Array.isArray(saved) && saved.length) {
        const valid = saved.filter(chart => chart && DASH_TYPES[chart.type]).map(chart => {const metric = DASH_METRICS[chart.metric] ? chart.metric : 'node'; const filters = {...(chart.filters || {})}; if (['dash-supervision','dash-acceptance','dash-archive'].includes(chart.id) && (!filters.node || filters.node === 'all') && DASH_METRICS[metric]?.node) { filters.node = DASH_METRICS[metric].node; filters.nodeState = filters.nodeState || 'pending'; } return normalizeDashChart({...chart, id: String(chart.id || `dash-${Date.now()}`), title: String(chart.title || DASH_METRICS[metric]?.label || '站点图表'), metric, type: chart.type, filters});});
        if (valid.length) { dashChartsCache = valid; return valid; }
      }
    } catch (_) {}
    dashChartsCache = DASH_DEFAULTS.map(chart => normalizeDashChart({...chart}));
    return dashChartsCache;
  }
  function saveDashboardCharts(charts) {
    dashChartsCache = charts;
    try { localStorage.setItem(DASH_STORE, JSON.stringify(charts)); } catch (_) {}
  }
  function dashActualMatches(site, filters) {
    const value = String(site.actual_completed_at || '').slice(0, 10);
    if (filters.actualMode === 'empty') return !value;
    if (filters.actualMode === 'notempty') return !!value;
    if (!value) return filters.actualMode === 'all';
    if (filters.actualMode === 'on') return !filters.actualDate || value === filters.actualDate;
    if (filters.actualMode === 'range') {
      if (filters.actualFrom && value < filters.actualFrom) return false;
      if (filters.actualTo && value > filters.actualTo) return false;
      return true;
    }
    return true;
  }
  function dashboardProjectOptions() {
    return state.projects;
  }
  function dashboardPlaceholderProjectId() {
    return state.projects.find(project => String(project.name || '').trim() === '未立项')?.id || '';
  }
  function dashboardProjectAllowsPlaceholder(selected) {
    const placeholder = dashboardPlaceholderProjectId();
    return (Array.isArray(selected) && selected.includes(placeholder)) || selected === placeholder;
  }
  function dashboardSites(chart) {
    const merged = mergedDashboardFilters(chart);
    const excluded = dailyExcludedProjectIds();
    const includePlaceholder = dashboardProjectAllowsPlaceholder(merged.project);
    return state.sites.filter(site => site.project_id && (includePlaceholder || !excluded.has(site.project_id)) && dashSiteMatches(site, merged));
  }
  function dashboardStatNode(chart) {
    const merged = mergedDashboardFilters(chart);
    if (chart.metric === 'node') return merged.node !== 'all' ? merged.node : null;
    return DASH_METRICS[chart.metric]?.node || null;
  }
  function dashboardRows(chart) {
    const scoped = dashboardSites(chart);
    return state.projects.map(project => {
      const sites = scoped.filter(site => site.project_id === project.id);
      return {project, total: sites.length, missing: sites.length};
    }).filter(row => row.total > 0).sort((a, b) => b.missing - a.missing || a.project.name.localeCompare(b.project.name, 'zh-CN'));
  }
  function gapRing(percent, missing, color) {
    const radius = 26, circumference = 2 * Math.PI * radius;
    const offset = circumference * (1 - percent / 100);
    return `<svg class="gap-ring" viewBox="0 0 64 64" role="img" aria-label="未完成 ${missing}"><circle class="gap-ring-track" cx="32" cy="32" r="${radius}"></circle><circle class="gap-ring-fill" cx="32" cy="32" r="${radius}" stroke="${color}" stroke-dasharray="${circumference.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" transform="rotate(-90 32 32)"></circle><text x="32" y="37" text-anchor="middle" class="gap-ring-value">${missing}</text></svg>`;
  }
  const DASH_PALETTES = {
    ocean: ['#3f87a6','#b8863f','#b45f4d','#7fb3c4','#5f9f7a','#9a7fb3','#c9973e','#6d8fa8','#8ab6a2','#c98476'],
    warm: ['#c98476','#b8863f','#c9a227','#a96e5b','#d0a36f','#9f7b5a','#bf8b6e','#d4b483','#b58a69','#caa287'],
    forest: ['#5f9f7a','#3f87a6','#8ab6a2','#7d9b76','#b8863f','#6d8fa8','#9ab58a','#4f8c74','#a3b58f','#5a7f8c'],
  };
  const DASH_BACKGROUNDS = {
    default:{label:'跟随主题',color:''}, blue:{label:'雾蓝',color:'#e7f2fb'}, mint:{label:'薄荷',color:'#e8f6ee'},
    sand:{label:'暖沙',color:'#faf1e2'}, lilac:{label:'浅紫',color:'#f1eafb'}, rose:{label:'浅粉',color:'#fbeaec'},
    slate:{label:'浅灰',color:'#edf1f5'}, lemon:{label:'浅黄',color:'#faf3dc'},
  };
  function dashboardChartOptions(chart) { return {sort:'desc',palette:'ocean',showValues:true,showLegend:true,centerTotal:true,background:'default',topN:8,...(chart.options||{})}; }
  function dashboardChartBackground(chart) {
    const key=dashboardChartOptions(chart).background;
    return DASH_BACKGROUNDS[key]||DASH_BACKGROUNDS.default;
  }
  function dashboardChartRows(chart) {
    const rows = dashboardRows(chart);
    const options = dashboardChartOptions(chart);
    const sorted = rows.slice();
    if (options.sort === 'asc') sorted.sort((a,b)=>a.missing-b.missing||a.project.name.localeCompare(b.project.name,'zh-CN'));
    else if (options.sort === 'name') sorted.sort((a,b)=>a.project.name.localeCompare(b.project.name,'zh-CN'));
    else sorted.sort((a,b)=>b.missing-a.missing||a.project.name.localeCompare(b.project.name,'zh-CN'));
    const limit = chart.type === 'number' ? 0 : Math.max(0, Math.floor(Number(options.topN) || 0));
    if (!limit || sorted.length <= limit) return sorted;
    const head = sorted.slice(0, limit), tail = sorted.slice(limit);
    const other = {project:{id:'__other__',name:`其他 ${tail.length} 个项目`}, total:tail.reduce((n,row)=>n+row.total,0), missing:tail.reduce((n,row)=>n+row.missing,0), isOther:true, otherProjects:tail.map(row=>row.project.id)};
    return [...head, other];
  }
  function niceAxisMax(value) {
    if (!Number.isFinite(value) || value <= 0) return 1;
    const exponent = Math.floor(Math.log10(value));
    const base = 10 ** exponent;
    const fraction = value / base;
    const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
    return nice * base;
  }
  function dashboardChartBody(chart) {
    const statNode = null;
    const totalMode = true;
    const label = chart.metricLabel !== undefined && chart.metricLabel !== '' ? chart.metricLabel : '站点总数';
    const unit = '站点';
    const rows = dashboardChartRows(chart);
    const options = dashboardChartOptions(chart);
    const palette = DASH_PALETTES[options.palette] || DASH_PALETTES.ocean;
    if (!rows.length) return `<div class="dash-empty">${totalMode ? '当前筛选下没有站点' : '该项目全部已完成'}</div>`;
    const totalMissing = rows.reduce((sum, row) => sum + row.missing, 0);
    if (chart.type === 'number') {
      return `<button type="button" class="dash-number" data-action="drill-gap" data-chart="${esc(chart.id)}" data-node="${statNode||''}" aria-label="查看${label}明细"><strong>${formatNumber(totalMissing)}</strong><span>${unit}</span><small>涉及 ${rows.length} 个项目 · 点击查看明细</small></button>`;
    }
    if (chart.type === 'bar') {
      return `<div class="dash-bars">${rows.map((row, index) => {
        const percent = Math.round((row.total - row.missing) / row.total * 100);
        const maxRow = Math.max(...rows.map(item => item.missing), 1);
        const width = totalMode ? Math.max(4, Math.round(row.missing / maxRow * 100)) : Math.max(4, Math.round(row.missing / row.total * 100));
        return `<button type="button" class="dash-bar-row" data-action="drill-gap" data-chart="${esc(chart.id)}" data-project="${esc(row.project.id)}" data-other="${esc((row.otherProjects||[]).join(','))}" data-node="${statNode||''}" title="查看 ${esc(row.project.name)} 的${esc(label)}${totalMode ? '站点' : '缺口站点'}"><span class="dash-bar-rank">${String(index + 1).padStart(2, '0')}</span><span class="dash-bar-name" title="${esc(row.project.name)}">${esc(compactProject(row.project.name))}</span><span class="dash-bar-track"><span class="dash-bar-fill" style="width:${width}%;background:${palette[index % palette.length]}"></span></span><span class="dash-bar-count" title="${row.missing} / ${row.total}${options.showValues&&!totalMode?' · 未完成 '+(100-percent)+'%':''}">${row.missing}<small>${totalMode ? '' : `/${row.total}`}</small></span><span class="dash-bar-percent">${options.showValues ? `${totalMode ? '站点' : '未完成'} ${totalMode ? row.missing : 100 - percent}${totalMode ? '' : '%'}` : ''}</span></button>`;
      }).join('')}</div>`;
    }
    if (chart.type === 'column') {
      const max = Math.max(1, ...rows.map(row => row.missing));
      const axisMax = niceAxisMax(max);
      const ticks = [axisMax, Math.round(axisMax * 2 / 3), Math.round(axisMax / 3), 0];
      const columns = rows.map((row, index) => `<button type="button" class="dash-column" data-action="drill-gap" data-chart="${esc(chart.id)}" data-project="${esc(row.project.id)}" data-other="${esc((row.otherProjects||[]).join(','))}" data-node="${statNode||''}" title="查看 ${esc(row.project.name)} 的${esc(label)}${totalMode ? '站点' : '缺口站点'}"><span class="dash-column-value">${row.missing}</span><span class="dash-column-track"><i style="height:${Math.max(2, row.missing / axisMax * 100)}%;background:${palette[index % palette.length]}"></i></span><span class="dash-column-name" title="${esc(row.project.name)}">${esc(row.project.name)}</span></button>`).join('');
      return `<div class="dash-column-frame"><div class="dash-column-yaxis">${ticks.map((tick, index) => `<span style="top:${index * 100 / 3}%">${formatNumber(tick)}</span>`).join('')}</div><div class="dash-column-main"><div class="dash-column-grid">${ticks.map((tick, index) => `<i style="top:${index * 100 / 3}%"></i>`).join('')}</div><div class="dash-columns">${columns}</div></div></div>`;
    }
    const circumference = 2 * Math.PI * 64;
    const gap = 1.6;
    let offset = 0;
    const segments = rows.map((row, index) => {
      const fraction = totalMissing ? row.missing / totalMissing : 0;
      const length = fraction * circumference;
      // Keep arc lengths proportional to the data; only subtract an equal visual gap.
      const visible = Math.max(0, length - gap);
      const dash = `${visible} ${circumference - visible}`;
      const segment = `<circle class="dash-ring-seg" cx="90" cy="90" r="64" fill="none" stroke="${palette[index % palette.length]}" stroke-width="26" stroke-dasharray="${dash}" stroke-dashoffset="${-offset}" transform="rotate(-90 90 90)" data-action="drill-gap" data-chart="${esc(chart.id)}" data-project="${esc(row.project.id)}" data-other="${esc((row.otherProjects||[]).join(','))}" data-node="${statNode}" tabindex="0" role="button" aria-label="${esc(row.project.name)} ${totalMode ? '站点' : '未完成'} ${row.missing} 个"><title>${esc(row.project.name)} · ${totalMode ? '站点' : '未完成'} ${row.missing}${totalMode ? '' : `/${row.total}`}（${Math.round(fraction * 100)}%）</title></circle>`;
      offset += length;
      return segment;
    }).join('');
    const legend = options.showLegend ? `<ul class="dash-ring-legend">${rows.map((row, index) => `<li><button type="button" data-action="drill-gap" data-chart="${esc(chart.id)}" data-project="${esc(row.project.id)}" data-other="${esc((row.otherProjects||[]).join(','))}" data-node="${statNode}" title="${esc(row.project.name)} · ${totalMode ? '站点' : '未完成'} ${row.missing}${totalMode ? '' : `/${row.total}`}"><i style="background:${palette[index % palette.length]}"></i><span>${esc(row.project.name)}</span><strong class="number">${row.missing}</strong></button></li>`).join('')}</ul>` : '';
    return `<div class="dash-ring-single"><div class="dash-ring-graphic"><svg viewBox="0 0 180 180" role="img" aria-label="${esc(label)}环形图">${segments}</svg><button type="button" class="dash-ring-center" data-action="drill-gap" data-chart="${esc(chart.id)}" data-node="${esc(statNode)}" title="查看全部筛选站点明细" aria-label="查看全部${esc(label)}站点明细，共 ${formatNumber(totalMissing)} 个站点"><strong>${options.centerTotal ? formatNumber(totalMissing) : ''}</strong><span>${totalMode ? '站点' : '未完成'}</span><small>${rows.length} 个项目 · 点击看明细</small></button></div>${legend}</div>`;
  }
  function dashboardDetailBadge(status) {
    const safe = typeof status === 'string' && Object.prototype.hasOwnProperty.call(STATUSES, status) ? status : 'unknown';
    const kind = safe === 'done' ? 'done' : safe === 'unknown' ? 'unknown' : 'pending';
    return `<span class="badge ${kind}">${STATUSES[safe]}</span>`;
  }
  function dashboardDetailContext(chart) {
    const filters = mergedDashboardFilters(chart);
    const nodeId = filters.node !== 'all' ? filters.node : '';
    const includeActual = filters.actualMode !== 'all';
    const nodeLabel = nodeId ? (state.nodes.find(node => node.id === nodeId)?.label || nodeId) : '';
    const columns = [];
    if (nodeId) {
      columns.push({key: 'nodeStatus', label: '节点状态'}, {key: 'nodeDate', label: '办理日期'});
    } else if (!includeActual) {
      columns.push({key: 'mainStatus', label: '工程主线'});
    }
    if (includeActual || !nodeId) columns.push({key: 'actual', label: '现场完工'});
    if (!nodeId && !includeActual) columns.push({key: 'dispatch', label: '派单日期'});
    return {nodeId, includeActual, nodeLabel, columns};
  }
  function dashboardDetailRows(sites, context) {
    const ctx = context || {nodeId: '', includeActual: false, columns: [{key: 'mainStatus', label: '工程主线'}, {key: 'actual', label: '现场完工'}, {key: 'dispatch', label: '派单日期'}]};
    return sites.map(site => {
      const node = ctx.nodeId ? site.nodes?.[ctx.nodeId] : null;
      const nodeStatus = typeof node?.status === 'string' && Object.prototype.hasOwnProperty.call(STATUSES, node.status) ? node.status : 'unknown';
      const cells = ctx.columns.map(column => {
        if (column.key === 'nodeStatus') return `<td>${dashboardDetailBadge(nodeStatus)}</td>`;
        if (column.key === 'nodeDate') return `<td class="number">${nodeStatus === 'done' ? esc(node?.date || '—') : '—'}</td>`;
        if (column.key === 'mainStatus') return `<td>${dashboardDetailBadge(stageSortStatus(site, 'main'))}</td>`;
        if (column.key === 'actual') return `<td class="number">${actualCompleted(site) ? esc(actualCompleted(site)) : '—'}</td>`;
        if (column.key === 'dispatch') return `<td class="number">${esc(site.dispatch_date || '—')}</td>`;
        return '<td>—</td>';
      }).join('');
      const focus = ctx.nodeId ? ` data-focus-node="${esc(ctx.nodeId)}"` : '';
      return `<tr data-site-row="${esc(site.id)}"><td><button type="button" class="record-name" data-action="open-site" data-site="${esc(site.id)}"${focus}>${esc(site.name || '未命名站点')}</button>${site.code?`<span class="record-code">${esc(site.code)}</span>`:''}</td><td class="project-cell">${esc(projectName(site.project_id))}</td>${cells}<td><button type="button" class="text-button" data-action="open-site" data-site="${esc(site.id)}"${focus}>打开</button></td></tr>`;
    }).join('');
  }
  function openDashboardDetail(chartId, projectId = '', nodeId = '', otherIds = '') {
    const chart = dashboardCharts().find(item => item.id === chartId);
    if (!chart) return;
    const otherSet = new Set(String(otherIds || '').split(',').filter(Boolean));
    const sites = dashboardSites(chart).filter(site => otherSet.size ? otherSet.has(site.project_id) : (!projectId || site.project_id === projectId));
    const projectOrder = site => projectName(site.project_id) || '未归属';
    sites.sort((a,b) => projectOrder(a).localeCompare(projectOrder(b),'zh-CN') || String(a.name||'').localeCompare(String(b.name||''),'zh-CN'));
    const chartProjects = chart.filters?.project;
    const filteredProjectLabel = Array.isArray(chartProjects)
      ? (chartProjects.length === 1 ? projectName(chartProjects[0]) : chartProjects.length > 1 ? `${chartProjects.length} 个项目` : '全部项目')
      : (chartProjects && chartProjects !== 'all' ? projectName(chartProjects) : '全部项目');
    const projectLabel = otherSet.size ? `其他 ${otherSet.size} 个项目` : projectId ? projectName(projectId) : filteredProjectLabel;
    const context = dashboardDetailContext(chart);
    const description = context.nodeId
      ? `来自看板图表：${chart.title} / ${context.nodeLabel}筛选 / 当前筛选站点。节点状态与办理日期按「${context.nodeLabel}」显示，未完成为“—”。点击站点继续编辑。`
      : context.includeActual
        ? `来自看板图表：${chart.title} / 现场完工筛选 / 当前筛选站点。日期为该站点实际现场完工日期，未完成为“—”。点击站点继续编辑。`
        : `来自看板图表：${chart.title} / 当前筛选站点。显示工程主线、现场完工和派单日期，点击站点继续编辑。`;
    state.detail = {nodeId: context.nodeId || 'main', project: 'all', mode: 'pending', scope: 'all', keyword: '', siteIds: sites.map(site => site.id), heading: `${chart.title} · ${projectLabel}`, description, chartDetail: context};
    renderDetail();
    $('detail-dialog').showModal();
  }
  function fitDashboardChartScale(card) {
    if(!card)return;
    const body=card.querySelector('.dash-chart-body');if(!body)return;
    const style=getComputedStyle(body);
    const innerW=Math.max(0,body.clientWidth-(parseFloat(style.paddingLeft)||0)-(parseFloat(style.paddingRight)||0));
    const innerH=Math.max(0,body.clientHeight-(parseFloat(style.paddingTop)||0)-(parseFloat(style.paddingBottom)||0));
    const widthScale=innerW/390;
    const heightScale=Math.max(.2,innerH/240);
    const type=card.dataset.chartType||'';
    const scale=type==='number'
      ? Math.max(.72,Math.min(1.4,widthScale*1.08))
      : Math.max(.35,Math.min(2.2,Math.min(widthScale,heightScale)));
    body.style.setProperty('--dash-scale',scale.toFixed(3));
    body.dataset.chartScale=scale.toFixed(3);
  }
  function fitDashboardChartScales() {
    document.querySelectorAll('.dash-chart[data-dashboard-chart]').forEach(fitDashboardChartScale);
  }
  function saveChartLayout(id, patch) {
    const charts=dashboardCharts().map(chart=>chart.id===id?{...chart,...patch}:chart);
    saveDashboardCharts(charts);
  }
  function reorderDashboardChart(sourceId,targetId) {
    if(!sourceId||!targetId||sourceId===targetId)return;
    const charts=dashboardCharts().slice();
    const from=charts.findIndex(chart=>chart.id===sourceId);
    const to=charts.findIndex(chart=>chart.id===targetId);
    if(from<0||to<0)return;
    const [moved]=charts.splice(from,1);charts.splice(to,0,moved);
    saveDashboardCharts(charts);render();
  }
  function dashboardCompactHeight(chart) {
    const rows = Math.max(1, dashboardChartRows(chart).length);
    if (chart.type === 'number') return 280;
    if (chart.type === 'column') return Math.max(380, Math.min(460, 300 + rows * 6));
    const base = chart.type === 'ring' ? 210 : 190;
    return Math.max(300, Math.min(460, base + rows * 34));
  }
  const DASH_HEIGHT_STORE = 'telecom.dashboard.heights.v1';
  function normalizeDashboardHeights() {
    try {
      if (localStorage.getItem(DASH_HEIGHT_STORE) === '1') return;
      const charts = dashboardCharts();
      let changed = false;
      const next = charts.map(chart => {
        if (Number(chart.h) > 520) { changed = true; return {...chart, h: dashboardCompactHeight(chart)}; }
        return chart;
      });
      if (changed) saveDashboardCharts(next);
      localStorage.setItem(DASH_HEIGHT_STORE, '1');
    } catch (_) {}
  }
  function dashboardChartLayout(charts, chart) {
    const index = charts.findIndex(item => item.id === chart.id);
    const custom = charts.filter(item => Number.isFinite(item.x) && Number.isFinite(item.y));
    const minHeight = chart.type === 'column' ? 420 : 260;
    const defaultHeight = chart.type === 'column' ? 420 : chart.type === 'number' ? 280 : 360;
    if (Number.isFinite(chart.x) && Number.isFinite(chart.y)) {
      return {x: Math.max(0, Math.min(11, Number(chart.x))), y: Math.max(0, Number(chart.y)),
        w: Math.max(2, Math.min(12, Number(chart.w) || 4)), h: Math.max(minHeight, Number(chart.h) || defaultHeight)};
    }
    if (custom.length) {
      const bottom = Math.max(...custom.map(item => Number(item.y) + Number(item.h || defaultHeight)));
      return {x: 0, y: bottom + 14, w: 4, h: defaultHeight};
    }
    return {x: (Math.max(0, index) % 3) * 4, y: Math.floor(Math.max(0, index) / 3) * 350, w: 4, h: defaultHeight};
  }
  function dashboardChartCard(chart) {
    const label = chart.metricLabel !== undefined && chart.metricLabel !== '' ? chart.metricLabel : '站点数';
    const layout=dashboardChartLayout(dashboardCharts(),chart);
    const background=dashboardChartBackground(chart);
    const bgStyle=background.color?`--dash-chart-bg:${background.color};background:${background.color};`:'';
    return `<article class="dash-chart" data-dashboard-chart="${esc(chart.id)}" data-chart-type="${esc(chart.type)}" data-chart-x="${layout.x}" data-chart-y="${layout.y}" data-chart-width="${layout.w}" data-chart-height="${layout.h}"${background.color?' data-chart-bg="1"':''} style="left:${(layout.x/12*100).toFixed(4)}%;width:calc(${(layout.w/12*100).toFixed(4)}% - 14px);top:${layout.y}px;height:${layout.h}px;${bgStyle}"><div class="dash-chart-head"><div><h4>${esc(chart.title)}</h4></div>${moreMenu(`<span class="dash-chart-meta">${label?esc(label)+' · ':''}${esc(DASH_TYPES[chart.type])}${(()=>{const f=chart.filters||{};const n=['project','type','company','node','actualMode'].filter(key=>key==='actualMode'?f.actualMode&&f.actualMode!=='all':f[key]&&f[key]!=='all').length;return n?` · ${n} 个筛选`:'';})()}</span><button type="button" class="text-button" data-action="edit-dashboard-chart" data-chart="${esc(chart.id)}">编辑</button><button type="button" class="text-button material-remove" data-action="delete-dashboard-chart" data-chart="${esc(chart.id)}">删除</button>`)}</div><div class="dash-chart-body"><div class="dash-chart-stage">${dashboardChartBody(chart)}</div></div><span class="dash-resize" data-chart-resize="${esc(chart.id)}" title="拖动调整图表大小" role="separator" aria-label="调整图表大小"></span></article>`;
  }
  const DASH_ACTUAL_LABELS = {all: '全部', on: '指定日期', range: '时间段', empty: '空', notempty: '不为空'};
  function dashboardScopedSites() {
    const excluded = dailyExcludedProjectIds();
    return state.sites.filter(site => site.project_id && !excluded.has(site.project_id));
  }
  function dashboardPlaceholderSiteCount() {
    const excluded = dailyExcludedProjectIds();
    return state.sites.filter(site => site.project_id && excluded.has(site.project_id)).length;
  }
  function dashboardKpis() {
    const sites = dashboardScopedSites();
    const total = sites.length;
    const projects = new Set(sites.map(site => site.project_id)).size;
    const metric = (node) => sites.filter(site => (site.nodes?.[node]?.status || 'unknown') !== 'done').length;
    const card = (title, value, unit, foot, percent, kind, action='') => `<article class="kpi-card ${kind}"${action?` data-action="${action}" tabindex="0" role="button" title="点击查看项目列表"`:''}><div class="kpi-head" title="${esc(foot)}"><span>${title}</span><span class="kpi-mark"></span></div><strong class="kpi-value">${formatNumber(value)}<small>${unit}</small></strong><div class="kpi-track"><span style="width:${Math.max(2, Math.min(100, percent))}%"></span></div></article>`;
    return `<section class="dashboard-kpis" aria-label="项目缺口核心指标">${card('未进行数字监理', metric('supervision'), '个站点', `占 ${total} 个有效站点 · ${total ? Math.round(metric('supervision') / total * 100) : 0}%`, total ? metric('supervision') / total * 100 : 0, 'amber')}${card('未验收测试', metric('acceptance'), '个站点', `占 ${total} 个有效站点 · ${total ? Math.round(metric('acceptance') / total * 100) : 0}%`, total ? metric('acceptance') / total * 100 : 0, 'red')}${card('未归档', metric('archive'), '个站点', `占 ${total} 个有效站点 · ${total ? Math.round(metric('archive') / total * 100) : 0}%`, total ? metric('archive') / total * 100 : 0, 'teal')}${card('涉及项目', projects, '个项目', `${total} 个有效站点 · 不含未立项`, 100, 'blue', 'open-project-list')}</section>`;
  }
  function dashboardSlicerChips(filters) {
    const chips = [];
    const labels = (value, name) => {
      if (value === 'all' || value === 'none' || (Array.isArray(value) && !value.length)) return [];
      return (Array.isArray(value) ? value : [value]).map(item => item === 'unassigned' ? '未归属' : (name ? name(item) : item));
    };
    const projectLabels = labels(filters.project, projectName);
    const typeLabels = labels(filters.type);
    const companyLabels = labels(filters.company);
    const summary = (prefix, list) => list.length > 3 ? `${prefix}：${list.length} 项` : `${prefix}：${list.join('、')}`;
    if (projectLabels.length) chips.push(['project', summary('项目', projectLabels)]);
    if (typeLabels.length) chips.push(['type', summary('类型', typeLabels)]);
    if (companyLabels.length) chips.push(['company', summary('施工单位', companyLabels)]);
    if (filters.node !== 'all') chips.push(['node', `节点：${ruleNodeLabel(filters.node)}`]);
    if (filters.node !== 'all' && filters.nodeState !== 'all') chips.push(['nodeState', `节点状态：${filters.nodeState === 'done' ? '已完成' : '未完成'}`]);
    if (filters.actualMode !== 'all') {
      const suffix = filters.actualMode === 'on' && filters.actualDate ? ` ${filters.actualDate}` : filters.actualMode === 'range' ? ` ${filters.actualFrom || '…'} 至 ${filters.actualTo || '…'}` : '';
      chips.push(['actualMode', `现场完工：${DASH_ACTUAL_LABELS[filters.actualMode]}${suffix}`]);
    }
    return chips.length ? `<div class="slicer-chips">${chips.map(([key, label]) => `<button type="button" class="slicer-chip" data-action="remove-dashboard-filter" data-key="${key}">${esc(label)}<span aria-hidden="true">×</span></button>`).join('')}<button type="button" class="text-button" data-action="reset-dashboard-filters">清除全部</button></div>` : '';
  }
  function dashboardMultiFilter({kind,id,label,allLabel,options,selected}) {
    const allSelected = selected === 'all';
    const noneSelected = selected === 'none';
    const values = allSelected ? options.map(option => option.value) : noneSelected ? [] : (Array.isArray(selected) ? selected : [selected]);
    const open = state.multiOpen === kind;
    const trigger = allSelected ? allLabel : noneSelected ? '未选择项目' : `${values.length} 项${label}`;
    return `<div class="multi-filter" data-multi-kind="${kind}"><button type="button" id="${id}-trigger" class="field-select multi-trigger" data-multi-toggle="${kind}" aria-expanded="${open}" aria-haspopup="listbox">${esc(trigger)}<span class="multi-caret">▾</span></button><div class="multi-menu" ${open?'':'hidden'} role="listbox" aria-multiselectable="true"><div class="multi-menu-tools"><button type="button" class="text-button" data-multi-action="all" data-multi-kind="${kind}">全选</button><button type="button" class="text-button" data-multi-action="clear" data-multi-kind="${kind}">清除</button><span>已选 ${values.length} 项</span></div>${options.map(option=>`<label class="multi-option"><input type="checkbox" data-multi-kind="${kind}" data-multi-value="${esc(option.value)}" ${values.includes(option.value)?'checked':''}><span>${esc(option.label)}</span></label>`).join('')}</div><select id="${id}" class="legacy-filter-select" aria-label="${allLabel}" tabindex="-1"><option value="all" ${allSelected||noneSelected?'selected':''}>${allLabel}</option>${options.map(option=>`<option value="${esc(option.value)}" ${!allSelected&&!noneSelected&&values.includes(option.value)?'selected':''}>${esc(option.label)}</option>`).join('')}</select></div>`;
  }
  function dashboardSlicer() {
    const filters = loadDashboardFilters();
    const types = [...new Set(state.sites.map(engineeringType).filter(Boolean))].sort(archiveValueOrder);
    const companies = [...new Set(state.sites.flatMap(site => constructionCompanies(site)))].sort(archiveValueOrder);
    const mode = filters.actualMode;
    return `<section class="panel dashboard-slicer-panel" aria-label="看板全局筛选"><div class="slicer-head"><div class="panel-heading"><h3>全局筛选</h3><span class="panel-subtitle">切片器作用于下方全部图表，点击图卡仍可继续下钻</span></div><button type="button" class="text-button" data-action="reset-dashboard-filters">重置筛选</button></div><div class="slicer-grid"><div class="slicer-field"><span>项目</span>${dashboardMultiFilter({kind:'dash-project',id:'slicer-project',label:'项目',allLabel:'全部项目',options:state.projects.map(project=>({value:project.id,label:project.name})),selected:filters.project})}</div><div class="slicer-field"><span>工程类型</span>${dashboardMultiFilter({kind:'dash-type',id:'slicer-type',label:'类型',allLabel:'全部类型',options:types.map(type=>({value:type,label:type})),selected:filters.type})}</div><div class="slicer-field"><span>施工单位</span>${dashboardMultiFilter({kind:'dash-company',id:'slicer-company',label:'单位',allLabel:'全部单位',options:companies.map(company=>({value:company,label:company})),selected:filters.company})}</div><label class="slicer-field"><span>流程节点</span><select id="slicer-node" class="field-select"><option value="all">全部节点</option>${state.nodes.map(node => `<option value="${esc(node.id)}" ${filters.node === node.id ? 'selected' : ''}>${esc(node.label)}</option>`).join('')}</select></label><label class="slicer-field"><span>节点完成状态</span><select id="slicer-node-state" class="field-select" ${filters.node === 'all' ? 'disabled' : ''}><option value="all" ${filters.nodeState === 'all' ? 'selected' : ''}>全部状态</option><option value="done" ${filters.nodeState === 'done' ? 'selected' : ''}>已完成</option><option value="pending" ${filters.nodeState === 'pending' ? 'selected' : ''}>未完成</option></select></label><label class="slicer-field"><span>现场实际完工</span><select id="slicer-actual-mode" class="field-select"><option value="all" ${mode === 'all' ? 'selected' : ''}>全部</option><option value="on" ${mode === 'on' ? 'selected' : ''}>指定日期</option><option value="range" ${mode === 'range' ? 'selected' : ''}>时间段</option><option value="empty" ${mode === 'empty' ? 'selected' : ''}>空</option><option value="notempty" ${mode === 'notempty' ? 'selected' : ''}>不为空</option></select></label>${mode === 'on' ? `<label class="slicer-field"><span>完工日期</span><input type="date" id="slicer-actual-date" class="field-select" value="${esc(filters.actualDate)}"></label>` : ''}${mode === 'range' ? `<label class="slicer-field"><span>完工起始</span><input type="date" id="slicer-actual-from" class="field-select" value="${esc(filters.actualFrom)}"></label><label class="slicer-field"><span>完工结束</span><input type="date" id="slicer-actual-to" class="field-select" value="${esc(filters.actualTo)}"></label>` : ''}</div>${dashboardSlicerChips(filters)}</section>`;
  }
  function projectOverview(projectId) {
    const project = state.projects.find(item => item.id === projectId);
    if (!project) return null;
    const sites = state.sites.filter(site => site.project_id === projectId);
    const stages = state.nodes.map(node => {
      const done = sites.filter(site => (site.nodes?.[node.id]?.status || 'unknown') === 'done').length;
      const pending = sites.filter(site => ['not_started', 'in_progress'].includes(site.nodes?.[node.id]?.status || 'unknown')).length;
      return {node, done, pending, total: sites.length};
    });
    const gapSites = sites.map(site => {
      const missing = state.nodes.filter(node => (site.nodes?.[node.id]?.status || 'unknown') !== 'done');
      return {site, missing};
    }).filter(item => item.missing.length).sort((a, b) => b.missing.length - a.missing.length || String(a.site.name).localeCompare(String(b.site.name), 'zh-CN'));
    const recent = sites.slice().sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || ''))).slice(0, 5);
    return {project, sites, stages, gapSites, recent,
      dispatchEmpty: sites.filter(site => !String(site.dispatch_date || '').trim()).length,
      actualEmpty: sites.filter(site => !String(site.actual_completed_at || '').trim()).length};
  }
  function openProjectList() {
    const excluded = dailyExcludedProjectIds();
    const projects = state.projects.filter(project => !excluded.has(project.id)).map(project => ({project, sites: state.sites.filter(site => site.project_id === project.id)})).filter(item => item.sites.length);
    $('project-list-body').innerHTML = projects.length ? `<div class="project-list-grid">${projects.map(({project, sites}) => `<button type="button" class="project-list-card" data-action="open-project-detail" data-project="${esc(project.id)}"><strong>${esc(project.name)}</strong><span>${sites.length} 个站点</span><small>${sites.filter(site => !(String(site.actual_completed_at || '').trim())).length} 个未填完工</small></button>`).join('')}</div>` : '<p class="muted">当前没有项目。</p>';
    $('project-list-dialog').showModal();
  }
  function openProjectDetail(projectId) {
    if ($('project-list-dialog')?.open) $('project-list-dialog').close();
    const data = projectOverview(projectId);
    if (!data) { toast('项目不存在或已删除', true); return; }
    $('project-detail-title').textContent = data.project.name;
    const stageRows = data.stages.map(({node, done, pending, total}) => {
      const percent = total ? Math.round(done / total * 100) : 0;
      return `<div class="project-stage-row"><span>${esc(node.label)}</span><div class="project-stage-track"><i style="width:${percent}%"></i></div><strong class="number">${done}/${total}</strong><small>${pending ? `未完成 ${pending}` : '全部完成'}</small></div>`;
    }).join('');
    const gapRows = data.gapSites.slice(0, 10).map(({site, missing}) => `<tr><td><button type="button" class="record-name" data-action="open-project-site" data-project="${esc(projectId)}" data-site="${esc(site.id)}">${esc(site.name)}</button><span class="record-code">${esc(site.code || '无来源编码')}</span></td><td>${missing.slice(0, 3).map(node => `<span class="badge pending">${esc(node.label)}</span>`).join(' ')}${missing.length > 3 ? ` +${missing.length - 3}` : ''}</td><td class="number">${missing.length}</td></tr>`).join('');
    const recentRows = data.recent.map(site => `<li><button type="button" class="text-button" data-action="open-project-site" data-project="${esc(projectId)}" data-site="${esc(site.id)}">${esc(site.name)}</button><span>${esc(String(site.updated_at || '').slice(0, 10))}</span></li>`).join('');
    $('project-detail-body').innerHTML = `<div class="project-overview-summary"><span><strong class="number">${data.sites.length}</strong> 个站点</span><span><strong class="number">${data.gapSites.length}</strong> 个有缺口</span><span><strong class="number">${data.dispatchEmpty}</strong> 缺派单</span><span><strong class="number">${data.actualEmpty}</strong> 缺现场完工</span></div><section class="project-overview-section"><h3>阶段完成情况</h3><div class="project-stage-list">${stageRows}</div></section><section class="project-overview-section"><div class="project-overview-heading"><h3>缺口站点</h3><span>按未完成环节数排序</span></div>${gapRows ? `<div class="table-wrap"><table class="ledger-table project-gap-table"><thead><tr><th>站点</th><th>未完成环节</th><th>缺口数</th></tr></thead><tbody>${gapRows}</tbody></table></div>` : '<p class="muted">该项目所有站点均已完成。</p>'}</section><section class="project-overview-section"><h3>最近更新</h3><ul class="project-recent-list">${recentRows || '<li class="muted">暂无更新记录</li>'}</ul></section>`;
    $('project-detail-dialog').showModal();
  }
  function usageDateRange() {
    const from = state.usageFrom || '';
    const to = state.usageTo || '';
    return from && to && from > to ? {from: to, to} : {from, to};
  }
  function usageSiteName(site) { return site?.name || '未命名站点'; }
  const DESIGN_PAGE_LABELS = {not_started:'待发起',in_progress:'办理中',done:'已完成'};
  function designChangeSites() {
    return state.sites.filter(site => (site.design_change_status || 'na') !== 'na').sort((a,b)=>String(a.design_change_date||'').localeCompare(String(b.design_change_date||'')) || String(a.name||'').localeCompare(String(b.name||''),'zh-CN'));
  }
  function designVarianceSummary(site) {
    const rows = siteModelChecks(site);
    if (!rows.length) return '<span class="design-variance-none">—</span>';
    const title = rows.map(row => `${row.material_name || '物料'}：申领 ${row.plannedSpec || '无'} ${formatUsageNumber(row.planned)}，实际 ${row.actualSpec || '无'} ${formatUsageNumber(row.actual)}，${row.status}`).join('\n');
    const items = rows.slice(0, 3).map(row => `<li title="${esc(title)}"><span class="design-model-name">${esc(row.material_name || '物料')}</span><span class="design-model-verdict ${row.status === '型号不一致' || row.status === '无申领' ? 'is-model' : ''}">${esc(row.status)}</span><span class="design-model-specs">申 ${esc(row.plannedSpec || '—')} · 实 ${esc(row.actualSpec || '—')}</span></li>`).join('');
    return `<div class="design-model-check" title="${esc(title)}"><span class="design-variance-badge">${rows.length} 项待核对</span><ul>${items}</ul>${rows.length > 3 ? `<span class="design-model-more">+${rows.length - 3} 项</span>` : ''}</div>`;
  }
  function renderDesignChanges() {
    if (state.materialDocs === null && !state.materialDocsLoading) {
      void refreshMaterialDocs().then(() => { if (state.view === 'design') render(); });
    }
    const all = designChangeSites();
    const active = all.filter(site => (site.design_change_status || '') !== 'done');
    const statusCount = key => all.filter(site => (site.design_change_status || 'not_started') === key).length;
    const keyword = String(state.designKeyword || '').trim().toLocaleLowerCase();
    const filtered = all.filter(site => {
      const status = site.design_change_status || 'not_started';
      if (state.designFilter === 'active' && status === 'done') return false;
      if (!['active','all','not_started','in_progress','done'].includes(state.designFilter)) return true;
      if (['not_started','in_progress','done'].includes(state.designFilter) && status !== state.designFilter) return false;
      if (keyword && ![site.name, projectName(site.project_id), engineeringType(site), site.design_change_note].join(' ').toLocaleLowerCase().includes(keyword)) return false;
      return true;
    });
    const rows = filtered.map(site => {
      const status = site.design_change_status || 'not_started';
      const ticket = site.design_ticket || {};
      const overdue = ticket.due_date && status !== 'done' && ticket.due_date < today();
      return `<tr data-design-site="${esc(site.id)}" class="${overdue?'is-overdue':''}"><td class="design-site-cell"><button type="button" class="record-name" title="${esc(site.name || '')}" data-action="open-site" data-site="${esc(site.id)}">${esc(siteLabel(site.name) || '未命名站点')}</button></td><td class="project-cell design-project-cell" title="${esc(projectName(site.project_id))}">${esc(shortProject(projectName(site.project_id)))}</td><td>${esc(engineeringType(site) || '未填写')}</td><td><select class="field-select design-status-select" data-design-page-status="${esc(site.id)}" aria-label="设计变更状态">${Object.entries(DESIGN_PAGE_LABELS).map(([key,label]) => `<option value="${key}" ${status===key?'selected':''}>${label}</option>`).join('')}</select></td><td><input type="date" class="field-select design-date-input" data-design-page-date="${esc(site.id)}" value="${esc(site.design_change_date || '')}" aria-label="设计变更日期"></td><td><input type="text" class="field-select design-note-input" data-design-page-note="${esc(site.id)}" value="${esc(site.design_change_note || '')}" maxlength="2000" placeholder="补充变更说明" aria-label="设计变更说明"></td><td><input type="text" class="field-select design-ticket-input" data-design-page-owner="${esc(site.id)}" value="${esc(ticket.owner || '')}" maxlength="100" title="负责人" aria-label="设计变更负责人"></td><td><button type="button" class="text-button" data-action="open-site" data-site="${esc(site.id)}">打开档案</button></td></tr>`;
    }).join('');
    const chip = (key,label,count) => `<button type="button" class="design-filter-chip ${state.designFilter===key?'is-active':''}" data-action="design-filter" data-filter="${key}">${label}<strong class="number">${count}</strong></button>`;
    return pageHeader('09','设计变更','实际用料与申领不一致时，从站点抽屉标记后自动汇总到这里；统一更新状态、日期、说明、负责人、时限与费用。',`<label class="search-box design-search">${icon('search')}<input id="design-keyword" type="search" value="${esc(state.designKeyword)}" placeholder="搜索站点、项目、说明…" aria-label="搜索设计变更"></label>`+moreMenu(`<button type="button" class="button secondary" data-action="design-refresh">刷新</button>`))+
      `<section class="panel design-page"><div class="design-stats" hidden><button type="button" class="design-stat ${state.designFilter==='active'?'is-active':''}" data-action="design-filter" data-filter="active"><span>待处理合计</span><strong>${active.length}</strong><small>待发起 + 办理中</small></button><button type="button" class="design-stat ${state.designFilter==='not_started'?'is-active':''}" data-action="design-filter" data-filter="not_started"><span>待发起</span><strong>${statusCount('not_started')}</strong><small>已标记，尚未提交</small></button><button type="button" class="design-stat ${state.designFilter==='in_progress'?'is-active':''}" data-action="design-filter" data-filter="in_progress"><span>办理中</span><strong>${statusCount('in_progress')}</strong><small>设计变更正在处理</small></button><button type="button" class="design-stat ${state.designFilter==='done'?'is-active':''}" data-action="design-filter" data-filter="done"><span>已完成</span><strong>${statusCount('done')}</strong><small>变更闭环</small></button></div><div class="design-toolbar"><div class="design-filter-chips tabs">${chip('active','待处理',active.length)}${chip('all','全部',all.length)}${chip('not_started','待发起',statusCount('not_started'))}${chip('in_progress','办理中',statusCount('in_progress'))}${chip('done','已完成',statusCount('done'))}${helpTip(`共 ${filtered.length} 条，每站一条。状态与说明修改即时保存。在站点的「实际用料」中标记需设计变更。`)}</div></div>${rows?`<div class="table-wrap design-table-wrap"><table class="ledger-table design-table"><thead><tr><th data-col="site">站点<span class="site-col-resize" data-col="site" role="separator" aria-orientation="vertical" aria-label="调整站点列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="project">项目归属<span class="site-col-resize" data-col="project" role="separator" aria-orientation="vertical" aria-label="调整项目归属列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="type">工程类型<span class="site-col-resize" data-col="type" role="separator" aria-orientation="vertical" aria-label="调整工程类型列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="status">变更状态<span class="site-col-resize" data-col="status" role="separator" aria-orientation="vertical" aria-label="调整变更状态列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="date">变更日期<span class="site-col-resize" data-col="date" role="separator" aria-orientation="vertical" aria-label="调整变更日期列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="note">变更说明<span class="site-col-resize" data-col="note" role="separator" aria-orientation="vertical" aria-label="调整变更说明列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="owner">负责人<span class="site-col-resize" data-col="owner" role="separator" aria-orientation="vertical" aria-label="调整负责人列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`:empty(state.designFilter==='active'?'当前没有待处理的设计变更':'没有符合条件的设计变更','')}</section>`;
  }
  function usageProjectOptions() {
    const options = state.projects.map(project => ({value:project.id,label:project.name}));
    if (state.sites.some(site => !site.project_id)) options.push({value:'unassigned',label:'未归属'});
    return options;
  }
  function usageProjectFilter() {
    const options = usageProjectOptions();
    const selected = state.usageProjects;
    const allSelected = selected === 'all';
    const noneSelected = selected === 'none';
    const values = allSelected ? options.map(option => option.value) : noneSelected ? [] : (Array.isArray(selected) ? selected : [selected]);
    const open = state.multiOpen === 'usage-project';
    const trigger = allSelected ? '全部项目' : noneSelected ? '未选择项目' : `${values.length} 个项目`;
    return `<div class="multi-filter" data-multi-kind="usage-project"><button type="button" id="usage-project-trigger" class="field-select multi-trigger" data-multi-toggle="usage-project" aria-expanded="${open}" aria-haspopup="listbox">${esc(trigger)}<span class="multi-caret">▾</span></button><div class="multi-menu" ${open?'':'hidden'} role="listbox" aria-multiselectable="true"><div class="multi-menu-tools"><button type="button" class="text-button" data-multi-action="all" data-multi-kind="usage-project">全选</button><button type="button" class="text-button" data-multi-action="clear" data-multi-kind="usage-project">清除</button><span>已选 ${values.length} 项</span></div>${options.map(option=>`<label class="multi-option"><input type="checkbox" data-multi-kind="usage-project" data-multi-value="${esc(option.value)}" ${values.includes(option.value)?'checked':''}><span>${esc(option.label)}</span></label>`).join('')}</div></div>`;
  }
  function usageProjectMatches(site) {
    const selected = state.usageProjects;
    if (selected === 'all') return true;
    if (selected === 'none') return false;
    const values = Array.isArray(selected) ? selected : [selected];
    return values.includes(site.project_id || 'unassigned');
  }
  function usageReportRecords() {
    const range = usageDateRange();
    const keyword = String(state.usageMaterial || '').trim().toLocaleLowerCase();
    const docsReady = state.materialDocs !== null;
    const records = [];
    const varianceCache = new Map();
    for (const site of state.sites) {
      if (state.usageScope === 'project' && !site.project_id) continue;
      if (state.usageScope === 'unassigned' && site.project_id) continue;
      if (!usageProjectMatches(site)) continue;
      let siteVariances = varianceCache.get(site.id);
      if (!siteVariances) { siteVariances = docsReady ? siteUsageVariance(site) : []; varianceCache.set(site.id, siteVariances); }
      for (const usage of (site.material_usages || [])) {
        if (range.from && usage.usage_date < range.from) continue;
        if (range.to && usage.usage_date > range.to) continue;
        const haystack = [usage.material_name, usage.spec, usage.unit, site.name, projectName(site.project_id)].join(' ').toLocaleLowerCase();
        if (keyword && !haystack.includes(keyword)) continue;
        const key = materialUsageKey(usage);
        const variance = siteVariances.find(row => materialUsageKey(row) === key) || null;
        if (state.usageVarianceOnly && !variance) continue;
        records.push({...usage, site, variance});
      }
    }
    return {range, records};
  }
  function usageVarianceText(variance) {
    if (!variance) return '';
    return `${variance.reason} ${variance.diff > 0 ? '+' : ''}${formatUsageNumber(variance.diff)}`;
  }
  function exportUsageCSV() {
    const {records} = usageReportRecords();
    if (!records.length) { toast('当前范围没有可导出的用料', true); return; }
    const cell = value => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const header = ['使用日期','站点名称','站点编码','项目归属','工程类型','物料名称','规格','单位','实际数量','状态','差异','备注'];
    const lines = records.slice().sort((a,b)=>String(b.usage_date).localeCompare(String(a.usage_date)) || String(a.site.name).localeCompare(String(b.site.name),'zh-CN')).map(item => [item.usage_date,item.site.name||'',item.site.code||'',projectName(item.site.project_id),engineeringType(item.site),item.material_name||'',item.spec||'',item.unit||'',formatUsageNumber(item.quantity),item.status==='confirmed'?'已确认':'草稿',usageVarianceText(item.variance),item.note||''].map(cell).join(','));
    const blob = new Blob(['\uFEFF' + [header.map(cell).join(','), ...lines].join('\r\n')], {type:'text/csv;charset=utf-8'});
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = `实际用料明细_${today()}.csv`; document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已导出 ${records.length} 条实际用料明细`);
  }
  function renderUsageReport() {
    if (state.materialDocs === null && !state.materialDocsLoading) void loadReminderMaterials();
    const {range, records} = usageReportRecords();
    const groups = new Map();
    for (const usage of records) {
      const key = [usage.usage_date, usage.material_name, usage.spec, usage.unit].join('\u0001');
      const group = groups.get(key) || {date: usage.usage_date, material_name: usage.material_name, spec: usage.spec, unit: usage.unit, total: 0, sites: new Map(), varianceSites: new Map()};
      group.total += Number.parseFloat(usage.quantity || 0) || 0;
      const current = group.sites.get(usage.site.id) || {site: usage.site, quantity: 0, variance: null};
      current.quantity += Number.parseFloat(usage.quantity || 0) || 0;
      if (usage.variance) { current.variance = usage.variance; group.varianceSites.set(usage.site.id, {site: usage.site, variance: usage.variance}); }
      group.sites.set(usage.site.id, current);
      groups.set(key, group);
    }
    const rows = [...groups.values()].sort((a, b) => b.date.localeCompare(a.date) || a.material_name.localeCompare(b.material_name, 'zh-CN') || a.spec.localeCompare(b.spec, 'zh-CN'));
    const projectSites = new Set(records.filter(item => item.site.project_id).map(item => item.site.id));
    const unassignedSites = new Set(records.filter(item => !item.site.project_id).map(item => item.site.id));
    const varianceSites = new Set(records.filter(item => item.variance).map(item => item.site.id));
    const dayCount = new Set(records.map(item => item.usage_date)).size;
    const totalByDay = [...new Set(records.map(item => item.usage_date))].sort().reverse().map(day => `<button type="button" class="usage-day-chip" data-action="usage-day" data-day="${day}" title="${esc(day)}">${esc(displayDay(day))} · ${records.filter(item => item.usage_date === day).length} 条</button>`).join('');
    const shared = commonProject(records.map(item=>item.site));
    // 不改变规格分组键。只有同一系列的规格才在列头共用前缀。
    const series=rows.filter(row=>row.material_name==='光缆')
      .map(row=>/^(G\.\d+[A-Z]*\|[A-Z]+)\|.+$/.exec(row.spec)?.[1]);
    const prefix=series.length>1 && new Set(series).size===1 ? series[0] : '';

    const detailRows = rows.map(group => {
      const varianceTitle = [...group.varianceSites.values()].map(item => `${usageSiteName(item.site)}：${usageVarianceText(item.variance)}`).join('\n');
      const multiple = group.sites.size>1;
      const siteItems = [...group.sites.values()].map(item => {
        const {site,quantity,variance}=item;
        const full = [usageSiteName(site),projectName(site.project_id)].join(' · ');
        const diff = variance ? `<span class="usage-variance-flag" title="申领 ${formatUsageNumber(variance.planned)}，实际 ${formatUsageNumber(variance.actual)}，${esc(usageVarianceText(variance))}">${variance.diff>0?'+':''}${formatUsageNumber(variance.diff)}</span>` : '';
        return `<li><button type="button" class="text-button" title="${esc(full)}" data-action="usage-site" data-site="${esc(item.site.id)}">${esc(siteLabel(usageSiteName(site),12))}</button>${diff}${multiple?`<span>${formatNumber(quantity)} ${esc(group.unit)}</span>`:''}</li>`;
      });
      const sites=`<div class="usage-sites"><ul>${siteItems[0]}</ul></div>`+
        (multiple?`<details class="usage-more"><summary>另 ${siteItems.length-1} 站</summary><div class="usage-sites"><ul>${siteItems.slice(1).join('')}</ul></div></details>`:'');
      const spec=prefix && group.material_name==='光缆' && group.spec?.startsWith(prefix+'|') ? group.spec.slice(prefix.length+1) : group.spec;
      const varianceCell = group.varianceSites.size ? `<span class="usage-variance-flag" title="${esc(varianceTitle)}">${group.varianceSites.size}</span>` : '';
      const date=displayDay(group.date);
      return `<tr><td class="number" title="${esc(group.date)}">${esc(date)}</td><td><strong>${esc(group.material_name)}</strong></td><td title="${esc(group.spec)}">${esc(spec||'')}</td><td>${esc(group.unit)}</td><td class="number">${formatNumber(group.total)}</td><td>${varianceCell}</td><td>${group.sites.size}</td><td>${sites}</td></tr>`;
    }).join('');
    return pageHeader('08','用料日报','按使用日期统计各站点实际用料；数量按“名称 + 规格 + 单位”分组，支持未立项站点。',moreMenu(`<button type="button" class="button secondary" data-action="export-usage">${icon('download')}导出用料明细 CSV</button>`)+newSiteButton())+
      `<section class="panel usage-report-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>实际用料汇总</h3>${countLabel(records.length)}${helpTip(`在站点的「实际用料」中登记。按使用日期统计，基准 ${today()}。按名称、规格、单位分组。差异列是站点数，站名后是差额，悬停看依据。拖动表头调宽，双击恢复。`)}${shared?projectText(shared):''}</div></div><div class="toolbar usage-toolbar"><label class="ledger-filter-field"><span>开始日期</span><input type="date" id="usage-from" class="field-select" value="${esc(range.from)}"></label><label class="ledger-filter-field"><span>结束日期</span><input type="date" id="usage-to" class="field-select" value="${esc(range.to)}"></label><label class="ledger-filter-field"><span>范围</span><select id="usage-scope" class="field-select"><option value="all" ${state.usageScope==='all'?'selected':''}>全部站点</option><option value="project" ${state.usageScope==='project'?'selected':''}>仅立项站点</option><option value="unassigned" ${state.usageScope==='unassigned'?'selected':''}>仅未立项站点</option></select></label><div class="ledger-filter-field"><span>项目</span>${usageProjectFilter()}</div><label class="ledger-filter-field"><span>物料/站点</span><input type="search" id="usage-material" class="field-select" value="${esc(state.usageMaterial)}" placeholder="名称、规格、站点"></label><div class="usage-range-actions tabs"><button type="button" class="text-button" data-action="usage-range" data-days="0">今天</button><button type="button" class="text-button" data-action="usage-range" data-days="7">近7天</button><button type="button" class="text-button" data-action="usage-range" data-days="30">近30天</button><button type="button" class="text-button" data-action="usage-reset">重置筛选</button><label class="usage-variance-toggle" title="只显示该物料存在申领差异的记录"><input type="checkbox" id="usage-variance-only" ${state.usageVarianceOnly?'checked':''}>仅看差异</label></div></div><details class="usage-details"><summary>用料统计与按日筛选</summary><div class="usage-summary-strip"><span><strong class="number">${records.length}</strong> 条用料</span><span><strong class="number">${dayCount}</strong> 天</span><span><strong class="number">${rows.length}</strong> 种物料</span><span><strong class="number">${varianceSites.size}</strong> 个差异站点</span><span><strong class="number">${projectSites.size}</strong> 个立项站点</span><span><strong class="number">${unassignedSites.size}</strong> 个未立项站点</span></div>${totalByDay?`<div class="usage-days">${totalByDay}</div>`:''}</details>${rows.length?`<div class="table-wrap"><table class="ledger-table usage-table"><thead><tr><th data-col="date">使用日期<span class="site-col-resize" data-col="date" role="separator" aria-orientation="vertical" aria-label="调整使用日期列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="material">物料名称<span class="site-col-resize" data-col="material" role="separator" aria-orientation="vertical" aria-label="调整物料名称列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="spec">规格${prefix?`<span class="usage-series" title="光缆：${esc(prefix)}，悬停各行查看完整规格">光缆 ${esc(prefix)}</span>`:''}<span class="site-col-resize" data-col="spec" role="separator" aria-orientation="vertical" aria-label="调整规格列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="unit">单位<span class="site-col-resize" data-col="unit" role="separator" aria-orientation="vertical" aria-label="调整单位列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="quantity">实际数量<span class="site-col-resize" data-col="quantity" role="separator" aria-orientation="vertical" aria-label="调整实际数量列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="variance">差异<span class="site-col-resize" data-col="variance" role="separator" aria-orientation="vertical" aria-label="调整差异列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="sites">涉及站点<span class="site-col-resize" data-col="sites" role="separator" aria-orientation="vertical" aria-label="调整涉及站点列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th><th data-col="detail">站点明细<span class="site-col-resize" data-col="detail" role="separator" aria-orientation="vertical" aria-label="调整站点明细列宽" tabindex="0" title="拖动调整列宽，双击恢复默认"></span></th></tr></thead><tbody>${detailRows}</tbody></table></div>`:empty('当前范围没有实际用料','')}</section>`;
  }
  function renderDashboard() {
    normalizeDashboardHeights();
    const charts = dashboardCharts();
    const excludedCount = dashboardPlaceholderSiteCount();
    const scopeNote = excludedCount ? `统计不含“未立项”占位项目的 ${dailyAssignedSiteCount()} 个有效站点（已排除 ${excludedCount} 个）` : '统计全部有项目归属的有效站点';
    return pageHeader('07', '可视化看板', `每个图表独立筛选；${scopeNote}。点击图形查看对应站点明细。`, `<button type="button" class="button primary" data-action="new-dashboard-chart">${icon('plus')}新增图表</button>`+moreMenu(`<button type="button" class="text-button" data-action="compact-dashboard" title="按内容收紧图表高度">收紧高度</button><button type="button" class="text-button" data-action="reset-dashboard">恢复默认图表</button>`)) +
      dashboardKpis() +
      `<section class="panel dashboard-panel" aria-label="项目缺口可视化看板"><div class="panel-titlebar"><div class="panel-heading"><h3>项目缺口看板</h3>${countLabel(charts.length)}</div><span class="panel-subtitle">仅统计有效站点（排除“未立项”占位项目与未归属）；项目该项全部完成时不展示 · 拖动标题栏自由摆放</span></div><div class="dashboard-grid" style="min-height:${Math.max(420,...charts.map(chart=>{const l=dashboardChartLayout(charts,chart);return l.y+l.h+28}))}px">${charts.map(dashboardChartCard).join('')}</div></section>`;
  }
  function syncDashboardTypeSettings() {
    const type = $('dash-type').value;
    const show = (id, visible) => { const field = $(id); if (field) field.hidden = !visible; };
    show('dash-show-values-field', type === 'bar' || type === 'column');
    show('dash-show-legend-field', type === 'ring');
    show('dash-center-total-field', type === 'ring');
    const options = $('dash-chart-options'); if (options) options.hidden = type === 'number';
  }
  function dashboardPreviewSites() {
    if (!$('dashboard-chart-dialog')?.open) return dashboardScopedSites();
    const local = {
      project:readDashboardProjectFilter(), type:readChartMulti('type'), company:readChartMulti('company'),
      node:$('dash-node').value || 'all', nodeState:$('dash-node').value === 'all' ? 'all' : ($('dash-node-state').value || 'all'),
      actualMode:$('dash-actual-mode').value || 'all', actualDate:$('dash-actual-date').value,
      actualFrom:$('dash-actual-from').value, actualTo:$('dash-actual-to').value,
    };
    const excluded = dailyExcludedProjectIds();
    const includePlaceholder = dashboardProjectAllowsPlaceholder(local.project);
    return state.sites.filter(site => site.project_id && (includePlaceholder || !excluded.has(site.project_id)) && dashSiteMatches(site, local));
  }
  function updateDashboardChartPreview() {
    const card = $('dash-preview'); if (!card) return;
    const background = DASH_BACKGROUNDS[$('dash-background').value] || DASH_BACKGROUNDS.default;
    card.style.background = background.color || '';
    if (background.color) { card.dataset.chartBg='1'; card.style.setProperty('--dash-chart-bg',background.color); }
    else { delete card.dataset.chartBg; card.style.removeProperty('--dash-chart-bg'); }
    const previewSites = dashboardPreviewSites();
    const title = $('dash-title').value.trim() || '图表标题';
    const type = $('dash-type').value;
    const metric = $('dash-metric-label').value.trim() || '当前筛选站点';
    if (type === 'number') {
      card.innerHTML = `<div class="chart-preview-number"><strong>${formatNumber(previewSites.length)}</strong><span>${esc(title)}</span><small>${esc(metric)}</small></div>`;
    } else if (type === 'bar') {
      const rows = [72,54,38,26,16].map((width,index) => `<div class="chart-preview-bar"><i style="width:${width}%"></i><span>项目 ${index+1}</span></div>`).join('');
      card.innerHTML = `<strong class="chart-preview-title">${esc(title)}</strong><div class="chart-preview-bars">${rows}</div><small>${esc(metric)}</small>`;
    } else if (type === 'column') {
      const rows = [72,54,38,26,16].map((height,index) => `<span class="chart-preview-column"><i style="height:${height}%"></i><small>${index+1}</small></span>`).join('');
      card.innerHTML = `<strong class="chart-preview-title">${esc(title)}</strong><div class="chart-preview-columns">${rows}</div><small>${esc(metric)}</small>`;
    } else {
      card.innerHTML = `<strong class="chart-preview-title">${esc(title)}</strong><div class="chart-preview-ring"><div><strong>${formatNumber(previewSites.length)}</strong><span>站点</span></div></div><small>${esc(metric)}</small>`;
    }
  }
  function dashboardProjectSelection(selected) {
    const projects = dashboardProjectOptions();
    const real = projects.filter(project => !dailyExcludedProjectIds().has(project.id));
    const ids = selected === 'all' ? real.map(project => project.id) : Array.isArray(selected) ? selected : selected ? [selected] : [];
    return ids.filter(id => projects.some(project => project.id === id));
  }
  function setDashboardProjectOptions(selected) {
    const projects = dashboardProjectOptions();
    const placeholder = dashboardPlaceholderProjectId();
    const real = projects.filter(project => !dailyExcludedProjectIds().has(project.id));
    const selectedIds = dashboardProjectSelection(selected);
    const all = !dashboardProjectAllowsPlaceholder(selectedIds) && selectedIds.length === real.length;
    $('dash-project-options').innerHTML = projects.map(project => `<label class="chart-project-option${dailyExcludedProjectIds().has(project.id) ? ' is-placeholder-project' : ''}"><input type="checkbox" data-dash-project-option value="${esc(project.id)}" ${(all ? project.id !== placeholder : selectedIds.includes(project.id)) ? 'checked' : ''}><span>${esc(project.name)}</span>${dailyExcludedProjectIds().has(project.id) ? '<small>单独统计</small>' : ''}</label>`).join('');
    $('dash-project-trigger').innerHTML = `${all ? '全部项目（不含未立项）' : selectedIds.length ? `${selectedIds.length} 个项目` : '未选择项目'}<span class="multi-caret">▾</span>`;
    $('dash-project-count').textContent = `已选 ${all ? real.length : selectedIds.length} / ${projects.length}`;
  }
  function readDashboardProjectFilter() {
    const projects = dashboardProjectOptions();
    const real = projects.filter(project => !dailyExcludedProjectIds().has(project.id));
    const ids = [...document.querySelectorAll('#dash-project-options input[data-dash-project-option]:checked')].map(input => input.value);
    if (dashboardProjectAllowsPlaceholder(ids)) return ids;
    return ids.length === real.length ? 'all' : ids;
  }
  function syncDashboardProjectTrigger() {
    const projects = dashboardProjectOptions();
    const real = projects.filter(project => !dailyExcludedProjectIds().has(project.id));
    const ids = [...document.querySelectorAll('#dash-project-options input[data-dash-project-option]:checked')].map(input => input.value);
    const all = !dashboardProjectAllowsPlaceholder(ids) && ids.length === real.length;
    $('dash-project-trigger').innerHTML = `${all ? '全部项目（不含未立项）' : ids.length ? `${ids.length} 个项目` : '未选择项目'}<span class="multi-caret">▾</span>`;
    $('dash-project-count').textContent = `已选 ${ids.length} / ${projects.length}`;
  }
  function chartMultiChoices(kind) {
    if (kind === 'type') return [...new Set(state.sites.map(engineeringType).filter(Boolean))].sort(archiveValueOrder);
    return [...new Set(state.sites.flatMap(site => constructionCompanies(site)).filter(Boolean))].sort(archiveValueOrder);
  }
  function setChartMultiOptions(kind, selected) {
    const choices = chartMultiChoices(kind);
    const selectedIds = selected === 'all' ? choices : Array.isArray(selected) ? selected : selected ? [selected] : [];
    const all = selectedIds.length === choices.length;
    $('dash-' + kind + '-options').innerHTML = choices.map(value => `<label class="chart-project-option chart-multi-option"><input type="checkbox" data-chart-multi-option="${kind}" value="${esc(value)}" ${all || selectedIds.includes(value) ? 'checked' : ''}><span>${esc(value)}</span></label>`).join('');
    syncChartMultiLabel(kind);
  }
  function syncChartMultiLabel(kind) {
    const choices = chartMultiChoices(kind);
    const checked = [...document.querySelectorAll(`#dash-${kind}-options input[data-chart-multi-option]:checked`)].map(input => input.value);
    const label = kind === 'type' ? '类型' : '单位';
    $('dash-' + kind + '-trigger').innerHTML = `${checked.length === choices.length ? `全部${label}` : checked.length ? `${checked.length} 个${label}` : '未选择'}<span class="multi-caret">▾</span>`;
    $('dash-' + kind + '-count').textContent = `已选 ${checked.length} / ${choices.length}`;
  }
  function readChartMulti(kind) {
    const choices = chartMultiChoices(kind);
    const checked = [...document.querySelectorAll(`#dash-${kind}-options input[data-chart-multi-option]:checked`)].map(input => input.value);
    return checked.length === choices.length ? 'all' : checked;
  }
  function openDashboardChart(id = null) {
    const dialog = $('dashboard-chart-dialog'); if (!dialog) return;
    const chart = id ? dashboardCharts().find(item => item.id === id) : null;
    state.dashboardEditing = chart ? chart.id : null;
    $('dash-title').value = chart ? chart.title : '';
    $('dash-metric-label').value = chart ? (chart.metricLabel !== undefined ? chart.metricLabel : '') : '';
    $('dash-type').value = chart ? chart.type : 'ring';
    const chartOptions = dashboardChartOptions(chart || {});
    $('dash-sort').value = chartOptions.sort; $('dash-palette').value = chartOptions.palette;
    $('dash-background').value = chartOptions.background;
    $('dash-topn').value = String(chartOptions.topN ?? 8);
    $('dash-show-values').checked = chartOptions.showValues; $('dash-show-legend').checked = chartOptions.showLegend; $('dash-center-total').checked = chartOptions.centerTotal;
    syncDashboardTypeSettings();
    const filters = {...DASH_FILTER_DEFAULTS, ...(chart?.filters || {})};
    const types = [...new Set(state.sites.map(engineeringType).filter(Boolean))].sort(archiveValueOrder);
    const companies = [...new Set(state.sites.flatMap(site => constructionCompanies(site)))].sort(archiveValueOrder);
    $('dash-node').innerHTML = '<option value="all">全部流程节点</option>' + state.nodes.map(node => `<option value="${esc(node.id)}">${esc(node.label)}</option>`).join('');
    setDashboardProjectOptions(filters.project);
    setChartMultiOptions('type', filters.type);
    setChartMultiOptions('company', filters.company);
    $('dash-node').value = filters.node;
    $('dash-node-state').value = filters.nodeState;
    $('dash-actual-mode').value = filters.actualMode;
    $('dash-actual-date').value = filters.actualDate;
    $('dash-actual-from').value = filters.actualFrom;
    $('dash-actual-to').value = filters.actualTo;
    syncDashboardFilterInputs();
    updateDashboardChartPreview();
    $('dash-result').hidden = true;
    $('dashboard-chart-title').textContent = chart ? '编辑图表' : '新增图表';
    dialog.showModal();
  }
  function syncDashboardFilterInputs() {
    const mode = $('dash-actual-mode').value;
    const toggleField = (id, show) => {
      const input = $(id); if (!input) return;
      input.hidden = !show;
      const field = input.closest('.form-field'); if (field) field.hidden = !show;
    };
    toggleField('dash-actual-date', mode === 'on');
    toggleField('dash-actual-from', mode === 'range');
    toggleField('dash-actual-to', mode === 'range');
    $('dash-actual-range-sep').hidden = mode !== 'range';
    $('dash-node-state').disabled = $('dash-node').value === 'all';
  }
  function saveDashboardChart() {
    const title = $('dash-title').value.trim();
    const metricLabel = $('dash-metric-label').value.trim();
    const type = $('dash-type').value;
    const chartOptions = {sort:$('dash-sort').value,palette:$('dash-palette').value,background:$('dash-background').value,topN:Number($('dash-topn').value),showValues:$('dash-show-values').checked,showLegend:$('dash-show-legend').checked,centerTotal:$('dash-center-total').checked};
    if (!title) { $('dash-result').hidden = false; $('dash-result').textContent = '请填写图表标题'; return; }
    const filters = {
      project: readDashboardProjectFilter(), type: readChartMulti('type'),
      company: readChartMulti('company'), node: $('dash-node').value || 'all',
      nodeState: $('dash-node').value === 'all' ? 'all' : ($('dash-node-state').value || 'all'),
      actualMode: $('dash-actual-mode').value || 'all', actualDate: $('dash-actual-date').value,
      actualFrom: $('dash-actual-from').value, actualTo: $('dash-actual-to').value,
    };
    const charts = dashboardCharts().slice();
    if (state.dashboardEditing) {
      const index = charts.findIndex(chart => chart.id === state.dashboardEditing);
      if (index >= 0) charts[index] = {...charts[index], title, metricLabel, type, filters, options:chartOptions};
    } else {
      charts.push({id: `dash-${Date.now().toString(36)}`, title, metricLabel, type, filters, options:chartOptions});
    }
    saveDashboardCharts(charts);
    $('dashboard-chart-dialog').close();
    render();
    toast('图表已保存');
  }
  function deleteDashboardChart(id) {
    if (!window.confirm('删除这个图表？')) return;
    saveDashboardCharts(dashboardCharts().filter(chart => chart.id !== id));
    render();
    toast('图表已删除');
  }
  function resetDashboard() {
    if (!window.confirm('恢复默认的 3 个图表？')) return;
    try { localStorage.removeItem(DASH_STORE); } catch (_) {}
    dashChartsCache = null;
    render();
    toast('已恢复默认图表');
  }
  async function loadActivity() {
    if (state.activityLoading) return;
    state.activityLoading = true;
    if (state.view === 'data') render();
    try {
      const data = await api('/api/activity?limit=30');
      state.activity = Array.isArray(data.activity) ? data.activity : [];
    } catch (error) {
      state.activity = [];
      toast('变更历史读取失败：' + error.message, true);
    } finally {
      state.activityLoading = false;
      if (state.view === 'data') render();
    }
  }
  async function loadBackups() {
    if (state.backupsLoading) return;
    state.backupsLoading = true;
    if (state.view === 'data') render();
    try {
      const data = await api('/api/backups?limit=20');
      state.backups = Array.isArray(data.backups) ? data.backups : [];
    } catch (error) {
      state.backups = [];
      state.restoreError = '备份列表读取失败：' + error.message;
    } finally {
      state.backupsLoading = false;
      if (state.view === 'data') render();
    }
  }
  async function loadOneDriveBackup() {
    if (state.oneDriveLoading) return;
    state.oneDriveLoading = true;
    try {
      state.oneDrive = await api('/api/onedrive-backup');
    } catch (error) {
      state.oneDrive = {configured:false, log_exists:false, message:'OneDrive 备份状态读取失败：' + error.message};
    } finally {
      state.oneDriveLoading = false;
      if (state.view === 'data') render();
    }
  }

  async function importBackupZip() {
    if (state.importBusy) return;
    const input = $('import-backup-file');
    const file = input && input.files && input.files[0];
    if (!file) { state.importError = '请先选择 .zip 备份文件。'; render(); return; }
    if (!/\.zip$/i.test(file.name)) { state.importError = '只支持 .zip 备份文件。'; render(); return; }
    const confirmed = window.confirm('导入 ZIP 会用其中的数据库和附件覆盖当前全部数据。\n导入前系统会自动再备份一次当前数据；确认前不会执行。\n\n确定导入并恢复吗？');
    if (!confirmed) return;
    state.importBusy = true; state.importError = ''; state.importResult = null;
    render();
    try {
      const response = await fetch(`/api/backups/import?filename=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        headers: {'X-Local-Token': state.token, 'Content-Type': 'application/zip'},
        body: file,
      });
      let data = {};
      try { data = await response.json(); } catch (_) {}
      if (!response.ok) throw new Error(data.error || 'ZIP 导入恢复失败');
      state.importResult = data.import || {};
      state.backups = null; state.backup = null; state.activity = null; state.oneDrive = null;
      await bootstrap();
      state.view = 'data';
      toast('ZIP 已导入并恢复；导入前的数据已另存为安全备份。');
      await loadBackups();
      await loadOneDriveBackup();
    } catch (error) {
      state.importError = error.message;
      toast('ZIP 导入恢复失败：' + error.message, true);
    } finally {
      state.importBusy = false;
      if (state.view === 'data') render();
    }
  }

  async function restoreSelectedBackup() {
    if (state.restoreBusy) return;
    const select = $('restore-backup-select');
    const name = select ? select.value : '';
    if (!name) { toast('请先选择一个本地备份。', true); return; }
    const confirmed = window.confirm('恢复会用所选备份覆盖当前全部站点、流程节点、物料和附件。\n恢复前系统会自动再备份一次当前数据。\n\n确定恢复吗？');
    if (!confirmed) return;
    state.restoreBusy = true; state.restoreError = '';
    render();
    try {
      await api(`/api/backups/${encodeURIComponent(name)}/restore`, {method: 'POST', body: JSON.stringify({confirm: true})});
      state.backups = null; state.activity = null; state.backup = null;
      await bootstrap();
      state.view = 'data';
      toast('备份已恢复；恢复前的数据已另存为安全备份。');
      await loadBackups();
    } catch (error) {
      state.restoreError = error.message;
      toast('备份恢复失败：' + error.message, true);
    } finally {
      state.restoreBusy = false;
      if (state.view === 'data') render();
    }
  }
  const bytesToB64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const b64ToBytes = (value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

  async function vaultDeriveKey(password, salt, iterations = VAULT_ITERATIONS) {
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      {name:'PBKDF2', salt:b64ToBytes(salt), iterations, hash:'SHA-256'},
      material, {name:'AES-GCM', length:256}, false, ['encrypt','decrypt']);
  }

  async function vaultEncrypt(key, text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({name:'AES-GCM', iv}, key, new TextEncoder().encode(text));
    return {iv:bytesToB64(iv), cipher:bytesToB64(cipher)};
  }

  async function vaultDecrypt(key, iv, cipher) {
    if (!iv || !cipher) return '';
    const raw = await crypto.subtle.decrypt({name:'AES-GCM', iv:b64ToBytes(iv)}, key, b64ToBytes(cipher));
    return new TextDecoder().decode(raw);
  }

  async function vaultExportKey(key) {
    const raw = await crypto.subtle.exportKey('raw', key);
    return bytesToB64(raw);
  }

  async function vaultImportKey(value) {
    return crypto.subtle.importKey('raw', b64ToBytes(value), {name:'AES-GCM', length:256}, true,
      ['encrypt','decrypt']);
  }

  function vaultGenerateRecoveryCode() {
    const raw = crypto.getRandomValues(new Uint8Array(24));
    const code = Array.from(raw, (byte) => VAULT_RECOVERY_ALPHABET[byte % VAULT_RECOVERY_ALPHABET.length]).join('');
    return code.match(/.{4}/g).join('-');
  }

  async function vaultWrapMasterKey(kek, masterKey) {
    return vaultEncrypt(kek, await vaultExportKey(masterKey));
  }

  async function vaultUnwrapMasterKey(kek, iv, cipher) {
    const raw = await vaultDecrypt(kek, iv, cipher);
    if (!raw) throw new Error('安全码数据为空');
    return vaultImportKey(raw);
  }

  function showRecoveryCode(code, title = '请保存安全码') {
    $('recovery-code-title').textContent = title;
    $('recovery-code-value').textContent = code;
    $('recovery-code-dialog').showModal();
  }

  function openVaultResetDialog() {
    $('vault-reset-error').hidden = true;
    $('vault-reset-code').value = '';
    $('vault-reset-password').value = '';
    $('vault-reset-confirm').value = '';
    $('vault-reset-dialog').showModal();
    setTimeout(() => $('vault-reset-code').focus(), 30);
  }

  function credentialVaultError(message) {
    state.credentialsError = message;
    if (state.view === 'credentials') render();
  }

  async function loadVaultStatus() {
    state.credentialsLoading = true;
    state.credentialsError = '';
    try {
      const data = await api('/api/credentials/vault');
      state.vaultStatus = data.vault || {configured:false};
      if (!state.vaultStatus.configured) {
        vaultKey = null;
        state.credentials = null;
      }
    } catch (error) {
      state.vaultStatus = {configured:false, failed:true};
      state.credentialsError = error.message;
    }
    state.credentialsLoading = false;
    if (state.view === 'credentials') render();
  }

  async function loadCredentialCategories() {
    try {
      const data = await api('/api/credentials/categories');
      state.credentialCategories = data.categories || [];
    } catch (_) {
      state.credentialCategories = [];
    }
  }

  async function loadCredentials() {
    if (!vaultKey) return;
    state.credentialsLoading = true;
    state.credentialsError = '';
    try {
      const data = await api('/api/credentials');
      const entries = [];
      for (const entry of (data.entries || [])) {
        entries.push({
          ...entry,
          password: await vaultDecrypt(vaultKey, entry.password_iv, entry.password_cipher),
          notes: await vaultDecrypt(vaultKey, entry.notes_iv, entry.notes_cipher),
        });
      }
      state.credentials = entries;
      await loadCredentialCategories();
    } catch (error) {
      vaultKey = null;
      state.credentials = null;
      state.credentialsError = error.status === 401 ? '主密码已失效，请重新解锁。' : error.message;
    }
    state.credentialsLoading = false;
    if (state.view === 'credentials') render();
  }

  async function setupVault(password, confirmation) {
    if (password.length < 8) throw new Error('主密码至少 8 位');
    if (password !== confirmation) throw new Error('两次输入的主密码不一致');
    const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const passwordKey = await vaultDeriveKey(password, salt);
    const masterKey = await crypto.subtle.generateKey({name:'AES-GCM', length:256}, true,
      ['encrypt','decrypt']);
    const wrapped = await vaultWrapMasterKey(passwordKey, masterKey);
    const check = await vaultEncrypt(masterKey, VAULT_CHECK);
    const recoveryCode = vaultGenerateRecoveryCode();
    const recoverySalt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const recoveryKey = await vaultDeriveKey(recoveryCode, recoverySalt);
    const recoveryWrap = await vaultWrapMasterKey(recoveryKey, masterKey);
    await api('/api/credentials/vault', {
      method:'POST',
      body:JSON.stringify({
        salt, iterations:VAULT_ITERATIONS,
        key_iv:wrapped.iv, key_cipher:wrapped.cipher,
        check_iv:check.iv, check_cipher:check.cipher,
        recovery_salt:recoverySalt, recovery_iv:recoveryWrap.iv,
        recovery_cipher:recoveryWrap.cipher,
      }),
    });
    vaultKey = masterKey;
    vaultLastUsed = Date.now();
    state.vaultStatus = {configured:true, salt, iterations:VAULT_ITERATIONS,
      key_iv:wrapped.iv, key_cipher:wrapped.cipher, check_iv:check.iv, check_cipher:check.cipher,
      recovery_salt:recoverySalt, recovery_iv:recoveryWrap.iv,
      recovery_cipher:recoveryWrap.cipher, recovery_configured:true};
    state.credentials = [];
    state.credentialCategories = [{name:'其他',count:0}];
    showRecoveryCode(recoveryCode, '密码库已创建 · 请保存安全码');
    if (state.view === 'credentials') render();
  }

  async function unlockVault(password) {
    const vault = state.vaultStatus;
    if (!vault || !vault.configured) throw new Error('密码库尚未初始化');
    const passwordKey = await vaultDeriveKey(password, vault.salt, vault.iterations);
    let key = passwordKey;
    let check = '';
    try {
      if (vault.key_cipher) key = await vaultUnwrapMasterKey(passwordKey, vault.key_iv, vault.key_cipher);
      check = await vaultDecrypt(key, vault.check_iv, vault.check_cipher);
    } catch (_) { throw new Error('主密码不正确'); }
    if (check !== VAULT_CHECK) throw new Error('主密码不正确');
    vaultKey = key;
    vaultLastUsed = Date.now();
    state.credentials = null;
    await loadCredentials();
  }

  async function generateVaultRecovery() {
    if (!vaultKey) throw new Error('请先解锁密码库');
    const recoveryCode = vaultGenerateRecoveryCode();
    const recoverySalt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const recoveryKey = await vaultDeriveKey(recoveryCode, recoverySalt);
    const wrapped = await vaultWrapMasterKey(recoveryKey, vaultKey);
    await api('/api/credentials/vault/recovery', {
      method:'POST',
      body:JSON.stringify({recovery_salt:recoverySalt, recovery_iv:wrapped.iv, recovery_cipher:wrapped.cipher}),
    });
    state.vaultStatus = {...(state.vaultStatus || {}), recovery_salt:recoverySalt, recovery_iv:wrapped.iv,
      recovery_cipher:wrapped.cipher, recovery_configured:true};
    showRecoveryCode(recoveryCode, '新的安全码 · 旧安全码已失效');
  }

  async function resetVaultWithRecovery(code, password, confirmation) {
    if (!code.trim()) throw new Error('请输入安全码');
    if (password.length < 8) throw new Error('新主密码至少 8 位');
    if (password !== confirmation) throw new Error('两次输入的新主密码不一致');
    const data = await api('/api/credentials/vault');
    const vault = data.vault || {};
    if (!vault.configured || !vault.recovery_configured) throw new Error('密码库没有可用的安全码');
    let masterKey;
    try {
      const recoveryKey = await vaultDeriveKey(code.trim().toUpperCase(), vault.recovery_salt, vault.iterations);
      masterKey = await vaultUnwrapMasterKey(recoveryKey, vault.recovery_iv, vault.recovery_cipher);
      const check = await vaultDecrypt(masterKey, vault.check_iv, vault.check_cipher);
      if (check !== VAULT_CHECK) throw new Error('bad check');
    } catch (_) {
      throw new Error('安全码不正确');
    }
    const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const passwordKey = await vaultDeriveKey(password, salt);
    const wrapped = await vaultWrapMasterKey(passwordKey, masterKey);
    const result = await api('/api/credentials/vault/rekey', {
      method:'POST',
      body:JSON.stringify({
        salt, iterations:VAULT_ITERATIONS, key_iv:wrapped.iv, key_cipher:wrapped.cipher,
        check_iv:vault.check_iv, check_cipher:vault.check_cipher,
        recovery_salt:vault.recovery_salt, recovery_iv:vault.recovery_iv,
        recovery_cipher:vault.recovery_cipher,
      }),
    });
    state.vaultStatus = result.vault || state.vaultStatus;
    vaultKey = masterKey;
    vaultLastUsed = Date.now();
    state.credentials = null;
    $('vault-reset-dialog').close();
    toast('主密码已重置，原有账号记录保留');
    await loadCredentials();
  }

  function lockVault() {
    vaultKey = null;
    state.credentials = null;
    state.credentialCategories = [];
    state.credentialSelected = new Set();
    state.credentialEditing = null;
    if (state.view === 'credentials') render();
  }

  function touchVault() {
    if (vaultKey) vaultLastUsed = Date.now();
  }

  const CREDENTIAL_CATEGORIES = ['其他'];

  function credentialCategoryNames() {
    const names = new Set((state.credentialCategories || []).map((item) => item.name));
    if (!names.size) CREDENTIAL_CATEGORIES.forEach((name) => names.add(name));
    for (const entry of (state.credentials || [])) names.add(credentialMeta(entry).category);
    return [...names].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }

  function credentialTitleWithoutCategory(title, category) {
    const raw = String(title || '').trim();
    const key = String(category || '').trim();
    if (!raw || !key) return raw;
    const match = raw.match(/^([^·｜|]+?)\s*[·｜|]\s*(.+)$/);
    if (!match || match[1].trim() !== key) return raw;
    return match[2].trim() || raw;
  }

  function credentialMeta(entry) {
    const raw = String(entry.title || '').trim();
    const match = raw.match(/^([^·｜|]+?)\s*[·｜|]\s*(.+)$/);
    const prefix = match ? match[1].trim() : '';
    const category = String(entry.category || prefix || '其他').trim() || '其他';
    const label = credentialTitleWithoutCategory(raw, category);
    return { category, label: label || raw || '未命名' };
  }

  function credentialMatches(entry) {
    if (state.credentialCategory !== 'all' && credentialMeta(entry).category !== state.credentialCategory) return false;
    const query = state.credentialSearch.trim().toLowerCase();
    if (!query) return true;
    const meta = credentialMeta(entry);
    return [entry.title, meta.category, meta.label, entry.url, entry.person, entry.account, entry.notes]
      .some((value) => String(value || '').toLowerCase().includes(query));
  }

  function credentialCategoryBar() {
    const entries = state.credentials || [];
    const counts = new Map();
    for (const entry of entries) {
      const category = credentialMeta(entry).category;
      counts.set(category, (counts.get(category) || 0) + 1);
    }
    for (const item of (state.credentialCategories || [])) {
      if (!counts.has(item.name)) counts.set(item.name, Number(item.count || 0));
    }
    const names = credentialCategoryNames();
    const options = [
      `<button type="button" class="credential-category-chip${state.credentialCategory === 'all' ? ' is-active' : ''}" data-action="credential-category" data-category="all">全部 <strong>${entries.length}</strong></button>`,
      ...names.map((category) =>
        `<button type="button" class="credential-category-chip${state.credentialCategory === category ? ' is-active' : ''}" data-action="credential-category" data-category="${esc(category)}">${esc(category)} <strong>${counts.get(category) || 0}</strong></button>`)
    ];
    return `<div class="credential-categories" role="group" aria-label="账号分类">${options.join('')}</div>`;
  }

  function credentialRow(entry) {
    const { category, label } = credentialMeta(entry);
    const url = entry.url ? (/^https?:\/\//i.test(entry.url) ? entry.url : `https://${entry.url}`) : '';
    const hasPassword = !!String(entry.password || '').trim();
    const notes = String(entry.notes || '').trim();
    const checked = state.credentialSelected.has(entry.id);
    return `<tr class="credential-row${checked ? ' is-selected' : ''}" data-credential-card="${esc(entry.id)}">
      <td class="credential-check"><input type="checkbox" data-credential-select="${esc(entry.id)}" ${checked ? 'checked' : ''} aria-label="选择 ${esc(entry.title)}"></td>
      <td><span class="credential-category-tag" data-category="${esc(category)}">${esc(category)}</span></td>
      <td class="credential-title-cell"><strong title="${esc(label)}">${esc(label)}</strong></td>
      <td class="credential-person-cell">${esc(entry.person || '—')}</td>
      <td class="credential-account-cell"><code title="${esc(entry.account)}">${esc(entry.account)}</code><button type="button" class="icon-button" data-action="credential-copy-account" data-credential-id="${esc(entry.id)}" aria-label="复制账号" title="复制账号">${icon('copy')}</button></td>
      <td class="credential-password-cell">${hasPassword
        ? `<code class="credential-secret" data-secret-for="${esc(entry.id)}" data-shown="0">••••••••</code><button type="button" class="icon-button" data-action="credential-reveal" data-credential-id="${esc(entry.id)}" aria-label="显示密码" title="显示/隐藏密码">${icon('eye')}</button><button type="button" class="icon-button" data-action="credential-copy-password" data-credential-id="${esc(entry.id)}" aria-label="复制密码" title="复制密码">${icon('copy')}</button>`
        : `<code class="credential-secret is-empty">未设置</code><span class="credential-no-password">仅账号/编号</span>`}</td>
      <td class="credential-url-cell">${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer" title="${esc(entry.url)}">${esc(entry.url)}</a>` : '<span class="muted">—</span>'}</td>
      <td class="credential-notes-cell" title="${esc(notes)}">${esc(notes || '—')}</td>
      <td class="credential-actions-cell"><button type="button" class="text-button" data-action="credential-edit" data-credential-id="${esc(entry.id)}">编辑</button><button type="button" class="text-button danger-text" data-action="credential-delete" data-credential-id="${esc(entry.id)}">删除</button></td>
    </tr>`;
  }

  function credentialBulkBarHTML() {
    const count = state.credentialSelected.size;
    if (!count) return '';
    const options = credentialCategoryNames().map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join('');
    return `<div class="credential-bulkbar" id="credential-bulkbar"><strong>已选 ${count} 条</strong><span>调整到</span><select id="credential-bulk-category" aria-label="选择目标分类">${options}</select><button type="button" class="button primary small" data-action="credential-bulk-assign">批量调整分类</button><button type="button" class="text-button" data-action="credential-select-clear">取消选择</button></div>`;
  }

  function syncCredentialBulkBar() {
    const wrap = document.querySelector('.credential-table-wrap');
    if (!wrap) return;
    const existing = $('credential-bulkbar');
    const html = credentialBulkBarHTML();
    if (html) {
      if (existing) existing.outerHTML = html;
      else wrap.insertAdjacentHTML('beforebegin', html);
    } else if (existing) existing.remove();
    const visible = (state.credentials || []).filter(credentialMatches);
    const all = $('credential-select-all');
    if (all) all.checked = visible.length > 0 && visible.every((entry) => state.credentialSelected.has(entry.id));
  }

  function credentialListHTML() {
    const entries = (state.credentials || []).filter(credentialMatches);
    if (!state.credentials?.length) {
      return `${empty('还没有账号记录', '把不同平台、不同人员的登录信息加密保存在本机。', '<button class="button primary" type="button" data-action="credential-add">' + icon('plus') + '新增第一条记录</button>')}`;
    }
    if (!entries.length) return empty('没有匹配的账号', '换个分类、平台名称、网址、使用人或账号关键字试试。');
    const selectedVisible = entries.length > 0 && entries.every((entry) => state.credentialSelected.has(entry.id));
    return `${credentialBulkBarHTML()}<div class="credential-table-wrap"><table class="credential-table">
      <thead><tr><th class="credential-check"><input type="checkbox" id="credential-select-all" ${selectedVisible ? 'checked' : ''} aria-label="全选当前分类"></th><th>分类</th><th>平台 / 用途</th><th>使用人</th><th>账号</th><th>密码</th><th>网址</th><th>备注</th><th aria-label="操作"></th></tr></thead>
      <tbody>${entries.map(credentialRow).join('')}</tbody>
    </table></div>`;
  }

  function renderCredentials() {
    if (!state.vaultStatus) {
      if (!state.credentialsLoading) { state.credentialsLoading = true; void loadVaultStatus(); }
      return pageHeader('10', '账号密码', '本地加密保存不同平台、不同人员的登录信息。', '') + `<div class="credential-lock">${icon('lock')}<h2>正在读取密码库…</h2><p>只读取本机 SQLite 中的加密数据。</p></div>`;
    }
    const vault = state.vaultStatus;
    const header = pageHeader('10', '账号密码', '本地加密保存不同平台、不同人员的登录信息；主密码只在本机解锁时使用。', '');
    if (vault.failed) {
      return header + `<div class="credential-lock">${icon('shield')}<h2>密码库暂时无法读取</h2><p>${esc(state.credentialsError || '请确认本地服务已启动。')}</p><button class="button primary" type="button" data-action="vault-retry">重新读取</button></div>`;
    }
    if (!vault.configured) {
      return header + `<div class="credential-lock credential-setup">
        <div class="credential-lock-icon">${icon('shield')}</div>
        <span class="eyebrow">LOCAL ENCRYPTED VAULT</span><h2>创建本地密码库</h2>
        <p>密码和备注在浏览器里用 AES-GCM 加密后再写入本地数据库；系统不会保存主密码。创建后会生成一次性安全码，忘记主密码时可用它重置。请使用至少 8 位、只有你知道的主密码。</p>
        <form id="vault-setup-form" class="vault-form" novalidate>
          <label>设置主密码<input id="vault-new-password" type="password" minlength="8" maxlength="200" autocomplete="new-password" required></label>
          <label>再次输入主密码<input id="vault-confirm-password" type="password" minlength="8" maxlength="200" autocomplete="new-password" required></label>
          <div id="vault-setup-error" class="inline-error" role="alert" hidden></div>
          <button type="submit" class="button primary">创建密码库</button>
        </form>
        <p class="credential-warning">创建后会生成一次性安全码；主密码和安全码都丢失后无法恢复。本机数据库备份不包含可解密的主密码。</p>
      </div>`;
    }
    if (!vaultKey) {
      return header + `<div class="credential-lock">
        <div class="credential-lock-icon">${icon('lock')}</div><span class="eyebrow">LOCKED</span><h2>密码库已锁定</h2>
        <p>输入主密码后在本机内存中解锁；刷新页面或手动锁定后需要重新输入。</p>
        <form id="vault-unlock-form" class="vault-form" novalidate>
          <label>主密码<input id="vault-unlock-password" type="password" maxlength="200" autocomplete="current-password" required autofocus></label>
          <div id="vault-unlock-error" class="inline-error" role="alert" hidden></div>
          <button type="submit" class="button primary">解锁密码库</button>
        </form>
        <button type="button" class="text-button vault-recovery-link" data-action="vault-recovery-open">忘记主密码？用安全码重置</button>
      </div>`;
    }
    return header + `<div class="credential-toolbar">
        <label class="credential-search"><span class="sr-only">搜索账号</span><input id="credential-search" type="search" placeholder="搜索平台、网址、使用人或账号…" value="${esc(state.credentialSearch)}" autocomplete="off"></label>
        <span class="credential-count">${(state.credentials || []).length} 条记录 · 本地加密</span>
        <div class="credential-toolbar-actions"><button type="button" class="button secondary" data-action="credential-category-manage">分类管理</button><button type="button" class="button secondary" data-action="vault-recovery-generate">安全码</button><button type="button" class="button secondary" data-action="lock-vault">${icon('lock')}锁定</button><button type="button" class="button primary" data-action="credential-add">${icon('plus')}新增账号</button></div>
      </div>
      <div class="credential-note-bar">${icon('shield')}<span>密码与备注均为 AES-GCM 密文；账号、网址、使用人用于检索，仍以明文保存在本机。</span></div>
      ${credentialCategoryBar()}
      ${state.credentialsLoading ? '<div class="initial-loading compact"><span class="spinner"></span>正在解密…</div>' : credentialListHTML()}`;
  }

  function renderCredentialCategoryOptions() {
    const list = $('credential-category-options');
    if (!list) return;
    list.innerHTML = credentialCategoryNames().map((name) => `<option value="${esc(name)}"></option>`).join('');
  }

  function renderCredentialCategoryManager() {
    const box = $('credential-category-manager-list');
    if (!box) return;
    const categories = state.credentialCategories || [];
    const counts = new Map(categories.map((item) => [item.name, 0]));
    for (const entry of (state.credentials || [])) {
      const name = credentialMeta(entry).category;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    box.innerHTML = [...counts.keys()].sort((a, b) => a.localeCompare(b, 'zh-CN')).map((name) =>
      `<div class="credential-category-manager-row"><strong>${esc(name)}</strong><span>${counts.get(name) || 0} 条账号</span><button type="button" class="text-button" data-action="credential-category-rename" data-category="${esc(name)}">重命名</button><button type="button" class="text-button danger-text" data-action="credential-category-delete" data-category="${esc(name)}" ${name === '其他' ? 'disabled' : ''}>删除</button></div>`).join('');
  }

  function openCredentialCategoryManager() {
    renderCredentialCategoryManager();
    $('credential-category-new').value = '';
    $('credential-category-dialog').showModal();
    setTimeout(() => $('credential-category-new').focus(), 30);
  }

  async function createCredentialCategory() {
    const name = $('credential-category-new').value.trim();
    if (!name) return toast('请填写分类名称', true);
    try {
      await api('/api/credentials/categories', {method:'POST', body:JSON.stringify({name})});
      $('credential-category-new').value = '';
      await loadCredentialCategories();
      renderCredentialCategoryManager();
      if (state.view === 'credentials') render();
      toast('分类已创建');
    } catch (error) { toast('创建分类失败：' + error.message, true); }
  }

  async function renameCredentialCategory(oldName) {
    const name = window.prompt(`重命名分类“${oldName}”`, oldName);
    if (!name || name.trim() === oldName) return;
    try {
      await api(`/api/credentials/categories/${encodeURIComponent(oldName)}`, {
        method:'PATCH', body:JSON.stringify({name:name.trim()})});
      await loadCredentials();
      renderCredentialCategoryManager();
      toast('分类已重命名');
    } catch (error) { toast('重命名失败：' + error.message, true); }
  }

  async function deleteCredentialCategory(name) {
    if (!window.confirm(`删除分类“${name}”？该分类下必须没有账号。`)) return;
    try {
      await api(`/api/credentials/categories/${encodeURIComponent(name)}`, {method:'DELETE'});
      await loadCredentialCategories();
      renderCredentialCategoryManager();
      if (state.view === 'credentials') render();
      toast('分类已删除');
    } catch (error) { toast('删除失败：' + error.message, true); }
  }

  async function assignSelectedCredentialCategory() {
    const ids = [...state.credentialSelected];
    if (!ids.length) return;
    const category = $('credential-bulk-category')?.value || '其他';
    try {
      const result = await api('/api/credentials/categories/assign', {
        method:'POST', body:JSON.stringify({ids, category})});
      state.credentialSelected = new Set();
      await loadCredentials();
      toast(`已调整 ${result.assignment?.updated || ids.length} 条账号的分类`);
    } catch (error) { toast('批量调整失败：' + error.message, true); }
  }


  function openCredentialDialog(entry = null) {
    state.credentialEditing = entry;
    renderCredentialCategoryOptions();
    const category = entry?.category
      || (state.credentialCategory !== 'all' ? state.credentialCategory : '其他');
    $('credential-dialog-title').textContent = entry ? '编辑账号记录' : '新增账号记录';
    $('credential-title').value = entry ? credentialTitleWithoutCategory(entry.title, category) : '';
    $('credential-category').value = category;
    $('credential-url').value = entry?.url || '';
    $('credential-person').value = entry?.person || '';
    $('credential-account').value = entry?.account || '';
    $('credential-password').value = entry?.password || '';
    $('credential-password').type = 'password';
    $('credential-notes').value = entry?.notes || '';
    $('credential-password').placeholder = entry ? '留空则保持原密码' : '可留空，仅保存账号或编号';
    $('credential-form-error').hidden = true;
    $('credential-dialog').showModal();
    setTimeout(() => $('credential-title').focus(), 30);
  }

  async function saveCredentialFromForm() {
    const rawTitle = $('credential-title').value.trim();
    const category = $('credential-category').value.trim() || '其他';
    const title = credentialTitleWithoutCategory(rawTitle, category);
    const account = $('credential-account').value.trim();
    const url = $('credential-url').value.trim();
    const person = $('credential-person').value.trim();
    const password = $('credential-password').value;
    const notes = $('credential-notes').value;
    const errorBox = $('credential-form-error');
    const fail = (message) => { errorBox.textContent = message; errorBox.hidden = false; };
    if (!title) return fail('请填写平台名称');
    if (!account) return fail('请填写账号');
    let encryptedPassword = null;
    if (password || !state.credentialEditing) encryptedPassword = await vaultEncrypt(vaultKey, password);
    let encryptedNotes = await vaultEncrypt(vaultKey, notes);
    const payload = {title, category, url, person, account,
      password_iv: encryptedPassword?.iv || state.credentialEditing?.password_iv || '',
      password_cipher: encryptedPassword?.cipher || state.credentialEditing?.password_cipher || '',
      notes_iv: encryptedNotes.iv, notes_cipher: encryptedNotes.cipher};
    if (!payload.password_iv || !payload.password_cipher) return fail('密码数据缺失，请重新填写密码');
    try {
      state.credentialBusy = true;
      if (state.credentialEditing) {
        await api(`/api/credentials/${state.credentialEditing.id}`, {method:'PATCH', body:JSON.stringify(payload)});
      } else {
        await api('/api/credentials', {method:'POST', body:JSON.stringify(payload)});
      }
      $('credential-dialog').close();
      state.credentialEditing = null;
      state.credentialBusy = false;
      toast('账号记录已加密保存');
      await loadCredentials();
    } catch (error) {
      state.credentialBusy = false;
      fail(error.message);
    }
  }

  async function deleteCredential(entry) {
    if (!entry) return;
    if (!window.confirm(`删除“${entry.title}”的账号记录？此操作不可撤销。`)) return;
    try {
      await api(`/api/credentials/${entry.id}`, {method:'DELETE'});
      state.credentialSelected.delete(entry.id);
      toast('账号记录已删除');
      await loadCredentials();
    } catch (error) { toast(`删除失败：${error.message}`); }
  }

  async function copyCredentialValue(entry, field) {
    if (!entry) return;
    const value = entry[field] || '';
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
      else {
        const input = document.createElement('textarea'); input.value = value; document.body.appendChild(input);
        input.select(); document.execCommand('copy'); input.remove();
      }
      toast(field === 'password' ? '密码已复制' : '账号已复制');
    } catch (_) { toast('复制失败，请手动选择。'); }
  }

  function revealCredential(entry) {
    if (!entry) return;
    const el = document.querySelector(`[data-secret-for="${CSS.escape(entry.id)}"]`);
    if (!el) return;
    const shown = el.dataset.shown === '1';
    el.textContent = shown ? '••••••••' : (entry.password || '');
    el.dataset.shown = shown ? '0' : '1';
  }

  async function handleCredentialAction(action, button) {
    const entry = (state.credentials || []).find((item) => item.id === button?.dataset.credentialId);
    if (action === 'vault-retry') { state.vaultStatus = null; state.credentialsError = ''; void loadVaultStatus(); return; }
    if (action === 'vault-recovery-open') { openVaultResetDialog(); return; }
    if (action === 'vault-reset-close') { $('vault-reset-dialog').close(); return; }
    if (action === 'recovery-close') { $('recovery-code-dialog').close(); return; }
    if (action === 'recovery-copy') {
      const code = $('recovery-code-value').textContent || '';
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(code);
        else { const box = document.createElement('textarea'); box.value = code; document.body.append(box); box.select(); document.execCommand('copy'); box.remove(); }
        toast('安全码已复制');
      } catch (_) { toast('复制失败，请手动记录安全码。', true); }
      return;
    }
    if (action === 'vault-recovery-generate') {
      try { await generateVaultRecovery(); }
      catch (error) { toast('生成安全码失败：' + error.message, true); }
      return;
    }
    if (action === 'lock-vault') { lockVault(); toast('密码库已锁定'); return; }
    if (action === 'credential-category') { state.credentialCategory = button.dataset.category || 'all'; state.credentialSelected = new Set(); render(); return; }
    if (action === 'credential-category-manage') { openCredentialCategoryManager(); return; }
    if (action === 'credential-category-close') { $('credential-category-dialog').close(); return; }
    if (action === 'credential-category-create') { await createCredentialCategory(); return; }
    if (action === 'credential-category-rename') { await renameCredentialCategory(button.dataset.category); return; }
    if (action === 'credential-category-delete') { await deleteCredentialCategory(button.dataset.category); return; }
    if (action === 'credential-bulk-assign') { await assignSelectedCredentialCategory(); return; }
    if (action === 'credential-select-clear') { state.credentialSelected = new Set(); render(); return; }
    if (action === 'credential-add') { openCredentialDialog(); return; }
    if (action === 'credential-edit') { openCredentialDialog(entry); return; }
    if (action === 'credential-delete') { await deleteCredential(entry); return; }
    if (action === 'credential-reveal') { revealCredential(entry); return; }
    if (action === 'credential-copy-account') { await copyCredentialValue(entry, 'account'); return; }
    if (action === 'credential-copy-password') { await copyCredentialValue(entry, 'password'); return; }
    if (action === 'credential-close-dialog') { $('credential-dialog').close(); state.credentialEditing = null; return; }
    if (action === 'credential-toggle-password') {
      const input = $('credential-password'); input.type = input.type === 'password' ? 'text' : 'password';
      button.textContent = input.type === 'password' ? '显示' : '隐藏'; return;
    }
    if (action === 'credential-generate') {
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
      const bytes = crypto.getRandomValues(new Uint8Array(20));
      $('credential-password').value = [...bytes].map((value) => chars[value % chars.length]).join('');
      $('credential-password').type = 'text'; return;
    }
  }

  async function loadAiAccess() {
    if (state.aiLoading) return;
    state.aiLoading = true;
    try {
      const headers = {'Accept':'application/json','X-Local-Token':state.token};
      const [clientsResponse, auditResponse] = await Promise.all([
        fetch('/api/ai/clients', {headers, credentials:'same-origin', cache:'no-store'}),
        fetch('/api/ai/audit?limit=20', {headers, credentials:'same-origin', cache:'no-store'}),
      ]);
      const clientsData = await clientsResponse.json().catch(() => ({}));
      const auditData = await auditResponse.json().catch(() => ({}));
      if (!clientsResponse.ok) throw new Error(clientsData.error || 'AI 客户端读取失败');
      state.aiClients = Array.isArray(clientsData.clients) ? clientsData.clients : [];
      state.aiAudit = Array.isArray(auditData.audit) ? auditData.audit : [];
      state.aiError = '';
    } catch (error) {
      state.aiError = error.message;
      state.aiClients = [];
      state.aiAudit = [];
    } finally {
      state.aiLoading = false;
      if (state.view === 'data') render();
    }
  }

  async function createAiClient() {
    if (state.aiBusy) return;
    const input = $('ai-client-name');
    const name = (input && input.value ? input.value.trim() : '') || '本地 AI 助手';
    state.aiBusy = true; state.aiError = '';
    try {
      const data = await api('/api/ai/clients', {method:'POST', body:JSON.stringify({name:name.trim(), permissions:'read,write'})});
      state.aiToken = data.token || '';
      state.aiTokenClient = data.client?.name || name.trim();
      state.aiClients = null; state.aiAudit = null;
      await loadAiAccess();
      toast('AI 访问令牌已创建；令牌只显示这一次。');
    } catch (error) {
      state.aiError = error.message;
      toast('创建 AI 令牌失败：' + error.message, true);
    } finally {
      state.aiBusy = false;
      if (state.view === 'data') render();
    }
  }

  async function revokeAiClient(clientId) {
    if (!clientId || state.aiBusy) return;
    if (!window.confirm('吊销后该 AI 客户端会立即失去访问权限。确定吊销吗？')) return;
    state.aiBusy = true;
    try {
      await api('/api/ai/clients/' + encodeURIComponent(clientId), {method:'DELETE'});
      state.aiClients = null; state.aiAudit = null;
      await loadAiAccess();
      toast('AI 客户端已吊销');
    } catch (error) {
      toast('吊销失败：' + error.message, true);
    } finally {
      state.aiBusy = false;
      if (state.view === 'data') render();
    }
  }

  function copyAiToken(button) {
    const token = String(state.aiToken || '');
    if (!token) return;
    const done = () => {
      button.dataset.copied = '1'; button.textContent = '已复制';
      toast('AI 令牌已复制');
      setTimeout(() => { button.textContent = '复制令牌'; delete button.dataset.copied; }, 1200);
    };
    const area = document.createElement('textarea');
    area.value = token; area.setAttribute('readonly', ''); area.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(area); area.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch (_) { copied = false; }
    area.remove();
    if (copied) { done(); return; }
    if (navigator.clipboard?.writeText) { navigator.clipboard.writeText(token).then(done).catch(() => toast('复制失败，请手动选择令牌', true)); return; }
    toast('复制失败，请手动选择令牌', true);
  }

  function aiAccessPanelHTML() {
    const clients = state.aiClients || [];
    const audit = state.aiAudit || [];
    const rows = clients.map(client => {
      const revoked = Boolean(client.revoked_at);
      return `<div class="ai-client-row"><div><strong>${esc(client.name)}</strong><small>${esc(client.token_hint || '')}</small></div><time class="number">${esc(String(client.created_at || '').replace('T',' ').slice(0,19))}</time><span class="badge ${revoked ? 'neutral' : 'done'}">${revoked ? '已吊销' : '可用'}</span>${revoked ? '' : `<button type="button" class="text-button danger-text" data-action="revoke-ai-client" data-client="${esc(client.id)}" ${state.aiBusy?'disabled':''}>吊销</button>`}</div>`;
    }).join('') || '<div class="data-caption">还没有 AI 客户端。创建一个令牌后，本机 AI 平台即可读取和修改数据。</div>';
    const auditRows = audit.slice(0, 8).map(item => {
      const changed = item.before || item.after;
      return `<li class="ai-audit-row"><time class="number">${esc(String(item.at || '').replace('T',' ').slice(0,19))}</time><strong>${esc(item.client_name || '—')}</strong><span>${esc(item.method || '')} ${esc(item.path || '')}</span><span class="badge ${item.status < 400 ? 'done' : 'danger'}">${esc(String(item.status ?? ''))}</span>${changed ? `<details><summary>修改前后</summary><pre>${esc(JSON.stringify({before:item.before,after:item.after}, null, 2).slice(0,1800))}</pre></details>` : ''}</li>`;
    }).join('') || '<li class="activity-empty">还没有 AI 调用记录。</li>';
    const tokenBox = state.aiToken ? `<div class="ai-token-box" role="alert"><strong>新令牌（只显示一次）</strong><div class="ai-token-line"><code id="ai-new-token">${esc(state.aiToken)}</code><button type="button" class="button secondary" data-action="copy-ai-token" id="ai-copy-token">复制令牌</button></div><small>客户端：${esc(state.aiTokenClient || '—')}。关闭或刷新后无法再次查看，请立即保存。</small></div>` : '';
    return `<section class="panel data-panel full ai-access-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>${icon('shield')}AI 接入<span class="badge neutral">仅本机 · AI 令牌</span></div><button type="button" class="text-button" data-action="refresh-ai" ${state.aiLoading?'disabled':''}>${state.aiLoading?'读取中…':'刷新'}</button></div><p>供本机运行的 AI 平台读取和修改工程数据。使用独立 Bearer 令牌，不使用页面本地令牌；账号密码库不开放，V1 不允许删除。每次调用都会写入审计，修改会保存前后值。</p><div class="ai-endpoint"><span class="data-label">接口地址</span><code>${esc(location.origin + '/api/ai/v1')}</code><a class="text-button" href="/api/ai/v1/docs" target="_blank" rel="noopener">接口说明</a><a class="text-button" href="/api/ai/v1/openapi.json" target="_blank" rel="noopener">OpenAPI</a></div>${state.aiError?`<div class="inline-error action-error" role="alert">${esc(state.aiError)}</div>`:''}${tokenBox}<div class="ai-create-row"><input type="text" id="ai-client-name" maxlength="80" placeholder="AI 客户端名称，例如：本地 AI 助手"><button type="button" class="button secondary" data-action="create-ai-client" ${state.aiBusy?'disabled':''}>${state.aiBusy?'处理中…':'创建 AI 访问令牌'}</button><span class="data-caption">令牌可撤销；建议按 AI 工具分别创建。</span></div><div class="ai-client-list">${rows}</div><div class="ai-audit"><div class="data-label">最近 AI 调用</div><ul class="ai-audit-list">${auditRows}</ul></div></section>`;
  }

  function oneDrivePanelHTML() {
    const data = state.oneDrive;
    let body = '<div class="data-caption">正在读取 OneDrive 备份记录…</div>';
    if (data) {
      if (data.error || (data.message && !data.last)) {
        body = `<div class="inline-error action-error" role="alert">${esc(data.error || data.message)}</div>`;
      } else if (!data.configured) {
        body = '<div class="data-caption warning-caption">尚未检测到 OneDrive 备份文件夹。请确认本机 OneDrive 已登录并运行每日备份任务。</div>';
      } else if (!data.last) {
        body = `<div class="data-caption warning-caption">${esc(data.message || '尚未检测到 OneDrive 自动备份记录')}</div>`;
      } else {
        const last = data.last;
        const failed = last.status && last.status !== 'ok';
        body = `<div class="onedrive-status ${failed ? 'is-error' : ''}">
          <div><span class="data-label">最近一次</span><strong class="number">${esc(last.completed_at || '—')}</strong></div>
          <div><span class="data-label">备份文件</span><strong>${esc(last.zip_name || '—')}</strong></div>
          <div><span class="data-label">大小 / 保留</span><strong class="number">${esc(String(last.size_mb || 0))} MB · ${esc(String(last.kept_zip_count || 0))} 个</strong></div>
          <span class="badge ${failed ? 'danger' : 'done'}">${failed ? '备份异常' : '备份成功'}</span>
        </div>${last.error ? `<div class="inline-error action-error" role="alert">${esc(last.error)}</div>` : ''}`;
      }
    }
    return `<section class="panel data-panel full onedrive-backup-panel"><div class="panel-titlebar"><div class="panel-heading"><h3>${icon('backup')}OneDrive 自动备份</h3><span class="badge neutral">每日 18:30 · 保留 30 个</span></div><button type="button" class="text-button" data-action="refresh-onedrive" ${state.oneDriveLoading ? 'disabled' : ''}>${state.oneDriveLoading ? '读取中…' : '刷新状态'}</button></div><p>由本机计划任务生成完整 ZIP 备份并写入 OneDrive；这里只读取最近一次结果，不会上传任何数据。</p>${body}<div class="path-box onedrive-path">${esc(data?.folder || 'C:\\Users\\Administrator\\OneDrive\\通信工作台备份')}</div><div class="data-caption">换电脑时下载最新 ZIP，用下方“从 ZIP 导入恢复”即可。</div></section>`;
  }

  function zipImportPanelHTML() {
    const result = state.importResult;
    const restored = result && result.restore ? result.restore : null;
    const safetyName = restored ? String(restored.safety || '').split(/[\\/]/).pop() : '';
    return `<section class="panel data-panel full backup-import-panel"><h3>${icon('upload')}从 ZIP 导入恢复<span class="badge neutral">OneDrive / 迁移</span></h3><p>选择从 OneDrive 下载的 <code>telecom-backup-*.zip</code>。系统会先校验 ZIP 内容、数据库完整性和 schema 5，再自动备份当前数据，最后恢复；不支持加密 ZIP。</p><div class="backup-restore-row"><input type="file" id="import-backup-file" accept=".zip,application/zip" ${state.importBusy ? 'disabled' : ''}><button type="button" class="button secondary" data-action="import-backup-zip" ${state.importBusy ? 'disabled' : ''}>${state.importBusy ? '正在校验并恢复…' : '导入 ZIP 并恢复'}</button></div>${state.importError ? `<div class="inline-error action-error" role="alert">${esc(state.importError)}</div>` : ''}${restored ? `<div class="backup-result" role="status"><strong>ZIP 已导入并恢复</strong><br>源文件：${esc(result.source_filename || '—')}<br>恢复备份：<span class="number">${esc(restored.restored || '—')}</span><br>恢复前安全备份：<span class="number">${esc(safetyName || '—')}</span></div>` : ''}<div class="data-caption warning-caption">恢复会覆盖当前站点、节点、物料、账号密码库和附件；建议先关闭其他正在编辑的页面。</div></section>`;
  }

  let dataSection=0;
  function selectDataSection(index){
    dataSection=index;
    document.querySelectorAll('.data-grid > .data-panel').forEach((el,i)=>el.hidden=i!==index);
    document.querySelectorAll('.data-index button').forEach((el,i)=>el.setAttribute('aria-pressed',String(i===index)));
  }
  function mountDataIndex(){
    const grid=document.querySelector('.data-grid');
    const nav=document.createElement('nav');
    nav.className='data-index panel';
    grid.prepend(nav);
    grid.querySelectorAll(':scope > .data-panel').forEach((panel,index)=>{
      const btn=document.createElement('button');
      const heading=panel.querySelector('h3').cloneNode(true);
      heading.querySelectorAll('span,svg').forEach(el=>el.remove());
      btn.textContent=heading.textContent.trim();
      btn.onclick=()=>selectDataSection(index);
      nav.append(btn);
    });
    selectDataSection(dataSection);
  }
  function renderData() {
    if (state.activity === null && !state.activityLoading) void loadActivity();
    if (state.backups === null && !state.backupsLoading) void loadBackups();
    if (state.oneDrive === null && !state.oneDriveLoading) void loadOneDriveBackup();
    if (state.aiClients === null && !state.aiLoading) void loadAiAccess();
    const seed=state.meta.seed_info||{};
    const activity = state.activity || [];
    const activityRows = activity.length ? activity.map(item => `<li class="activity-row"><time class="number">${esc((item.at || '').replace('T',' ').slice(0,19))}</time><button type="button" class="record-name" data-action="activity-open-site" data-site="${esc(item.entity_id)}">${esc(item.summary || item.action)}</button></li>`).join('') : `<li class="activity-empty">${state.activityLoading ? '正在读取…' : '暂无变更记录；编辑站点后会在这里留下摘要。'}</li>`;
    const backups = state.backups || [];
    const backupOptions = backups.map((item, index) => {
      const when = String(item.created_at || '').replace('T', ' ').slice(0, 19) || item.name;
      const size = Number(item.size || 0);
      const mb = size >= 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`;
      return `<option value="${esc(item.name)}">${esc(when)} · ${mb} · ${Number(item.attachment_count || 0)} 个附件${index === 0 ? '（最新）' : ''}</option>`;
    }).join('');
    return pageHeader('05','数据与备份','数据只留在本机。真实备份、完整导出，不连接 Notion 或任何外网服务。')+
      `<div class="data-grid"><section class="panel data-panel full"><h3>${icon('database')}本地数据库<span class="badge done">本机存储 · 不上传</span>${helpTip("每次编辑通过同源接口写入 SQLite，不依赖浏览器缓存。关闭页面后，成功保存的内容仍保留在下方数据库中。")}</h3><div class="path-box" id="db-path">${esc(state.meta.db_path||'服务未提供数据库路径')}</div><dl class="data-info"><dt>当前档案</dt><dd>${state.sites.length} 条来源档案 · ${state.projects.length} 个项目 · ${state.nodes.length} 个固定流程节点</dd></dl><details><summary>导入来源与版本</summary><dl class="data-info"><dt>初始导入</dt><dd>${esc(seed.task_records??'—')} 条任务档案 + ${esc(seed.unassigned_records??'—')} 条未归属候选记录（初版 ${esc(seed.candidate_sites??'—')} 条候选流程记录）</dd><dt>统计与身份</dt><dd>${esc(seed.note||'按来源任务建档，不代表核验后的物理站点数')}；来源证据保留在每条档案中。</dd><dt>存储版本</dt><dd>Schema ${esc(state.meta.schema_version??'—')} · 服务日期 ${esc(today())}</dd></dl></details></section>
      <section class="panel data-panel"><h3>${icon('backup')}创建本地备份</h3><p>使用 SQLite 一致性备份，同时保留已有本地附件。备份完成后显示实际保存位置，不上传云端。</p><button type="button" class="button primary" data-action="backup" ${state.backupBusy?'disabled':''}>${icon('backup')}${state.backupBusy?'正在备份…':'立即创建备份'}</button>${state.backup?`<div class="backup-result" role="status"><strong>备份已完成</strong><br>${esc(state.backup.path)}<br><span class="number">${esc(state.backup.created_at||'')}</span></div>`:''}${state.backupError?`<div class="inline-error action-error" role="alert">${esc(state.backupError)}<br>请检查本地磁盘后点击“立即创建备份”重试。</div>`:''}<div class="data-caption">以接口返回的实际备份路径为准。</div></section>
      <section class="panel data-panel"><h3>${icon('clock')}备份保留策略</h3><p>最近 10 天每天保留 1 份、每个自然月保留 1 份，备份总数最多 40 份；升级快照全保留。清理只删除本目录内确认含数据库文件的直接子目录。</p><div class="backup-retention-actions"><button type="button" class="button secondary" data-action="preview-backup-prune" ${state.backupPruneBusy?'disabled':''}>${state.backupPruneBusy?'计算中…':'预览可清理'}</button><button type="button" class="button secondary" data-action="run-backup-prune" ${state.backupPruneBusy?'disabled':''}>清理旧备份</button></div>${state.backupPrune?`<div class="backup-prune-result" role="status"><strong>${state.backupPrune.dry_run?'可清理':'已清理'} ${Number(state.backupPrune.delete_count||0)} 份</strong><span class="number">约 ${((Number(state.backupPrune.reclaim_bytes||0))/1024/1024).toFixed(1)} MB</span>${(state.backupPrune.candidates||[]).length?`<ul>${state.backupPrune.candidates.slice(0,8).map(item=>`<li>${esc(item.name)}</li>`).join('')}</ul>`:''}</div>`:''}${state.backupPruneError?`<div class="inline-error action-error" role="alert">${esc(state.backupPruneError)}</div>`:''}<div class="data-caption warning-caption">清理不可撤销，请先预览候选列表。</div></section>
      <section class="panel data-panel"><h3>${icon('download')}导出全部档案</h3><p>将当前数据库的全部站点与节点导出为 UTF-8 CSV，便于本机 Excel 打开核对。不受页面筛选影响，不导出重复的原始来源子记录。</p>${exportButton()}<div class="data-caption">完整导出 · UTF-8 BOM · 表格公式文本安全处理</div></section>
      <section class="panel data-panel full backup-restore-panel"><h3>${icon('backup')}从本地备份恢复</h3><p>恢复会用所选备份覆盖当前数据库和附件；恢复前会自动再创建一次当前数据的安全备份，不会上传云端。</p><div class="backup-restore-row"><select id="restore-backup-select" aria-label="选择本地备份" ${!backups.length?'disabled':''}>${backupOptions||'<option value="">暂无可用备份</option>'}</select><button type="button" class="button secondary" data-action="restore-backup" ${state.restoreBusy||!backups.length?'disabled':''}>${state.restoreBusy?'正在恢复…':'恢复所选备份'}</button><button type="button" class="text-button" data-action="refresh-backups" ${state.backupsLoading?'disabled':''}>${state.backupsLoading?'读取中…':'刷新列表'}</button></div>${state.restoreError?`<div class="inline-error action-error" role="alert">${esc(state.restoreError)}</div>`:''}<div class="data-caption warning-caption">恢复会覆盖当前站点、节点、物料和附件；确认前不会执行。建议恢复前关闭其他正在编辑的页面。</div></section>
      ${oneDrivePanelHTML()}
      ${zipImportPanelHTML()}
      ${aiAccessPanelHTML()}
      <section class="panel data-panel full"><div class="panel-titlebar"><div class="panel-heading"><h3>${icon('clock')}最近变更</h3><span class="badge neutral">最近 30 条</span></div><button type="button" class="text-button" data-action="refresh-activity">刷新</button></div><p>每次保存站点字段或节点状态都会留下摘要；完整原值保存在数据库，便于追溯批量修改。</p><ul class="activity-list">${activityRows}</ul></section>
      <section class="panel data-panel full"><h3>${icon('shield')}本地使用约定</h3><p>字段与节点状态自动保存，不设登录、权限或审批。节点“办理日期”记录系统报送办理日期，“现场实际完工日期”独立记录。待核对不代表未完成。需要离开页面时，请确认右上方没有待保存或失败提示。</p><button type="button" class="button secondary" data-action="new-project">${icon('plus')}新增项目</button></section></div>`;
  }

  function openImportSites() {
    $('import-sites-result').innerHTML = '';
    $('import-sites-file').value = '';
    $('import-sites-submit').disabled = false;
    $('import-sites-dialog').showModal();
  }
  async function submitImportSites() {
    const file = $('import-sites-file').files && $('import-sites-file').files[0];
    const box = $('import-sites-result');
    if (!file) { box.innerHTML = '<p class="inline-error" role="alert">请先选择 .xlsx 文件。</p>'; return; }
    if (!/\.xlsx$/i.test(file.name)) { box.innerHTML = '<p class="inline-error" role="alert">只支持 .xlsx 文件，请使用下载的模板。</p>'; return; }
    $('import-sites-submit').disabled = true;
    box.innerHTML = '<p>正在读取并导入，请稍候…</p>';
    try {
      const response = await fetch('/api/sites/import', {method: 'POST', headers: {'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'X-Local-Token': state.token}, body: await file.arrayBuffer()});
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw Error(data.error || ('导入失败：HTTP ' + response.status));
      const rows = (data.skipped || []).map(item => `<li>第 ${esc(String(item.row))} 行 · ${esc(item.name || '（无名称）')}：${esc(item.reason || '跳过')}</li>`).join('');
      box.innerHTML = `<p><strong>成功新增 ${esc(String(data.created_count))} 个站点</strong>，跳过 ${esc(String(data.skipped_count))} 行。</p>` + (rows ? `<details><summary>查看跳过明细</summary><ul>${rows}</ul></details>` : '');
      await bootstrap();
      renderPreserveFilter();
      toast(`批量导入完成：新增 ${data.created_count ?? 0} 个站点`);
    } catch (error) {
      box.innerHTML = `<p class="inline-error" role="alert">${esc(error.message)}</p>`;
    } finally {
      $('import-sites-submit').disabled = false;
    }
  }
  // Deletion is hidden immediately and committed after a short undo window.
  async function commitPendingDelete() {
    const task=pendingDelete;
    if(!task)return true;
    pendingDelete=null;
    clearTimeout(task.timer);
    try {
      const data=task.ids.length===1
        ?await api(`/api/sites/${encodeURIComponent(task.ids[0])}`,{method:'DELETE'})
        :await api('/api/sites/delete-batch',{method:'POST',body:JSON.stringify({ids:task.ids})});
      state.pendingDeleteIds=new Set();
      invalidateLedgerServer();
      toast(`已删除 ${task.ids.length} 条站点${data.backup?`；删除前备份：${data.backup}`:''}`);
      renderPreserveFilter();
      return true;
    } catch(error) {
      state.pendingDeleteIds=new Set();
      for(const site of task.sites){
        if(!state.sites.some((item)=>item.id===site.id))state.sites.push(site);
      }
      invalidateLedgerServer();
      renderPreserveFilter();
      toast(error.message,true);
      if(task.fromDrawer&&task.ids.length===1)void openSite(task.ids[0],'','page');
      return false;
    }
  }
  function undoPendingDelete() {
    const task=pendingDelete;
    if(!task)return;
    pendingDelete=null;
    clearTimeout(task.timer);
    state.pendingDeleteIds=new Set();
    for(const site of task.sites){
      if(!state.sites.some((item)=>item.id===site.id))state.sites.push(site);
    }
    renderPreserveFilter();
    toast(`已撤销删除，保留 ${task.sites.length} 条站点`);
  }
  async function deleteSites(ids, fromDrawer=false) {
    if(!ids.length)return;
    const name=fromDrawer?siteById(ids[0])?.name:'';
    const label=fromDrawer?`删除站点“${name||''}”？`:`删除选中的 ${ids.length} 条站点档案？`;
    if(!window.confirm(`${label}\n\n删除会一并移除该站点的流程节点、来源子记录和本地附件。删除后 30 秒内可撤销；超过 30 秒将自动删除并创建本地备份。`))return;
    if([...queues.values()].some((q)=>q.inFlight||hasPatch(q.pending)||q.error)){toast('仍有修改未保存或保存失败，请先处理后再删除。',true);return;}
    if(pendingDelete) await commitPendingDelete();
    const sites=ids.map((id)=>siteById(id)).filter(Boolean);
    for(const id of ids){state.sites=state.sites.filter((s)=>s.id!==id);drafts.delete(id);queues.delete(id);}
    state.bulk={mode:false,ids:new Set()};
    state.pendingDeleteIds=new Set(ids);
    // 已移除的站点不再建保存队列。关闭时仍要恢复底页交互和面包屑。
    state.selected=null;
    if(fromDrawer&&$('site-drawer').open)closeSite();
    renderPreserveFilter();
    pendingDelete={ids:[...ids],sites,timer:null,fromDrawer};
    showUndoToast(`已移除 ${ids.length} 条站点，30 秒内可撤销`,undoPendingDelete);
    pendingDelete.timer=setTimeout(()=>{void commitPendingDelete();},DELETE_UNDO_MS);
  }  let globalSearchResults = [];
  let globalSearchIndex = 0;
  function globalSearchMark(text, query) {
    const value = String(text ?? '');
    if (!query) return esc(value);
    const index = value.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
    if (index < 0) return esc(value);
    return esc(value.slice(0, index)) + '<mark>' + esc(value.slice(index, index + query.length)) + '</mark>' + esc(value.slice(index + query.length));
  }
  function openGlobalSearch() {
    const dialog = $('global-search-dialog'); if (!dialog) return;
    $('global-search-input').value = '';
    renderGlobalSearch('');
    dialog.showModal();
    $('global-search-input').focus();
  }
  function closeGlobalSearch() {
    const dialog = $('global-search-dialog');
    if (dialog?.open) dialog.close();
  }
  function renderGlobalSearch(rawQuery) {
    const query = String(rawQuery || '').trim();
    const lower = query.toLocaleLowerCase();
    const sites = state.sites.filter(site => !lower || [site.name, site.code, projectName(site.project_id), engineeringType(site), constructionCompanies(site).join(' ')].join(' ').toLocaleLowerCase().includes(lower)).sort((a,b)=>String(b.updated_at||'').localeCompare(String(a.updated_at||''))).slice(0, query ? 8 : 6);
    const projects = state.projects.filter(project => lower && [project.name, project.code].join(' ').toLocaleLowerCase().includes(lower)).slice(0, 5);
    const documents = (state.materialDocs || []).filter(doc => lower && [doc.number, doc.person, doc.notes, (doc.lines || []).map(line => [line.material_name,line.spec].join(' ')).join(' ')].join(' ').toLocaleLowerCase().includes(lower)).slice(0, 5);
    globalSearchResults = [
      ...sites.map(site => ({kind:'site',id:site.id,title:site.name||'未命名站点',meta:[projectName(site.project_id),engineeringType(site),constructionCompanies(site).join('、')].filter(Boolean).join(' · '),badge:'站点'})),
      ...projects.map(project => ({kind:'project',id:project.id,title:project.name,meta:[project.code,`${state.sites.filter(site=>site.project_id===project.id).length} 个站点`].filter(Boolean).join(' · '),badge:'项目'})),
      ...documents.map(doc => ({kind:'material',id:doc.id,title:doc.number||'未编号物资单据',meta:[doc.person,(doc.lines||[]).map(line=>line.material_name).filter(Boolean).slice(0,3).join('、')].filter(Boolean).join(' · '),badge:'物资'})),
    ];
    globalSearchIndex = 0;
    const group = (title,items) => items.length ? `<div class="global-search-group"><h3>${title}<span>${items.length}</span></h3>${items.map(item => {const index = globalSearchResults.findIndex(result => result.kind===item.kind && result.id===item.id);return `<button type="button" class="global-search-result ${index===globalSearchIndex?'is-active':''}" data-action="global-result" data-global-result="${index}" role="option"><span class="global-search-kind">${item.badge}</span><span class="global-search-copy"><strong>${globalSearchMark(item.title,query)}</strong><small>${globalSearchMark(item.meta,query)}</small></span><span class="global-search-open">打开</span></button>`;}).join('')}</div>` : '';
    const body = query
      ? group('站点',globalSearchResults.filter(item=>item.kind==='site')) + group('项目',globalSearchResults.filter(item=>item.kind==='project')) + group('物资单据',globalSearchResults.filter(item=>item.kind==='material'))
      : group('最近更新',globalSearchResults.filter(item=>item.kind==='site'));
    $('global-search-results').innerHTML = body || `<div class="global-search-empty">没有匹配的站点、项目或物资单据。<br><span>试试站点编码、项目名称或施工单位。</span></div>`;
  }
  function moveGlobalSearch(delta) {
    if (!globalSearchResults.length) return;
    globalSearchIndex = (globalSearchIndex + delta + globalSearchResults.length) % globalSearchResults.length;
    document.querySelectorAll('.global-search-result').forEach((item,index)=>{item.classList.toggle('is-active',index===globalSearchIndex);if(index===globalSearchIndex)item.scrollIntoView({block:'nearest'});});
  }
  function openGlobalSearchResult(index) {
    const item = globalSearchResults[index]; if (!item) return;
    closeGlobalSearch();
    if (item.kind === 'site') openSite(item.id);
    else if (item.kind === 'project') openProjectDetail(item.id);
    else if (item.kind === 'material') void materials.open(item.id);
  }
  function openDetail(nodeId, project) {
    closeProjectPicker(false);
    state.detail={nodeId,project,mode:state.mode,scope:Array.isArray(state.project)?[...state.project]:state.project,keyword:state.keyword};
    renderDetail();$('detail-dialog').showModal();
  }
  function renderDetail() {
    if(!state.detail)return;
    const d=state.detail;const n=nodeById(d.nodeId);
    const sites=d.siteIds?d.siteIds.map((id)=>siteById(id)).filter(Boolean):state.sites.filter((s)=>projectMatches(s,d.scope)&&keywordMatches(s,d.keyword)&&(d.project==='all'||projectMatches(s,d.project))&&matchesMode(s.nodes[d.nodeId].status,d.mode));
    $('detail-title').textContent=d.heading?`${d.heading} · ${sites.length} 条`:`${n?.label||'节点'} · ${MODES[d.mode]} ${sites.length} 条`;
    const scope=projectScopeLabel(d.project==='all'?d.scope:d.project);
    const detailHeaders = d.chartDetail
      ? d.chartDetail.columns.map(column => `<th>${esc(column.label)}</th>`).join('')
      : '<th>节点状态</th><th>办理日期</th>';
    $('detail-body').innerHTML=`<p class="detail-description">${d.description?esc(d.description):`精确范围：${esc(scope)} / ${esc(n?.label)} / ${MODES[d.mode]}${d.keyword?` / 搜索“${esc(d.keyword)}”`:''}。${d.mode==='pending'?'仅未开始 + 办理中，不含待核对。':''} 点击站点继续编辑，成功保存后明细实时更新。`}</p>${sites.length?`<div class="table-wrap"><table class="ledger-table${d.siteIds?' dashboard-detail-table':''}"><thead><tr><th>站点工程名称 / 编码</th><th>项目归属</th>${detailHeaders}<th aria-label="操作"></th></tr></thead><tbody>${d.siteIds?dashboardDetailRows(sites,d.chartDetail):siteRows(sites,d.nodeId)}</tbody></table></div>`:empty('此筛选下没有档案','该节点当前没有符合项目、关键词及状态条件的记录。')}`;
  }
  function mergePatch(target, incoming) {
    for(const [key,value] of Object.entries(incoming)) {
      if(key==='nodes'){target.nodes ||= {};for(const [id,fields] of Object.entries(value)){target.nodes[id]={...(target.nodes[id]||{}),...fields};}}
      else target[key]=value;
    }
    return target;
  }
  function getQueue(id) {
    if(!queues.has(id))queues.set(id,{pending:{},inFlight:false,timer:null,error:'',sent:null});
    return queues.get(id);
  }
  function hasPatch(patch){return Object.keys(patch).length>0;}
  function setPersistedSite(site) {
    invalidateLedgerServer();
    const index=state.sites.findIndex((s)=>s.id===site.id);
    if(index<0)state.sites.push(site);else state.sites[index]=site;
    renderPreserveFilter();
    materials.refreshSiteOptions();
    if($('detail-dialog').open)renderDetail();
  }
  function queueEdit(id, patch, immediate=false) {
    const q=getQueue(id);const draft=drafts.get(id)||clone(siteById(id));drafts.set(id,mergePatch(draft,clone(patch)));
    mergePatch(q.pending,patch);clearTimeout(q.timer);q.timer=null;
    if(!q.error) {
      if(immediate)void pump(id);else q.timer=setTimeout(()=>{q.timer=null;void pump(id);},600);
    }
    updateSaveStatus();
  }
  async function pump(id) {
    const q=getQueue(id);
    if(q.inFlight||q.error||!hasPatch(q.pending))return;
    clearTimeout(q.timer);q.timer=null;
    const patch=q.pending;q.pending={};q.inFlight=true;q.sent=patch;updateSaveStatus();
    try {
      const data=await api(`/api/sites/${encodeURIComponent(id)}`,{method:'PATCH',body:JSON.stringify(patch)});
      if(!data.site||data.site.id!==id)throw new Error('保存响应缺少匹配的站点档案，未确认保存。');
      // Preserve any attachment uploaded while this PATCH was in flight.
      const current=siteById(id);const received=data.site;
      for(const a of current?.attachments||[])if(!(received.attachments||[]).some((x)=>x.id===a.id))(received.attachments ||= []).push(a);
      setPersistedSite(received);
      if(!hasPatch(q.pending))drafts.set(id,clone(received));
      q.error='';
    } catch(error) {
      // Put failed fields back first; newer queued edits always win.
      q.pending=mergePatch(clone(patch),q.pending);q.error=error.message;
    } finally {
      q.inFlight=false;q.sent=null;updateSaveStatus();
      if(q.error||!hasPatch(q.pending)){const waiters=q.waiters||[];q.waiters=[];for(const waiter of waiters){if(q.error)waiter.reject(new Error(`仍有修改保存失败：${q.error}。请先点击顶部重试保存。`));else waiter.resolve();}}
      if(!q.error&&hasPatch(q.pending)&&!q.timer)void pump(id);
    }
  }
  function retrySave(id) {
    const q=getQueue(id);q.error='';clearTimeout(q.timer);q.timer=null;void pump(id);
  }
  function updateSaveStatus() {
    let errors=0,busy=0;
    for(const q of queues.values()){if(q.error)errors++;else if(q.inFlight||hasPatch(q.pending))busy++;}
    const materialStatus=materials.saveSummary();errors+=materialStatus.errors;busy+=materialStatus.busy;
    const global=$('global-save');global.hidden=!queues.size&&!materialStatus.touched;global.disabled=!errors;
    global.className=`save-state ${errors?'error':busy?'saving':''}`;
    global.textContent=errors?`${errors} 条保存失败 · 点击重试`:busy?'正在自动保存…':'所有更改已保存';
    global.title=errors?'重试所有失败的站点保存':'编辑内容自动写入本地数据库';
    if(state.selected) {
      const q=getQueue(state.selected);const el=$('drawer-save-state');
      el.textContent=q.error?`保存失败：${q.error}`:q.inFlight?'正在写入本地数据库…':hasPatch(q.pending)?'等待自动保存…':'已保存到本地';
      el.style.color=q.error?'var(--red)':q.inFlight||hasPatch(q.pending)?'var(--blue)':'var(--green)';
      $('drawer-retry').hidden=!q.error;
    }
    updateResourceNameControl();
  }
  function field(id,label,value,kind='text',extra='') {
    const nameField=id==='name';
    const useTextarea=kind==='textarea'||nameField;
    const cls=nameField?'name-field':(kind==='textarea'?'full':'');
    const placeholder=id==='notes'||String(extra).includes('placeholder=')?'':' placeholder="未填写"';
    if(useTextarea)return `<div class="form-field ${cls}"><label for="site-${id}">${label}</label><textarea id="site-${id}" data-field="${id}" rows="2"${placeholder} ${extra}>${esc(value)}</textarea></div>`;
    return `<div class="form-field ${cls}"><label for="site-${id}">${label}</label><input id="site-${id}" type="${kind}" data-field="${id}" value="${esc(value)}"${placeholder} ${extra}></div>`;
  }
  function resourceNameEditor(site) {
    // An unset independent name is explicitly a reference, not evidence of a name in the external system.
    const value=typeof site.resource_entry_name==='string'?site.resource_entry_name:(site.name||'');
    const isDefault=site.resource_entry_name_is_default!==false;
    return `<div class="resource-entry-name"><div class="resource-name-heading"><label for="site-resource_entry_name">资管录入名称</label><span id="resource-name-origin" data-default="${isDefault}" aria-live="polite">${isDefault?'默认参考站点工程名称，可单独修改':'已单独设置，不影响站点工程名称'}</span></div><div class="resource-entry-name-row"><textarea id="site-resource_entry_name" data-field="resource_entry_name" rows="2" maxlength="1000" aria-describedby="resource-name-origin" placeholder="输入资管系统实际录入名称…">${esc(value)}</textarea><button type="button" id="copy-resource-entry-name" class="button secondary" data-action="copy-resource-entry-name" ${!value.trim()?'disabled':''}>${icon('copy')}复制名称</button></div></div>`;
  }
  function updateResourceNameControl() {
    const input=$('site-resource_entry_name'),origin=$('resource-name-origin'),button=$('copy-resource-entry-name');
    if(!state.selected||!input||!origin||!button)return;
    const isDefault=drafts.get(state.selected)?.resource_entry_name_is_default!==false;
    const label=isDefault?'默认参考站点工程名称，可单独修改':'已单独设置，不影响站点工程名称';
    if(origin.textContent!==label)origin.textContent=label;
    origin.dataset.default=String(isDefault);button.disabled=!input.value.trim();
  }
  async function copyResourceEntryName() {
    const input=$('site-resource_entry_name');
    if(!state.selected||!input||!input.value.trim())return;
    const value=input.value;
    try {
      await navigator.clipboard.writeText(value);
      toast('资管录入名称已复制');return;
    } catch(_) { /* Some local browser policies refuse Clipboard API; retain a manual-copy route. */ }
    if(!input.isConnected){toast('复制未完成，请重新打开站点后复制名称。',true);return;}
    input.focus({preventScroll:true});input.select();input.setSelectionRange(0,input.value.length);
    try {if(document.execCommand('copy')){toast('资管录入名称已复制');return;}}catch(_){}
    toast('未能自动复制，名称已选中，请按 Ctrl+C 复制。',true);
  }
  const DESIGN_STATUSES = {na: '不涉及', not_started: '未开始', in_progress: '办理中', done: '已完成'};
  const designStatus = site => Object.prototype.hasOwnProperty.call(DESIGN_STATUSES, site.design_change_status) ? site.design_change_status : 'na';
  function designChangeMark(site) {
    const status = designStatus(site);
    if (status === 'na') return '';
    const kind = status === 'done' ? 'done' : status === 'in_progress' ? 'pending' : 'unknown';
    const label = status === 'done' ? '设计变更已完成' : `设计变更 · ${DESIGN_STATUSES[status]}`;
    const date = site.design_change_date ? ` · ${esc(site.design_change_date)}` : '';
    return `<span class="badge ${kind} design-change-mark" data-testid="design-change-mark" title="${esc((label + date).replace(/<[^>]+>/g, ''))}">${esc(label)}</span>`;
  }
  function designChangeEditor(site) {
    const status = designStatus(site);
    const ticket = site.design_ticket || {};
    const overdue = ticket.due_date && status !== 'done' && ticket.due_date < today();
    return `<div class="node-editor design-change-editor" data-design-editor="design" data-design-site="${esc(site.id)}"><div class="node-editor-head"><div class="node-editor-name"><span>02B</span>设计变更</div><span class="node-editor-state" data-design-state><i class="node-status-dot ${esc(status)}"></i>${DESIGN_STATUSES[status]}${overdue?' · 已逾期':''}</span></div><div class="design-change-grid"><div class="form-field"><label for="design-change-status">变更状态</label><select id="design-change-status" data-field="design_change_status" aria-label="设计变更状态">${Object.entries(DESIGN_STATUSES).map(([key,label])=>`<option value="${key}" ${status===key?'selected':''}>${label}</option>`).join('')}</select></div><div class="form-field"><label for="design-change-date">变更日期</label><input type="date" id="design-change-date" data-field="design_change_date" value="${esc(site.design_change_date||'')}" aria-label="设计变更日期"></div><div class="form-field"><label for="design-change-owner">负责人</label><input type="text" id="design-change-owner" data-ticket-field="owner" value="${esc(ticket.owner||'')}" maxlength="100" placeholder="未指派" aria-label="设计变更负责人"></div><div class="form-field"><label for="design-change-due">完成时限</label><input type="date" id="design-change-due" data-ticket-field="due_date" value="${esc(ticket.due_date||'')}" aria-label="设计变更完成时限"></div><div class="form-field"><label for="design-change-cost">预计费用</label><input type="number" id="design-change-cost" data-ticket-field="cost" value="${esc(ticket.cost||'')}" min="0" step="0.01" placeholder="未估算" aria-label="设计变更预计费用"></div><div class="form-field"><label for="design-change-ticket">变更单号</label><input type="text" id="design-change-ticket" data-ticket-field="ticket_no" value="${esc(ticket.ticket_no||'')}" maxlength="100" placeholder="可选" aria-label="设计变更单号"></div><div class="form-field design-ticket-note"><label for="design-change-note">变更说明</label><input type="text" id="design-change-note" data-field="design_change_note" value="${esc(site.design_change_note||'')}" maxlength="500" placeholder="变更单号或简要说明" aria-label="设计变更说明"></div></div><p class="input-help">设计变更发生在开工之后、完工之前；仅个别站点发生，默认“不涉及”，不参与整体流程完成度统计。负责人、时限和费用用于闭环跟踪。</p></div>`;
  }

  function drawerNodeGroupsHTML(site) {
    const order=[...new Set(state.nodes.map(n=>n.group))];
    return order.map(group=>{
      const cards=state.nodes.map((n,i)=>n.group===group?`${nodeEditor(n,i,site)}${n.id==='start'?`<details class="design-fold"><summary>设计变更 · ${esc(DESIGN_STATUSES[designStatus(site)]||'无')}　展开</summary>${designChangeEditor(site)}</details>`:''}`:'').join('');
      return `<section class="node-group node-group-${esc(group)}" data-node-group="${esc(group)}"><div class="node-group-title">${GROUPS[group]||esc(group)}</div>${cards}</section>`;
    }).join('');
  }
  function nodeEditor(n,i,site) {
    const item=site.nodes[n.id],hideDate=n.id==='resources'||n.id==='archive';
    const deadlineNode=n.id==='completion'||n.id==='acceptance'||n.id==='settlement';
    const autoDue=COMPUTED_DUE_NODES.has(n.id)?computedNodeDue(site,n.id):'';
    const effective=nodeEffectiveDue(site,n.id);
    const overdue=effective && effective<today() && item.status!=='done';
    const controls=`<div class="node-editor-grid node-editor-grid-inline ${hideDate?'node-editor-grid-no-date':''}${deadlineNode?' node-editor-grid-with-deadline':''}"><div class="form-field"><label for="node-${esc(n.id)}-status">节点状态</label><select id="node-${esc(n.id)}-status" name="${esc(n.id)}-status" data-node="${esc(n.id)}" data-node-field="status" aria-label="${esc(n.label)}状态">${Object.entries(STATUSES).map(([k,v])=>`<option value="${k}" ${item.status===k?'selected':''}>${v}</option>`).join('')}</select></div>${hideDate?'<span></span>':`<div class="form-field"><label for="node-${esc(n.id)}-date">办理日期</label><input id="node-${esc(n.id)}-date" type="date" value="${esc(item.date)}" data-node="${esc(n.id)}" data-node-field="date" aria-label="${esc(n.label)}办理日期"></div>`}<div class="form-field node-note"><label class="input-help" for="node-${esc(n.id)}-note">简短说明</label><input id="node-${esc(n.id)}-note" type="text" value="${esc(item.note)}" data-node="${esc(n.id)}" data-node-field="note" aria-label="${esc(n.label)}简短说明"></div><div class="due-cell ${overdue?'overdue':''}">${deadlineNode?`<div class="form-field node-deadline-field"><label for="node-${esc(n.id)}-due_date">截止日期</label><input id="node-${esc(n.id)}-due_date" type="date" value="${esc(item.due_date||'')}" data-node="${esc(n.id)}" data-node-field="due_date" aria-label="${esc(n.label)}截止日期"></div>`:''}${autoDue?`<small title="规则自动计算，手填优先">${esc(autoDue)} 自动</small>`:''}</div></div>`;
    const content=n.id==='materials'?`${materials.siteHTML(site.id)}<div class="material-usage-inline" id="site-material-usage"></div><details class="material-node-settings"><summary>手动流程设置</summary>${controls}</details>`:n.id==='resources'?`${controls}${resourceNameEditor(site)}`:controls;
    return `<div class="node-editor" data-node-editor="${esc(n.id)}" data-node-status="${esc(item.status)}"><div class="node-editor-head"><div class="node-editor-name"><span>${String(i+1).padStart(2,'0')}</span>${esc(n.label)}</div><span class="node-editor-state" data-node-state="${esc(n.id)}"><i class="node-status-dot ${esc(item.status)}"></i>${STATUSES[item.status]}</span></div>${content}</div>`;
  }
  function updateWorkflowInfo(site) {
    const info=$('drawer-body').querySelector('.workflow-info');
    if(!info)return;
    const variance=siteUsageVariance(site);
    const usageTab=$('drawer-page-tabs').querySelector('[data-section=materials]');
    usageTab.dataset.difference=variance.length?'差异 '+variance.length:'';
    const fields=[['派单日期',site.dispatch_date],['立项日期',site.initiation_date],['现场完工',site.actual_completed_at],['施工单位',site.construction_company],['问题站点',PROBLEM_STATUSES[site.problem_status]]];
    const differences=variance.map(v=>{
      const spec=String(v.spec||'').split('|').find(part=>/^\d+芯$/.test(part));
      const title=[v.material_name,v.spec,usageVarianceText(v)].filter(Boolean).join(' · ');
      return `<div class="usage-difference" title="${esc(title)}">
        <strong class="clip" title="${esc(title)}">${esc([v.material_name,spec].filter(Boolean).join(' '))}</strong>
        <span>申领 ${formatUsageNumber(v.planned)} · 实际 ${formatUsageNumber(v.actual)} ${esc(v.unit)}</span>
        <span class="badge unknown">差异 ${v.diff>0?'+':''}${formatUsageNumber(v.diff)} ${esc(v.unit)}</span>
      </div>`;
    }).join('');
    info.innerHTML=`<section class="drawer-section">
      <h3>站点信息<button type="button" class="text-button" data-action="site-page-section" data-section="base">编辑 →</button></h3>
      ${fields.map(([label,value])=>`<div>${label}<span class="clip" title="${esc(value)}">${esc(value||'')}</span></div>`).join('')}
    </section><section class="drawer-section">
      <h3>用料<button type="button" class="text-button" data-action="site-page-section" data-section="materials">查看 →</button></h3>
      ${differences||'暂无差异'}
    </section><section class="drawer-section"><h3>备注</h3>${esc(site.notes||'')}</section>`;
  }
  function labelNodeRows(body,site) {
    for(const n of state.nodes){
      const row=body.querySelector(`[data-node-editor="${CSS.escape(n.id)}"]`);
      if(!row)continue;
      row.title=`${n.label} · ${STATUSES[site.nodes[n.id].status]}`;
      const cell=row.querySelector('.due-cell');
      const due=nodeEffectiveDue(site,n.id);
      cell.classList.toggle('overdue',!!due && due<today() && site.nodes[n.id].status!=='done');
      if(!COMPUTED_DUE_NODES.has(n.id))continue;
      const date=computedNodeDue(site,n.id);
      const auto=cell.querySelector('small');
      if(auto)auto.textContent=date?date+' 自动':'';
      else if(date){
        if(!cell.querySelector('input'))cell.textContent='';
        const hint=document.createElement('small');
        hint.title='规则自动计算，手填优先';
        hint.textContent=date+' 自动';
        cell.append(hint);
      }
    }
  }
  function drawerNavSites() {
    if (!['ledger', 'unassigned'].includes(state.view)) return [];
    return sortedLedgerSites(ledgerSites());
  }
  function updateDrawerNav() {
    const nav = $('drawer-nav'); if (!nav) return;
    const list = drawerNavSites();
    const index = list.findIndex(site => site.id === state.selected);
    if (index < 0) { nav.hidden = true; return; }
    nav.hidden = false;
    $('drawer-nav-pos').textContent = `${index + 1} / ${list.length}`;
    nav.querySelector('[data-action=site-prev]').disabled = index === 0;
    nav.querySelector('[data-action=site-next]').disabled = index === list.length - 1;
  }
  async function navigateSite(delta) {
    if (!state.selected) return;
    const list = drawerNavSites();
    const index = list.findIndex(site => site.id === state.selected);
    const target = list[index + delta];
    if (index < 0 || !target) return;
    const id = state.selected;
    const q = getQueue(id);
    clearTimeout(q.timer); q.timer = null;
    try {
      if (q.error) throw new Error('当前记录仍有保存失败，请先重试保存。');
      if (q.inFlight || hasPatch(q.pending)) {
        await new Promise((resolve, reject) => {
          (q.waiters ||= []).push({resolve, reject});
          if (!q.inFlight) void pump(id);
        });
      }
    } catch (error) {
      toast(error.message, true);
      return;
    }
    const nextPage = Math.floor((index + delta) / ledgerPageSize()) + 1;
    if (nextPage !== state.page) { state.page = nextPage; renderPreserveFilter(); }
    openSite(target.id);
  }
  function materialUsageKey(item) {
    return [String(item.material_name || '').trim(), String(item.spec || '').trim(), String(item.unit || '').trim()].join('\u0001');
  }
  function materialCatalog() {
    const catalog = new Map();
    for (const doc of (state.materialDocs || [])) {
      if (doc.status === 'voided') continue;
      for (const line of (doc.lines || [])) {
        const name = String(line.material_name || '').trim();
        if (!name) continue;
        const spec = String(line.spec || '').trim();
        const unit = String(line.unit || '').trim();
        catalog.set(materialUsageKey({material_name:name,spec,unit}), {material_name:name,spec,unit});
      }
    }
    return [...catalog.values()];
  }
  function siteAllocatedMaterials(siteId) {
    const result = new Map();
    for (const doc of (state.materialDocs || [])) {
      if (doc.status === 'voided') continue;
      for (const line of (doc.lines || [])) {
        for (const allocation of (line.allocations || [])) {
          if (allocation.site_id !== siteId) continue;
          const name = String(line.material_name || '').trim();
          if (!name) continue;
          const key = materialUsageKey({material_name:name,spec:line.spec,unit:line.unit});
          const current = result.get(key) || {material_name:name,spec:String(line.spec||'').trim(),unit:String(line.unit||'').trim(),planned:0};
          current.planned += Number.parseFloat(allocation.quantity || line.quantity || 0) || 0;
          result.set(key, current);
        }
      }
    }
    return result;
  }
  function formatUsageNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '0';
    return String(Number(number.toFixed(3)));
  }
  function siteUsageVariance(site) {
    const confirmed = (site.material_usages || []).filter(item => item.status === 'confirmed');
    if (!confirmed.length) return [];
    const actual = new Map();
    for (const usage of confirmed) {
      const key = materialUsageKey(usage);
      const current = actual.get(key) || {material_name:usage.material_name,spec:usage.spec,unit:usage.unit,actual:0};
      current.actual += Number.parseFloat(usage.quantity || 0) || 0;
      actual.set(key, current);
    }
    const planned = siteAllocatedMaterials(site.id);
    const keys = new Set([...actual.keys(), ...planned.keys()]);
    const rows = [];
    for (const key of keys) {
      const a = actual.get(key) || {material_name:'',spec:'',unit:'',actual:0};
      const p = planned.get(key) || {material_name:a.material_name,spec:a.spec,unit:a.unit,planned:0};
      const diff = a.actual - p.planned;
      if (Math.abs(diff) > 1e-9 || p.planned === 0) {
        rows.push({material_name:a.material_name || p.material_name,spec:a.spec || p.spec,unit:a.unit || p.unit,planned:p.planned,actual:a.actual,diff,
          reason: p.planned === 0 ? '无申领' : diff > 0 ? '超用' : '少于申领'});
      }
    }
    return rows;
  }
  function materialModelKey(item) {
    return [String(item.material_name || '').trim(), String(item.unit || '').trim()].join('\u0001');
  }
  function siteModelChecks(site) {
    if (state.materialDocs === null) return [];
    const confirmed = (site.material_usages || []).filter(item => item.status === 'confirmed');
    const plannedMap = siteAllocatedMaterials(site.id);
    if (!confirmed.length && !plannedMap.size) return [];
    const actualMap = new Map();
    for (const usage of confirmed) {
      const key = materialUsageKey(usage);
      const current = actualMap.get(key) || {material_name:usage.material_name,spec:String(usage.spec||'').trim(),unit:String(usage.unit||'').trim(),actual:0};
      current.actual += Number.parseFloat(usage.quantity || 0) || 0;
      actualMap.set(key, current);
    }
    const grouped = new Map();
    const push = (item, kind) => {
      const key = materialModelKey(item);
      const group = grouped.get(key) || {name:String(item.material_name||'').trim(),unit:String(item.unit||'').trim(),planned:[],actual:[]};
      group[kind].push(item);
      grouped.set(key, group);
    };
    for (const item of plannedMap.values()) push(item, 'planned');
    for (const item of actualMap.values()) push(item, 'actual');
    const rows = [];
    for (const group of grouped.values()) {
      const planned = [...group.planned];
      const actual = [...group.actual];
      for (let i = planned.length - 1; i >= 0; i -= 1) {
        const p = planned[i];
        const index = actual.findIndex(a => String(a.spec||'').trim() === String(p.spec||'').trim());
        if (index < 0) continue;
        const a = actual.splice(index, 1)[0];
        planned.splice(i, 1);
        const diff = a.actual - p.planned;
        if (Math.abs(diff) > 1e-9) rows.push({material_name:group.name,unit:group.unit,plannedSpec:String(p.spec||'').trim(),actualSpec:String(a.spec||'').trim(),planned:p.planned,actual:a.actual,diff,status:diff>0?'超用':'少于申领'});
      }
      while (planned.length || actual.length) {
        const p = planned.shift() || null;
        const a = actual.shift() || null;
        if (p && a) {
          rows.push({material_name:group.name,unit:group.unit,plannedSpec:String(p.spec||'').trim(),actualSpec:String(a.spec||'').trim(),planned:p.planned,actual:a.actual,diff:a.actual-p.planned,status:'型号不一致'});
        } else if (p) {
          rows.push({material_name:group.name,unit:group.unit,plannedSpec:String(p.spec||'').trim(),actualSpec:'',planned:p.planned,actual:0,diff:-p.planned,status:'未使用'});
        } else if (a) {
          rows.push({material_name:group.name,unit:group.unit,plannedSpec:'',actualSpec:String(a.spec||'').trim(),planned:0,actual:a.actual,diff:a.actual,status:'无申领'});
        }
      }
    }
    return rows;
  }
  function usageRowHTML(usage) {
    const qty = formatNumber(usage.quantity);
    const spec = String(usage.spec || '').trim();
    return `<div class="usage-row" data-usage-id="${esc(usage.id)}">
      <div class="usage-view">
        <span class="usage-cell usage-name" title="${esc(usage.material_name)}">${esc(usage.material_name)}</span>
        <span class="usage-cell usage-spec" title="${esc(spec || '未填写规格')}">${esc(spec || '—')}</span>
        <span class="usage-cell usage-unit">${esc(usage.unit)}</span>
        <span class="usage-cell usage-quantity number">${qty}</span>
        <span class="usage-cell usage-date">${esc(usage.usage_date)}</span>
        <span class="usage-actions"><button type="button" class="text-button" data-action="edit-material-usage" data-usage-id="${esc(usage.id)}">修改</button><button type="button" class="text-button material-remove" data-action="delete-material-usage" data-usage-id="${esc(usage.id)}">删除</button></span>
      </div>
      <div class="usage-edit" hidden>
        <input type="text" data-usage-draft="material_name" value="${esc(usage.material_name)}" maxlength="200" aria-label="物料名称">
        <input type="text" data-usage-draft="spec" value="${esc(spec)}" maxlength="300" aria-label="规格">
        <input type="text" data-usage-draft="unit" value="${esc(usage.unit)}" maxlength="40" aria-label="单位">
        <input type="number" min="0.0001" step="0.01" data-usage-draft="quantity" value="${esc(usage.quantity)}" aria-label="实际数量">
        <input type="date" data-usage-draft="usage_date" value="${esc(usage.usage_date)}" max="${today()}" aria-label="使用日期">
        <span class="usage-actions"><button type="button" class="button primary usage-save" data-action="save-material-usage-row" data-usage-id="${esc(usage.id)}">保存</button><button type="button" class="text-button" data-action="cancel-material-usage-edit" data-usage-id="${esc(usage.id)}">取消</button></span>
      </div>
    </div>`;
  }

  function startMaterialUsageEdit(row) {
    if (!row) return;
    row.classList.add('is-editing');
    const view = row.querySelector('.usage-view');
    const edit = row.querySelector('.usage-edit');
    if (view) view.hidden = true;
    if (edit) edit.hidden = false;
    edit?.querySelector('input')?.focus();
  }

  function cancelMaterialUsageEdit(row) {
    if (!row) return;
    row.classList.remove('is-editing');
    const view = row.querySelector('.usage-view');
    const edit = row.querySelector('.usage-edit');
    if (view) view.hidden = false;
    if (edit) edit.hidden = true;
  }

  async function saveMaterialUsageRow(row) {
    const site = siteById(state.selected);
    if (!row || !site) return;
    const usage = (site.material_usages || []).find(item => item.id === row.dataset.usageId);
    if (!usage) return;
    const value = field => String(row.querySelector(`[data-usage-draft="${field}"]`)?.value || '').trim();
    const payload = {material_name:value('material_name'),spec:value('spec'),unit:value('unit'),quantity:value('quantity'),usage_date:value('usage_date')};
    if (!payload.material_name || !payload.unit || !payload.quantity || !payload.usage_date) {
      toast('物料名称、单位、实际数量、使用日期必填', true);
      return;
    }
    try {
      const data = await api('/api/material-usages/' + encodeURIComponent(usage.id), {method:'PATCH', body:JSON.stringify(payload)});
      Object.assign(usage, data.usage);
      renderSiteMaterialUsages(site);
      toast('实际用料已修改');
    } catch (error) { toast(error.message, true); }
  }

  function renderSiteMaterialUsages(site) {
    const host = $('site-material-usage');
    if (!host) return;
    const usages = site.material_usages || [];
    const confirmed = usages.filter(item => item.status === 'confirmed');
    const variances = siteUsageVariance(site);
    const needsConfirm = Boolean(site.actual_completed_at) && confirmed.length === 0;
    const designStatus = site.design_change_status || 'na';
    const designLabels = {na:'未发起', not_started:'待发起', in_progress:'审批中', done:'已完成'};
    const rows = usages.map(usage => usageRowHTML(usage)).join('');
    const varianceHtml = variances.length ? `<div class="usage-variance"><strong>存在 ${variances.length} 项用料差异，需发起设计变更</strong><ul>${variances.map(row => `<li>${esc(row.material_name)} ${esc(row.spec)} ${esc(row.unit)}：申领 ${formatUsageNumber(row.planned)}，实际 ${formatUsageNumber(row.actual)}，${esc(row.reason)} ${row.diff > 0 ? '+' : ''}${formatUsageNumber(row.diff)}</li>`).join('')}</ul>${designStatus === 'na' ? '<button type="button" class="text-button" data-action="mark-material-design-change">标记需设计变更</button>' : `<span class="usage-design-state">设计变更：${designLabels[designStatus] || designStatus}</span>`}</div>` : '';
    host.innerHTML = `<div class="usage-heading"><h3 class="section-title">实际用料 <span>ACTUAL MATERIALS</span></h3><button type="button" class="button secondary" data-action="open-material-usage">+ 登记用料</button></div>${needsConfirm ? '<div class="usage-alert" role="status">该站点已填写现场完工日期，但还没有确认实际用料。请补充登记；暂不登记不会阻止完工，但会保留提醒。</div>' : ''}<div class="usage-caption">按名称 + 规格 + 单位记录，数量和申领不一致时必须发起设计变更；可先施工后申领。</div><div class="usage-table-head"><span>物料名称</span><span>规格</span><span>单位</span><span>实际数量</span><span>使用日期</span><span></span></div>${rows || '<div class="usage-empty">还没有登记实际用料。</div>'}${varianceHtml}`;
  }
  async function openMaterialUsageDialog() {
    const site = siteById(state.selected);
    if (!site) return;
    if (!state.materialDocs?.length) await refreshMaterialDocs();
    $('usage-material-name').value = '';
    $('usage-spec').value = '';
    $('usage-unit').value = '';
    $('usage-quantity').value = '';
    const maxDate = today();
    $('usage-date').max = maxDate;
    $('usage-date').value = site.actual_completed_at && site.actual_completed_at <= maxDate ? site.actual_completed_at : maxDate;
    $('usage-note').value = '';
    $('material-usage-error').hidden = true;
    hideUsageSuggest();
    $('material-usage-dialog').showModal();
    $('usage-material-name').focus();
  }
  const USAGE_SUGGEST_FIELDS = {name:'#usage-material-name', spec:'#usage-spec', unit:'#usage-unit'};
  let usageSuggestState = {field:'', items:[], index:-1};

  function usageSuggestField(input) {
    if (!(input instanceof Element)) return '';
    return Object.entries(USAGE_SUGGEST_FIELDS).find(([,selector]) => input.matches(selector))?.[0] || '';
  }

  function usageSuggestItems(field, query) {
    const q = String(query || '').trim().toLowerCase();
    const seen = new Map();
    const catalogField = field === 'name' ? 'material_name' : field;
    for (const item of materialCatalog()) {
      const value = String(item[catalogField] || '').trim();
      if (!value) continue;
      const haystack = `${item.material_name || ''} ${item.spec || ''} ${item.unit || ''}`.toLowerCase();
      if (q && !haystack.includes(q) && !value.toLowerCase().includes(q)) continue;
      if (!seen.has(value)) seen.set(value, {value, name:item.material_name || '', spec:item.spec || '', unit:item.unit || '', count:0});
      seen.get(value).count += 1;
    }
    return [...seen.values()].sort((a,b) => b.count - a.count || a.value.localeCompare(b.value, 'zh')).slice(0, 8);
  }

  function hideUsageSuggest() {
    const panel = $('usage-suggest');
    if (panel) { panel.hidden = true; panel.innerHTML = ''; delete panel.dataset.field; }
    usageSuggestState = {field:'', items:[], index:-1};
    document.querySelectorAll('#usage-material-name,#usage-spec,#usage-unit').forEach(input => input.setAttribute('aria-expanded', 'false'));
  }

  function showUsageSuggest(field) {
    const panel = $('usage-suggest');
    const input = inputForUsageField(field);
    if (!panel || !input) return;
    const items = usageSuggestItems(field, input.value);
    panel.dataset.field = field;
    usageSuggestState = {field, items, index:-1};
    input.setAttribute('aria-expanded', 'true');
    if (!items.length) {
      const rect = input.getBoundingClientRect();
      panel.innerHTML = '<div class="usage-suggest-empty">没有匹配的常用物料，可直接填写</div>';
      panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 320))}px`;
      panel.style.top = `${Math.min(window.innerHeight - 70, rect.bottom + 4)}px`;
      panel.style.width = `${Math.max(rect.width, 300)}px`;
      panel.hidden = false;
      return;
    }
    panel.innerHTML = items.map((item, index) => {
      const metaParts = field === 'name'
        ? [item.spec, item.unit]
        : field === 'spec'
          ? [item.name, item.unit]
          : [item.name, item.spec];
      const meta = metaParts.filter(Boolean).join(' · ') || '常用物料';
      return `<button type="button" class="usage-suggest-item" role="option" data-usage-suggest-index="${index}" data-suggest-value="${esc(item.value)}" data-suggest-name="${esc(item.name)}" data-suggest-spec="${esc(item.spec)}" data-suggest-unit="${esc(item.unit)}"><span class="usage-suggest-value">${esc(item.value)}</span><span class="usage-suggest-meta">${esc(meta)}</span><span class="usage-suggest-count">${item.count} 次</span></button>`;
    }).join('');
    const rect = input.getBoundingClientRect();
    const width = Math.max(rect.width, 380);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const below = rect.bottom + 4;
    const maxHeight = 280;
    panel.style.width = `${width}px`;
    panel.style.left = `${left}px`;
    panel.style.top = `${below + maxHeight > window.innerHeight - 8 ? Math.max(8, rect.top - maxHeight - 4) : below}px`;
    panel.hidden = false;
    panel.querySelectorAll('.usage-suggest-item').forEach((button) => {
      button.addEventListener('pointerdown', (event) => { event.preventDefault(); pickUsageSuggestion(Number(button.dataset.usageSuggestIndex)); });
      button.addEventListener('click', (event) => { event.preventDefault(); pickUsageSuggestion(Number(button.dataset.usageSuggestIndex)); });
    });
  }

  function inputForUsageField(field) {
    return document.querySelector(USAGE_SUGGEST_FIELDS[field] || '__missing__');
  }

  function pickUsageSuggestion(index) {
    const panel = $('usage-suggest');
    const field = panel?.dataset.field || usageSuggestState.field;
    const button = panel?.querySelector(`[data-usage-suggest-index="${index}"]`);
    const input = inputForUsageField(field);
    if (!button || !input) return;
    const value = button.dataset.suggestValue || '';
    const spec = button.dataset.suggestSpec || '';
    const unit = button.dataset.suggestUnit || '';
    input.value = value;
    if (field === 'name') {
      if (!$('usage-spec').value.trim()) $('usage-spec').value = spec;
      if (!$('usage-unit').value.trim()) $('usage-unit').value = unit;
    } else if (field === 'spec' && !$('usage-unit').value.trim()) {
      $('usage-unit').value = unit;
    }
    hideUsageSuggest();
    input.focus();
  }

  function syncUsageCatalogFields() {
    const name = $('usage-material-name').value.trim();
    const matches = materialCatalog().filter(item => item.material_name === name);
    if (matches.length === 1) {
      if (!$('usage-spec').value) $('usage-spec').value = matches[0].spec || '';
      if (!$('usage-unit').value) $('usage-unit').value = matches[0].unit || '';
    }
  }

  async function saveMaterialUsageDialog() {
    const site = siteById(state.selected);
    if (!site) return;
    const payload = {material_name:$('usage-material-name').value.trim(),spec:$('usage-spec').value.trim(),unit:$('usage-unit').value.trim(),quantity:$('usage-quantity').value.trim(),usage_date:$('usage-date').value,note:$('usage-note').value.trim(),status:'confirmed'};
    if (!payload.material_name || !payload.unit || !payload.quantity || !payload.usage_date) {
      $('material-usage-error').hidden = false;
      $('material-usage-error').textContent = '物料名称、单位、实际数量、使用日期必填';
      return;
    }
    try {
      const data = await api(`/api/sites/${encodeURIComponent(site.id)}/material-usages`,{method:'POST',body:JSON.stringify(payload)});
      site.material_usages = [...(site.material_usages || []), data.usage];
      $('material-usage-dialog').close();
      renderSiteMaterialUsages(site);
      toast('实际用料已登记');
    } catch (error) { $('material-usage-error').hidden = false; $('material-usage-error').textContent = error.message; }
  }
  async function saveMaterialUsageField(input) {
    const row = input.closest('[data-usage-id]'); const site = siteById(state.selected);
    if (!row || !site) return;
    const usage = (site.material_usages || []).find(item => item.id === row.dataset.usageId);
    if (!usage) return;
    try {
      const data = await api('/api/material-usages/'+encodeURIComponent(usage.id),{method:'PATCH',body:JSON.stringify({[input.dataset.usageField]:input.value})});
      Object.assign(usage,data.usage);
      renderSiteMaterialUsages(site);
    } catch (error) { toast(error.message,true); }
  }
  async function deleteMaterialUsage(usageId) {
    const site = siteById(state.selected);
    if (!site || !usageId) return;
    if (!window.confirm('删除这条实际用料记录？')) return;
    try {
      await api('/api/material-usages/'+encodeURIComponent(usageId),{method:'DELETE'});
      site.material_usages = (site.material_usages || []).filter(item => item.id !== usageId);
      renderSiteMaterialUsages(site);
      toast('实际用料已删除');
    } catch (error) { toast(error.message,true); }
  }
  async function markMaterialDesignChange() {
    const site = siteById(state.selected);
    if (!site || !site.id) return;
    try {
      const data = await api('/api/sites/'+encodeURIComponent(site.id),{method:'PATCH',body:JSON.stringify({design_change_status:'not_started',design_change_date:site.design_change_date || localDate(),design_change_note:site.design_change_note || '实际用料与申领不一致'})});
      Object.assign(site,data.site);
      renderSiteMaterialUsages(site);
      toast('已标记需要设计变更，可在左侧“设计变更”统一处理');
    } catch (error) { toast(error.message,true); }
  }
  function syncSitePageTabs() {
    const tabs=$('drawer-page-tabs'); if(!tabs)return;
    tabs.setAttribute('role','tablist');
    for(const button of tabs.querySelectorAll('[data-section]')) {
      const active=button.dataset.section===state.siteSection;
      button.disabled=false;
      button.setAttribute('role','tab');
      button.setAttribute('aria-selected',active?'true':'false');
      button.classList.toggle('active',active);
    }
  }
  function setSiteSection(section,{scroll=true}={}) {
    state.siteSection=['base','workflow','materials','attachments'].includes(section)?section:'base';
    const body=$('drawer-body'); if(!body)return;
    body.dataset.activeSection=state.siteSection;
    const workflow=$('site-section-workflow');if(workflow)workflow.scrollTop=0;
    const site=drafts.get(state.selected);
    if(site)updateWorkflowInfo(site);
    const manual=body.querySelector('.material-node-settings');
    if(manual){
      // details 的内容盒在部分 Chrome 会占一个网格单元。两页签共用同一组控件。
      const controls=manual.parentElement.querySelector('.node-editor-grid');
      if(state.siteSection==='workflow' && manual.contains(controls)) manual.after(controls);
      if(state.siteSection==='materials' && !manual.contains(controls)) manual.append(controls);
    }
    if(scroll){body.scrollTop=0;const dialog=$('site-drawer');if(dialog)dialog.scrollTop=0;}
    syncSitePageTabs();
  }
  function scrollSitePageSection(section) {
    setSiteSection(section,{scroll:false});
    const target=section==='materials'?$('site-material-usage'):$('site-section-'+section);
    const body=$('drawer-body'); if(body)body.scrollTop=0;
    const dialog=$('site-drawer'); if(dialog)dialog.scrollTop=0;
    if(!target)return;
    const first=target.querySelector('input,select,textarea,button');
    if(first)setTimeout(()=>first.focus({preventScroll:true}),250);
  }
  function previewSite(id) {
    const site=siteById(id); if(!site)return;
    state.previewSite=id;
    const project=state.projects.find((item)=>item.id===site.project_id);
    const main=stageSortStatus(site,'main');
    const pending=state.nodes.find((node)=>site.nodes?.[node.id]?.status!=='done');
    const done=state.nodes.filter((node)=>site.nodes?.[node.id]?.status==='done').length;
    $('site-preview-title').textContent=site.name||'站点快速预览';
    $('site-preview-body').innerHTML=`
      <div class="qp-meta"><span>${esc(site.code||'无任务编码')}</span>${projectText(project?.name||'未归属')}${project?.owner?`<span>负责人 ${esc(project.owner)}</span>`:''}</div>
      <div class="qp-badges"><span class="badge ${main==='done'?'done':main==='unknown'?'unknown':'pending'}">主线 ${STATUSES[main]}</span><span class="badge neutral">节点 ${done}/${state.nodes.length}</span>${site.problem_status==='problem'?'<span class="badge danger">问题站点</span>':''}${site.design_change_status&&site.design_change_status!=='na'?'<span class="badge pending">设计变更</span>':''}</div>
      <div class="qp-next"><span class="tiny-label">下一项</span><strong>${pending?esc(pending.label):'全部节点已完成'}</strong><small>${pending?`办理日期 ${esc(site.nodes?.[pending.id]?.date||'—')}`:`现场完工 ${esc(site.actual_completed_at||'—')}`}</small></div>
      <div class="qp-nodes">${state.nodes.map((node)=>{const item=site.nodes?.[node.id]||{status:'unknown',date:''};return `<div class="qp-node"><span class="node-status-dot ${esc(item.status)}"></span><span>${esc(node.label)}</span><small class="number">${esc(item.date||'—')}</small></div>`;}).join('')}</div>
      <div class="qp-actions"><button type="button" class="button primary" data-action="preview-open-page" data-site="${esc(site.id)}">打开完整详情</button><button type="button" class="button secondary" data-action="close-preview">关闭</button></div>`;
    $('site-preview').showModal();
  }
  function siteProjectFieldHTML(site) {
    const project = state.projects.find((item) => item.id === site.project_id);
    const code = project?.code || '';
    return `<div class="form-field project-assign-field">
      <div class="field-label-row"><label for="site-project-name">项目归属（可空）</label><button type="button" class="text-button" data-action="new-project">+ 新增项目</button></div>
      <div class="project-name-control">
        <input id="site-project-name" type="text" value="${esc(project?.name || '')}" placeholder="输入项目名称自动匹配" autocomplete="off" aria-describedby="site-project-match" aria-autocomplete="list" aria-expanded="false" aria-controls="site-project-options">
        <div id="site-project-options" class="site-project-options" role="listbox" aria-label="项目名称建议" hidden>
          ${state.projects.map((item) => `<button type="button" class="site-project-option" role="option" data-action="choose-site-project" data-project="${esc(item.id)}"><span class="site-project-option-name">${esc(item.name || '未命名项目')}</span><small class="site-project-option-code">${esc(item.code || '无编码')}</small></button>`).join('')}
          <div class="site-project-empty" hidden>没有匹配的项目，试试其他名称或编码。</div>
        </div>
      </div>
      <span id="site-project-match" class="input-help">${project ? `已匹配：${esc(code || '无项目编码')}` : '输入项目名称后自动匹配项目编码；输入编码也可匹配。'}</span>
    </div>
    <div class="form-field project-code-field readonly-field">
      <div class="field-label-row"><label for="site-project-code">项目编码</label><span class="readonly-tag">只读</span></div>
      <div class="project-code-control">
        <input id="site-project-code" type="text" readonly value="${esc(code)}" placeholder="自动匹配项目编码" aria-label="项目编码">
        <button type="button" class="text-button project-code-copy" data-action="copy-project-code" ${code ? '' : 'disabled'}>复制</button>
      </div>
    </div>`;
  }

  function closeSiteProjectMenu() {
    const menu = $('site-project-options');
    const input = $('site-project-name');
    if (menu) menu.hidden = true;
    if (input) input.setAttribute('aria-expanded', 'false');
  }

  function filterSiteProjectMenu(query = '') {
    const menu = $('site-project-options');
    if (!menu) return 0;
    const needle = String(query || '').trim().toLowerCase();
    let visible = 0;
    for (const option of menu.querySelectorAll('.site-project-option')) {
      const name = option.querySelector('.site-project-option-name')?.textContent || '';
      const code = option.querySelector('.site-project-option-code')?.textContent || '';
      const match = !needle || `${name} ${code}`.toLowerCase().includes(needle);
      option.hidden = !match;
      if (match) visible += 1;
    }
    const empty = menu.querySelector('.site-project-empty');
    if (empty) empty.hidden = visible > 0;
    return visible;
  }

  function openSiteProjectMenu(query = '') {
    const menu = $('site-project-options');
    const input = $('site-project-name');
    if (!menu || !input) return;
    filterSiteProjectMenu(query);
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  function chooseSiteProject(projectId) {
    const project = state.projects.find((item) => item.id === projectId);
    if (!project || !state.selected) return;
    const nameInput = $('site-project-name');
    const codeInput = $('site-project-code');
    const status = $('site-project-match');
    const copyButton = document.querySelector('[data-action="copy-project-code"]');
    if (nameInput) nameInput.value = project.name || '';
    if (codeInput) codeInput.value = project.code || '';
    if (copyButton) copyButton.disabled = !project.code;
    if (status) status.textContent = `已匹配：${project.code || '无项目编码'} · ${project.name || ''}`;
    closeSiteProjectMenu();
    const draft = drafts.get(state.selected) || siteById(state.selected);
    if (draft?.project_id !== project.id) queueEdit(state.selected, {project_id: project.id}, true);
    nameInput?.focus();
  }

  function applySiteProjectName(input) {
    const id = state.selected;
    if (!id) return;
    const codeInput = $('site-project-code');
    const status = $('site-project-match');
    const copyButton = document.querySelector('[data-action="copy-project-code"]');
    if (!codeInput || !status) return;
    const raw = input.value.trim();
    const matches = raw ? state.projects.filter((project) => String(project.name || '').trim() === raw || String(project.code || '').trim() === raw) : [];
    if (!raw) {
      codeInput.value = '';
      if (copyButton) copyButton.disabled = true;
      status.textContent = '已清空：该站点将进入未归属视图。';
      const draft = drafts.get(id) || siteById(id);
      if (draft?.project_id) queueEdit(id, {project_id: null}, true);
      return false;
    }
    if (matches.length !== 1) {
      codeInput.value = '';
      if (copyButton) copyButton.disabled = true;
      status.textContent = matches.length > 1 ? '存在同名项目，请继续输入项目编码或从建议中选择。' : '未匹配项目，请从建议中选择。';
      return false;
    }
    const project = matches[0];
    codeInput.value = project.code || '';
    if (copyButton) copyButton.disabled = !project.code;
    status.textContent = `已匹配：${project.code || '无项目编码'} · ${project.name}`;
    const draft = drafts.get(id) || siteById(id);
    if (draft?.project_id !== project.id) queueEdit(id, {project_id: project.id}, true);
    return true;
  }

  function copyProjectCode(button) {
    const input = $('site-project-code');
    const code = String(input?.value || '').trim();
    if (!code) { toast('当前站点未匹配项目编码'); return; }
    const done = () => {
      button.dataset.copied = code;
      const label = button.textContent;
      button.textContent = '已复制';
      toast(`项目编码已复制：${code}`);
      setTimeout(() => { button.textContent = label; delete button.dataset.copied; }, 1200);
    };
    let copied = false;
    const area = document.createElement('textarea');
    area.value = code; area.setAttribute('readonly', ''); area.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(area); area.select();
    try { copied = document.execCommand('copy'); } catch (_) { copied = false; }
    area.remove();
    if (copied) { done(); return; }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(code).then(done).catch(() => toast('复制失败，请手动选择项目编码', true));
      return;
    }
    toast('复制失败，请手动选择项目编码', true);
  }

  const siteDetails = new Map();
  function loadSiteDetail(id) {
    if (siteDetails.has(id)) return siteDetails.get(id);
    const request = api(`/api/sites/${encodeURIComponent(id)}`).then((data) => {
      const site = data.site;
      if (!site) throw new Error('站点详情读取失败');
      const index = state.sites.findIndex((item) => item.id === id);
      if (index < 0) state.sites.push(site); else state.sites[index] = site;
      siteDetails.delete(id);
      return site;
    }).catch((error) => { siteDetails.delete(id); throw error; });
    siteDetails.set(id, request);
    return request;
  }
  function openSite(id,focusNode='',mode='page') {
    closeProjectPicker(false);
    const persisted=siteById(id);if(!persisted)return;
    if (persisted._queryRow) {
      void loadSiteDetail(id).then(() => openSite(id, focusNode, mode)).catch((error) => toast(error.message || '站点详情读取失败', true));
      return;
    }
    $('site-delete').hidden=false;
    if(state.selected&&state.selected!==id)closeSite();
    lastSiteFocus=document.activeElement;
    lastSiteFocusKey=lastSiteFocus?.dataset?.action ? {action:lastSiteFocus.dataset.action,site:lastSiteFocus.dataset.site,node:lastSiteFocus.dataset.node,project:lastSiteFocus.dataset.project} : null;
    state.selected=id;
    const pageMode=mode!=='peek';
    const dialog=$('site-drawer');
    dialog.classList.toggle('drawer-page',pageMode);
    state.sitePageOpen=pageMode;
    $('main-content').toggleAttribute('inert',pageMode);
    $('drawer-page-tabs').hidden=false;
    const q=getQueue(id);
    if(!drafts.has(id)||(!q.inFlight&&!hasPatch(q.pending)))drafts.set(id,clone(persisted));
    const site=drafts.get(id);
    $('drawer-title').textContent=site.name||'站点档案';
    const pageProject=state.projects.find((item)=>item.id===site.project_id);
    $('drawer-page-meta').textContent=pageMode?`${site.code||'无任务编码'} · ${shortProject(pageProject?.name)||'未归属'}${pageProject?.owner?` · 负责人 ${pageProject.owner}`:''}`:'';
    $('drawer-page-meta').title=pageProject?.name||'未归属';
    $('drawer-title').title=site.name||'站点档案';
    state.siteSection=focusNode?'workflow':'base';
    const sourceJSON=JSON.stringify(site.source_records||[],null,2);
    $('drawer-body').innerHTML=`${drawerSummaryHTML(site)}${siteHistoryHTML(site)}<details class="stable"><summary>稳定 ID</summary><div class="record-id"><span>稳定 ID <code>${esc(site.id)}</code></span><span>来源候选档案 · 可持续编辑</span></div></details><section id="site-section-base" class="drawer-section"><h3 class="section-title">基础信息 <span>RECORD DETAILS</span></h3><div class="form-grid"><div class="form-subhead">标识</div>${field('name','站点工程名称 *',site.name,'textarea','required maxlength="500"')}${field('code','站点编码',site.code)}${field('type','工程类型',site.type)}<div class="form-subhead">归属与执行</div>${siteProjectFieldHTML(site)}${field('construction_company','施工单位（手工，可空）',site.construction_company)}${field('construction_manager','施工队长',site.construction_manager)}<div class="form-subhead">时间与状态</div>${field('dispatch_date','派单日期',site.dispatch_date,'date')}${field('initiation_date','立项日期',site.initiation_date,'date')}${field('actual_completed_at','现场实际完工日期',site.actual_completed_at,'date')}<div class="form-field"><label for="site-problem_status">问题站点</label><select id="site-problem_status" data-field="problem_status" aria-label="问题站点">${Object.entries(PROBLEM_STATUSES).map(([key,label])=>`<option value="${key}" ${(site.problem_status||'unknown')===key?'selected':''}>${label}</option>`).join('')}</select><span class="input-help">手动修改优先于原表标记；不改变流程节点状态。</span></div><div class="form-subhead">备注</div>${field('notes','档案备注',site.notes,'textarea')}</div></section><section id="site-section-workflow" class="drawer-section"><h3 class="section-title">流程节点 <span>${state.nodes.length} NODES / AUTO SAVE</span></h3><p class="workflow-explainer">状态、日期选择后立即保存；文字停输 600ms 保存。办理日期表示系统报送 / 办理日期，不等于现场实际完工。所有状态均可重新调整。</p><div class="node-table-head"><span>节点</span><span>状态</span><span>办理日期</span><span>截止</span><span>说明</span></div>${drawerNodeGroupsHTML(site)}</section><section id="site-section-attachments" class="drawer-section"><h3 class="section-title">本地附件 <span>LOCAL ATTACHMENTS</span></h3><div class="attachment-toolbar"><select id="attachment-node" class="field-select" aria-label="附件所属节点">${state.nodes.map((n)=>`<option value="${esc(n.id)}">${esc(n.label)}</option>`).join('')}</select><button type="button" class="button secondary" id="upload-button" data-action="choose-attachment">${icon('upload')}上传附件</button><input type="file" id="attachment-file" hidden aria-label="选择要上传的本地附件"></div><div class="input-help">单个文件不超过 10 MiB，仅保存到本地。下载附件不会在页面执行。</div><div id="attachment-error" class="inline-error action-error" role="alert" hidden></div><div id="attachment-list" class="attachment-list"></div></section><details class="drawer-section source-evidence-section"><summary>来源与核对线索</summary><div class="status-tags">${(site.source_labels||[]).map((label)=>`<span class="badge neutral">${esc(label)}</span>`).join('')||'<span class="input-help">手工新建档案</span>'}</div>${site.issues?.length?`<ul class="issue-list">${site.issues.map((issue)=>`<li>${esc(issue)}</li>`).join('')}</ul>`:''}<details class="source-evidence"><summary>查看原始来源子记录（${(site.source_records||[]).length}）</summary><p>只读来源证据，不会因手工编辑而被覆盖。</p><pre>${esc(sourceJSON)}</pre></details></details>`;
    setSiteSection(state.siteSection,{scroll:false});
    const body=$('drawer-body');
    body.append(body.querySelector('.stable'));
    for(const el of body.querySelectorAll('#site-section-base input[type=text],#site-section-base textarea')){
      if(!el.placeholder)el.placeholder='未填写';
    }
    for(const note of body.querySelectorAll('[data-node-field="note"]')){
      note.addEventListener('focus',()=>{note.placeholder='补充当前办理情况…';});
      note.addEventListener('blur',()=>{note.placeholder='';});
    }
    const info=document.createElement('aside');
    info.className='workflow-info';
    body.append(info);
    updateWorkflowInfo(site);
    labelNodeRows(body,site);
    materials.mountSite(id);
    renderSiteMaterialUsages(site);
    const historyPanel=$('drawer-body')?.querySelector('[data-site-history]');
    if(historyPanel)$('drawer-body').appendChild(historyPanel);
    renderAttachments(site);updateSaveStatus();

    if(!dialog.open){if(pageMode)dialog.show();else dialog.showModal();}
    if(pageMode){const crumb=$('breadcrumb-current');if(crumb)crumb.textContent='站点详情';requestAnimationFrame(()=>dialog.querySelector('.drawer-back')?.blur());}
    updateDrawerNav();
    void refreshMaterialDocs();
    requestAnimationFrame(()=>syncSitePageTabs());
    if(focusNode){const info=state.nodes.find((node)=>node.id===focusNode);setSiteSection(info?.id==='materials'?'materials':'workflow',{scroll:false});const el=$(`node-${focusNode}-status`);if(el){const settings=el.closest('details.material-node-settings');if(settings)settings.open=true;el.focus();el.scrollIntoView({block:'center'});}}
  }
  function closeSite() {
    const id=state.selected;
    const drawer=$('site-drawer');
    drawer?.classList.remove('drawer-page');
    state.sitePageOpen=false;
    $('main-content').removeAttribute('inert');
    const tabs=$('drawer-page-tabs');if(tabs)tabs.hidden=true;
    const meta=$('drawer-page-meta');if(meta)meta.textContent='';
    const crumb=$('breadcrumb-current');if(crumb)crumb.textContent=VIEWS.find((v)=>v.id===state.view)?.label||'流程总览';
    $('site-delete').hidden=true;
    if(id){const q=getQueue(id);clearTimeout(q.timer);q.timer=null;if(!q.error)void pump(id);}
    if($('site-drawer').open)$('site-drawer').close();
    state.selected=null;
    const scope=$('detail-dialog').open?$('detail-dialog'):$('main-content');
    const replacement=lastSiteFocusKey?[...scope.querySelectorAll('button[data-action]')].find((button)=>button.dataset.action===lastSiteFocusKey.action&&button.dataset.site===lastSiteFocusKey.site&&button.dataset.node===lastSiteFocusKey.node&&button.dataset.project===lastSiteFocusKey.project):null;
    if(lastSiteFocus?.isConnected)lastSiteFocus.focus({preventScroll:true});
    else if(replacement)replacement.focus({preventScroll:true});
    else if($('material-drawer').open)$('material-drawer').querySelector('button')?.focus();
    else if($('detail-dialog').open)$('detail-dialog').querySelector('button')?.focus();
    else $('navigation').querySelector('[aria-current="page"]')?.focus({preventScroll:true});
  }
  function renderAttachments(site) {
    if(state.selected!==site.id)return;
    $('attachment-list').innerHTML=(site.attachments||[]).length?(site.attachments||[]).map((a)=>`<div class="attachment-item">${icon('file')}<a href="/api/attachments/${encodeURIComponent(a.id)}" download>${esc(a.filename||a.name||'附件')}</a><span>${esc(nodeById(a.node_id)?.short||nodeById(a.node_id)?.label||'本地附件')}</span></div>`).join(''):'<p class="attachment-empty">暂无附件，可为当前流程节点补充本地材料。</p>';
  }
  async function uploadAttachment(file) {
    const id=state.selected;if(!id||!file)return;
    const errorEl=$('attachment-error');errorEl.hidden=true;
    if(file.size>10*1024*1024){errorEl.textContent='文件超过 10 MiB，请选择较小的附件。';errorEl.hidden=false;return;}
    const nodeId=$('attachment-node').value;
    const button=$('upload-button');button.disabled=true;button.textContent='正在上传…';
    try {
      const content=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]||'');reader.onerror=()=>reject(new Error('无法读取本地文件'));reader.readAsDataURL(file);});
      const data=await api(`/api/sites/${encodeURIComponent(id)}/attachments`,{method:'POST',body:JSON.stringify({node_id:nodeId,filename:file.name,content_base64:content})});
      if(!data.attachment?.id)throw new Error('附件响应不完整，未确认上传。');
      for(const site of [siteById(id),drafts.get(id)])if(site){site.attachments ||= [];if(!site.attachments.some((a)=>a.id===data.attachment.id))site.attachments.push(data.attachment);}
      if(state.selected===id)renderAttachments(drafts.get(id)||siteById(id));
      toast('附件已保存到本地。');
    } catch(error) {if(state.selected===id){errorEl.textContent=`上传失败：${error.message}。点击上传附件重新选择文件重试。`;errorEl.hidden=false;}else toast(`附件上传失败：${error.message}`,true);}
    finally {if(state.selected===id){button.disabled=false;button.innerHTML=icon('upload')+'上传附件';$('attachment-file').value='';}}
  }

  function openCreate(kind) {
    closeProjectPicker(false);
    state.createKind=kind;const project=kind==='project';
    $('create-title').textContent=project?'新增项目':'新增站点';$('create-submit').textContent=project?'创建项目':'创建站点';$('create-submit').disabled=false;
    $('create-error').hidden=true;
    $('create-fields').innerHTML=`<div class="form-grid"><div class="form-field full"><label for="create-name">${project?'项目名称':'站点工程名称'} *</label><input id="create-name" name="name" type="text" required maxlength="500" placeholder="${project?'输入项目名称':'输入站点工程名称'}" autocomplete="off"></div><div class="form-field ${project?'full':''}"><label for="create-code">${project?'项目编码（可空）':'来源编码（可空）'}</label><input id="create-code" name="code" type="text" autocomplete="off"></div>${project?'':`<div class="form-field"><label for="create-type">工程类型</label><input id="create-type" name="type" value="" type="text" list="create-type-options" placeholder="请选择或填写工程类型" autocomplete="off"><datalist id="create-type-options">${[...new Set(state.sites.map(engineeringType).filter(Boolean))].sort(archiveValueOrder).map(value=>`<option value="${esc(value)}"></option>`).join('')}</datalist></div><div class="form-field"><label for="create-project">项目归属（可空）</label><select id="create-project" name="project_id">${projectOptions(defaultCreateProject(),false)}</select></div><div class="form-field"><label for="create-initiation_date">立项日期</label><input id="create-initiation_date" name="initiation_date" type="date"></div>`}</div><p class="input-help" style="margin-top:14px">${project?'点击创建后，项目即可用于站点归属。':`点击创建一次生成稳定 ID，${state.nodes.length} 个流程节点从“未开始”起步。创建后全部字段自动保存。`}</p>`;
    $('create-dialog').showModal();$('create-name').focus();
  }
  async function submitCreate(event) {
    event.preventDefault();
    const form=$('create-form');if(!form.reportValidity())return;
    const name=$('create-name').value.trim();
    if(!name){$('create-name').setCustomValidity('请输入名称');$('create-name').reportValidity();return;}
    const isProject=state.createKind==='project';
    const initiationInput=$('create-initiation_date');
    const initiationValue=initiationInput?String(initiationInput.value||'').trim():'';
    const payload={name,code:$('create-code').value};
    if(!isProject){payload.project_id=$('create-project').value||null;payload.type=$('create-type').value;payload.initiation_date=initiationValue;}
    const button=$('create-submit');button.disabled=true;button.textContent='正在创建…';$('create-error').hidden=true;
    const lockedControls=[...form.querySelectorAll('input,select,button[data-action="close-create"]')];lockedControls.forEach((control)=>{control.disabled=true;});
    try {
      const data=await api(isProject?'/api/projects':'/api/sites',{method:'POST',body:JSON.stringify(payload)});
      const record=isProject?data.project:data.site;if(!record?.id)throw new Error('创建响应不完整，未确认创建。');
      $('create-dialog').close();
      if(isProject){
        state.projects.push(record);renderPreserveFilter();
        if(state.selected){const nameInput=$('site-project-name');const codeInput=$('site-project-code');const status=$('site-project-match');const copyButton=document.querySelector('[data-action="copy-project-code"]');if(nameInput)nameInput.value=record.name||'';if(codeInput)codeInput.value=record.code||'';if(status)status.textContent=`已匹配：${record.code||'无项目编码'} · ${record.name||''}`;if(copyButton)copyButton.disabled=!record.code;queueEdit(state.selected,{project_id:record.id},true);}
        toast(state.selected?'项目已创建，并已选择该项目归属。':'项目已创建，可在站点中选择归属。');
      } else {state.sites.push(record);render();if(materialCreateCallback){const callback=materialCreateCallback;materialCreateCallback=null;callback(record);}else{openSite(record.id);toast('站点档案已创建，后续编辑自动保存。');}}
    } catch(error) {$('create-error').textContent=`创建失败：${error.message}。可点击创建按钮重试。`;$('create-error').hidden=false;}
    finally {button.disabled=false;button.textContent=isProject?'创建项目':'创建站点';lockedControls.forEach((control)=>{control.disabled=false;});}
  }
  async function flushSaves() {
    await materials.flush();
    if([...queues.values()].some((q)=>q.error))throw new Error('存在保存失败的修改，请先点击顶部“保存失败”重试，再备份或导出。');
    await Promise.all([...queues].filter(([,q])=>q.inFlight||hasPatch(q.pending)).map(([id,q])=>new Promise((resolve,reject)=>{
      (q.waiters ||= []).push({resolve,reject});clearTimeout(q.timer);q.timer=null;void pump(id);
    })));
  }
  async function createBackup() {
    if(state.backupBusy)return;
    state.backupBusy=true;state.backupError='';renderPreserveFilter();
    try {await flushSaves();const data=await api('/api/backup',{method:'POST',body:'{}'});if(!data.path)throw new Error('服务未返回备份保存路径');state.backup=data;toast('本地备份已完成。');}
    catch(error){state.backupError=error.message;toast('备份失败，请查看错误并重试。',true);}
    finally{state.backupBusy=false;renderPreserveFilter();}
  }
  async function previewBackupPrune(){
    if(state.backupPruneBusy)return;
    state.backupPruneBusy=true;state.backupPruneError='';renderPreserveFilter();
    try{state.backupPrune=await api('/api/backups/prune',{method:'POST',body:JSON.stringify({dry_run:true})});}
    catch(error){state.backupPruneError=error.message;toast('备份清理预览失败：'+error.message,true);}
    finally{state.backupPruneBusy=false;renderPreserveFilter();}
  }
  async function runBackupPrune(){
    if(state.backupPruneBusy)return;
    if(!window.confirm('确定按保留策略清理旧备份？此操作不可撤销，请确认已预览候选列表。'))return;
    state.backupPruneBusy=true;state.backupPruneError='';renderPreserveFilter();
    try{state.backupPrune=await api('/api/backups/prune',{method:'POST',body:JSON.stringify({dry_run:false})});state.backups=null;toast(`已清理 ${state.backupPrune.delete_count||0} 份旧备份。`);void loadBackups();}
    catch(error){state.backupPruneError=error.message;toast('备份清理失败：'+error.message,true);}
    finally{state.backupPruneBusy=false;renderPreserveFilter();}
  }
  async function exportFilteredCSV() {
    if(state.exportBusy)return;
    const sites=sortedLedgerSites(ledgerSites());
    if(!sites.length){toast('当前筛选没有可导出的站点',true);return;}
    state.exportBusy=true;state.exportError='';renderPreserveFilter();
    try {
      await flushSaves();
      const response=await fetch('/api/export',{method:'POST',headers:{'Accept':'text/csv','Content-Type':'application/json','X-Local-Token':state.token},body:JSON.stringify({site_ids:sites.map(site=>site.id)}),credentials:'same-origin',cache:'no-store'});
      if(!response.ok){let message=`HTTP ${response.status}`;try{message=(await response.json()).error||message;}catch(_){}throw new Error(message);}
      if(!(response.headers.get('Content-Type')||'').toLowerCase().includes('text/csv'))throw new Error('服务未返回 CSV 文件，下载已取消');
      const blob=await response.blob();const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`通信工程_筛选结果_${sites.length}条_${today()}.csv`;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);toast(`筛选结果 CSV 已生成（${sites.length} 条）。`);
    }catch(error){state.exportError=error.message;toast(`CSV 导出失败：${error.message}`,true);}
    finally{state.exportBusy=false;renderPreserveFilter();}
  }
  async function exportCSV() {
    if(state.exportBusy)return;
    state.exportBusy=true;state.exportError='';renderPreserveFilter();
    try {
      await flushSaves();
      const response=await fetch('/api/export',{headers:{'Accept':'text/csv'},credentials:'same-origin',cache:'no-store'});
      if(!response.ok){let message=`HTTP ${response.status}`;try{message=(await response.json()).error||message;}catch(_){}throw new Error(message);}
      if(!(response.headers.get('Content-Type')||'').toLowerCase().includes('text/csv'))throw new Error('服务未返回 CSV 文件，下载已取消');
      const blob=await response.blob();const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`通信工程_全部档案_${today()}.csv`;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);toast('全部档案 CSV 已生成并开始下载。');
    }catch(error){state.exportError=error.message;toast(`CSV 导出失败：${error.message}`,true);}
    finally{state.exportBusy=false;renderPreserveFilter();}
  }
  function toast(message,error=false) {
    const el=$('toast');clearTimeout(toastTimer);el.textContent=message;el.className=`toast ${error?'error':''}`;el.hidden=false;toastTimer=setTimeout(()=>{el.hidden=true;},error?6500:3500);
  }
  function showUndoToast(message,onUndo) {
    const el=$('toast');clearTimeout(toastTimer);
    el.className='toast undo';el.innerHTML=`${esc(message)} <button type="button" class="toast-action">撤销</button>`;el.hidden=false;
    el.querySelector('.toast-action').addEventListener('click',()=>{clearTimeout(toastTimer);el.hidden=true;onUndo();},{once:true});
    toastTimer=setTimeout(()=>{el.hidden=true;},DELETE_UNDO_MS);
  }
  function loadFullLedger() {
    if(!state.summaryMode)return;
    state.summaryMode=false;state.shellOnly=true;state.loading=true;renderShell();
    void bootstrap();
  }
  function navigate(view) {
    if(!VIEWS.some((v)=>v.id===view))return;
    if(state.summaryMode && view!=='ledger' && view!=='unassigned'){
      state.summaryMode=false; state.shellOnly=true; state.loading=true; state.view=view; renderShell();
      try{history.replaceState(null,'',`#${view}`);}catch(_){}
      void bootstrap();
      return;
    }
    if(state.sitePageOpen&&$('site-drawer').open)closeSite();
    closeProjectPicker(false);
    clearTimeout(filterTimer);
    Object.assign(state,{view,project:'all',keyword:'',status:'all',ledgerNode:'all',engineeringType:'all',problemStatus:'all',constructionCompany:'all',completionFilter:'all',multiOpen:null,actualMode:'all',actualDate:'',actualFrom:'',actualTo:'',nodeDateFrom:'',nodeDateTo:'',nodeDateOpen:false,page:1,bulk:{mode:false,ids:new Set()},sort:{key:'default',dir:'asc'}});
    render();
    try{history.replaceState(null,'',`#${view}`);}catch(_){}
  }
  document.addEventListener('change',(event)=>{
    if(event.target.id!=='ledger-view-select')return;
    const view=savedLedgerViews().find(item=>item.id===event.target.value);
    if(view)applyLedgerView(view);
  });
  document.addEventListener('click',(event)=>{
    const dailyAction=event.target.closest?.('[data-action^="daily-"]');
    if(dailyAction){
      const action=dailyAction.dataset.action;
      if(action==='refresh-activity'){state.activity=null;void loadActivity();return;}
      if(action==='activity-open-site'){const id=dailyAction.dataset.site;if(id&&siteById(id))openSite(id);return;}
      if(action==='daily-copy'){void copyDailySummary();return;}
      if(action==='daily-weekly'){void copyDailyWeekly();return;}
      if(action==='daily-go-reminders'){navigate('reminders');return;}
      if(action==='daily-go-design'){navigate('design');return;}
      if(action==='daily-open-project'){const id=dailyAction.dataset.projectId;navigate('ledger');state.project=id==='unassigned'?['unassigned']:[id];state.page=1;render();return;}
    }
    const chartMultiTrigger=event.target.closest?.('[data-chart-multi-trigger]');
    if(chartMultiTrigger){
      const kind=chartMultiTrigger.dataset.chartMultiTrigger;
      const menu=$('dash-'+kind+'-menu');const willOpen=menu.hidden;
      document.querySelectorAll('.chart-multi-menu').forEach(item=>{item.hidden=true;});
      document.querySelectorAll('[data-chart-multi-trigger]').forEach(item=>item.setAttribute('aria-expanded','false'));
      const projectMenu=$('dash-project-menu');if(projectMenu)projectMenu.hidden=true;
      menu.hidden=!willOpen;chartMultiTrigger.setAttribute('aria-expanded',String(willOpen));
      return;
    }
    const chartMultiAction=event.target.closest?.('[data-chart-multi-action]');
    if(chartMultiAction){
      const kind=chartMultiAction.dataset.chartMulti;const all=chartMultiAction.dataset.chartMultiAction==='all';
      document.querySelectorAll(`#dash-${kind}-options input[data-chart-multi-option]`).forEach(input=>{input.checked=all;});
      syncChartMultiLabel(kind);updateDashboardChartPreview();
      return;
    }
    if(event.target.closest?.('#dash-project-trigger')){
      document.querySelectorAll('.chart-multi-menu').forEach(item=>{item.hidden=true;});
      document.querySelectorAll('[data-chart-multi-trigger]').forEach(item=>item.setAttribute('aria-expanded','false'));
      const menu=$('dash-project-menu');const open=menu.hidden;
      menu.hidden=!open;document.querySelector('#dash-project-trigger').setAttribute('aria-expanded',String(open));
      return;
    }
    const projectAction=event.target.closest?.('[data-dash-project-action]');
    if(projectAction){
      const all=projectAction.dataset.dashProjectAction==='all';
      const placeholder=dashboardPlaceholderProjectId();
      document.querySelectorAll('#dash-project-options input[data-dash-project-option]').forEach(input=>{input.checked=all?input.value!==placeholder:false;});
      syncDashboardProjectTrigger();updateDashboardChartPreview();
      return;
    }
    if(!event.target.closest?.('#dash-project-picker')&&! $('dash-project-menu')?.hidden){
      $('dash-project-menu').hidden=true;document.querySelector('#dash-project-trigger')?.setAttribute('aria-expanded','false');
    }
    const multiAction=event.target.closest?.('[data-multi-action]');
    if(multiAction){
      event.preventDefault();
      const kind=multiAction.dataset.multiKind;
      const all=multiAction.dataset.multiAction==='all';
      if(kind==='usage-project'){state.usageProjects=all?'all':'none';state.multiOpen=kind;render();return;}
      if(kind.startsWith('dash-')){
        const field={ 'dash-project':'project','dash-type':'type','dash-company':'company' }[kind];
        const filters={...loadDashboardFilters()};
        filters[field]=all?'all':'none';
        saveDashboardFilters(filters);state.multiOpen=kind;render();
        return;
      }
      const field=kind==='ledger-type'?'engineeringType':'constructionCompany';
      state[field]='all';
      if(all){
        const options=[...document.querySelectorAll(`[data-multi-kind="${kind}"] input[data-multi-value]`)].map(input=>input.dataset.multiValue);
        state[field]=options;
      }
      state.activeLedgerView=null;state.page=1;state.multiOpen=kind;renderPreserveFilter();
      return;
    }
    const toggle=event.target.closest?.('[data-multi-toggle]');
    if(toggle){
      event.preventDefault();
      const kind=toggle.dataset.multiToggle;
      const willOpen=state.multiOpen!==kind;
      state.multiOpen=willOpen?kind:null;
      document.querySelectorAll('.multi-menu').forEach(menu=>{menu.hidden=true;});
      document.querySelectorAll('[data-multi-toggle]').forEach(item=>item.setAttribute('aria-expanded','false'));
      const menu=toggle.parentElement?.querySelector('.multi-menu');
      if(menu){menu.hidden=!willOpen;if(willOpen)menu.scrollTop=state.multiScroll[kind]||0;}
      toggle.setAttribute('aria-expanded',String(willOpen));
      return;
    }
    if(!event.target.closest?.('.chart-multi-picker')){document.querySelectorAll('.chart-multi-menu').forEach(item=>{item.hidden=true;});document.querySelectorAll('[data-chart-multi-trigger]').forEach(item=>item.setAttribute('aria-expanded','false'));}
    if(!event.target.closest?.('.multi-filter')&&state.multiOpen){
      state.multiOpen=null;
      document.querySelectorAll('.multi-menu').forEach(menu=>{menu.hidden=true;});
    }
    if(state.nodeDateOpen&&!event.target.closest?.('.ledger-node-date-filter')){
      state.nodeDateOpen=false;
      renderPreserveFilter();
    }
  });
  document.addEventListener('input',(event)=>{if(event.target.id==='dash-title'||event.target.id==='dash-metric-label')updateDashboardChartPreview();});
  document.addEventListener('change',(event)=>{
    const toggle=event.target.closest?.('input[data-site-col-toggle]');
    if(!toggle)return;
    const cols=siteColumns();cols[toggle.dataset.siteColToggle]=toggle.checked;
    try{localStorage.setItem(SITE_COL_STORE,JSON.stringify(cols));}catch(_){}
    const table=document.querySelector('.site-ledger-table');
    if(table)table.dataset.hiddenCols=hiddenSiteColumns();
    const count=document.querySelector('.ledger-col-details .text-button-count');
    if(count)count.textContent=`${SITE_COLUMN_DEFS.filter(([key])=>cols[key]).length}/${SITE_COLUMN_DEFS.length}`;
  });
  document.addEventListener('change',(event)=>{if(event.target.id==='dash-type'){syncDashboardTypeSettings();updateDashboardChartPreview();}else if(['dash-sort','dash-palette','dash-background','dash-topn','dash-show-values','dash-show-legend','dash-center-total'].includes(event.target.id))updateDashboardChartPreview();});
  document.addEventListener('change',(event)=>{
    if(event.target.id==='site-chart-group'){state.chartGroup=event.target.value;saveSiteLayout();render();return;}
    if(event.target.id==='site-chart-type'){state.chartType=event.target.value;saveSiteLayout();render();return;}
  });
  async function patchDesignSite(id, patch, message) {
    const site = siteById(id);
    if (!site) return;
    try {
      const data = await api('/api/sites/'+encodeURIComponent(id),{method:'PATCH',body:JSON.stringify(patch)});
      Object.assign(site,data.site);
      render();
      if (message) toast(message);
    } catch (error) { toast(error.message,true); }
  }
  async function patchDesignTicket(id, patch, message) {
    const site = siteById(id);
    if (!site) return;
    try {
      const data = await api('/api/sites/'+encodeURIComponent(id)+'/design-ticket',{method:'PATCH',body:JSON.stringify(patch)});
      site.design_ticket = data.design_ticket;
      render();
      if (message) toast(message);
    } catch (error) { toast(error.message,true); }
  }
  document.addEventListener('change',(event)=>{
    const status = event.target.closest?.('[data-design-page-status]');
    if(status){const site=siteById(status.dataset.designPageStatus);const patch={design_change_status:status.value};if(status.value!=='not_started'&&!site?.design_change_date)patch.design_change_date=localDate();void patchDesignSite(status.dataset.designPageStatus,patch,'设计变更状态已更新');return;}
    const date = event.target.closest?.('[data-design-page-date]');
    if(date){void patchDesignSite(date.dataset.designPageDate,{design_change_date:date.value},'设计变更日期已更新');return;}
    const note = event.target.closest?.('[data-design-page-note]');
    if(note){void patchDesignSite(note.dataset.designPageNote,{design_change_note:note.value},'设计变更说明已更新');return;}
    const ticketField = event.target.closest?.('[data-ticket-field]');
    if(ticketField&&ticketField.closest?.('[data-design-editor=design]')){
      const field=ticketField.dataset.ticketField;
      void patchDesignTicket(state.selected,{[field]:ticketField.value},'设计变更已更新');
      return;
    }
    const owner = event.target.closest?.('[data-design-page-owner]');
    if(owner){void patchDesignTicket(owner.dataset.designPageOwner,{owner:owner.value},'设计变更负责人已更新');return;}
    const due = event.target.closest?.('[data-design-page-due]');
    if(due){void patchDesignTicket(due.dataset.designPageDue,{due_date:due.value},'设计变更完成时限已更新');return;}
    const cost = event.target.closest?.('[data-design-page-cost]');
    if(cost){void patchDesignTicket(cost.dataset.designPageCost,{cost:cost.value},'设计变更预计费用已更新');return;}
    if(event.target.id==='design-keyword'){state.designKeyword=event.target.value;render();return;}
  });
  document.addEventListener('change',(event)=>{
    if(event.target.closest?.('#dashboard-chart-dialog'))updateDashboardChartPreview();
    if(event.target.matches?.('input[data-chart-multi-option]')){syncChartMultiLabel(event.target.dataset.chartMultiOption);return;}
    if(event.target.matches?.('#dash-project-options input[data-dash-project-option]')){syncDashboardProjectTrigger();updateDashboardChartPreview();return;}
    const checkbox=event.target.closest?.('input[data-multi-kind]');
    if(!checkbox)return;
    const kind=checkbox.dataset.multiKind;
    const menu=checkbox.closest('.multi-menu');const scroll=menu?menu.scrollTop:0;
    if(kind==='usage-project'){
      const optionValues=[...document.querySelectorAll('[data-multi-kind="usage-project"] input[data-multi-value]')].map(input=>input.dataset.multiValue);
      const current=state.usageProjects;
      const values=new Set(current==='all'?optionValues:current==='none'?[]:(Array.isArray(current)?current:[current]));
      if(checkbox.checked)values.add(checkbox.dataset.multiValue);else values.delete(checkbox.dataset.multiValue);
      state.usageProjects=values.size?[...values]:'none';state.multiOpen=kind;state.multiScroll[kind]=scroll;renderPreserveFilter();
      requestAnimationFrame(()=>{const next=document.querySelector('[data-multi-kind="usage-project"] .multi-menu');if(next)next.scrollTop=scroll;});
      return;
    }
    if(kind.startsWith('dash-')){
      const field={ 'dash-project':'project','dash-type':'type','dash-company':'company' }[kind];
      const filters={...loadDashboardFilters()};
      const optionValues=[...document.querySelectorAll(`[data-multi-kind="${kind}"] input[data-multi-value]`)].map(input=>input.dataset.multiValue);
      const values=new Set(filters[field]==='all'?optionValues:filters[field]==='none'?[]:(Array.isArray(filters[field])?filters[field]:[filters[field]]));
      if(checkbox.checked)values.add(checkbox.dataset.multiValue);else values.delete(checkbox.dataset.multiValue);
      filters[field]=values.size?[...values]:'none';
      saveDashboardFilters(filters);state.multiOpen=kind;state.multiScroll[kind]=scroll;render();
      requestAnimationFrame(()=>{const next=document.querySelector(`[data-multi-kind="${kind}"] .multi-menu`);if(next)next.scrollTop=scroll;});
      return;
    }
    const field=checkbox.dataset.multiKind==='ledger-type'?'engineeringType':'constructionCompany';
    const values=new Set(multiValues(state[field]));
    if(checkbox.checked)values.add(checkbox.dataset.multiValue);else values.delete(checkbox.dataset.multiValue);
    state.multiOpen=kind;state.multiScroll[kind]=scroll;
    state[field]=values.size?[...values]:'all';
    state.activeLedgerView=null;
    state.page=1;
    renderPreserveFilter();
    requestAnimationFrame(()=>{const next=document.querySelector(`[data-multi-kind="${kind}"] .multi-menu`);if(next)next.scrollTop=scroll;});
  });
  let chartDrag=null;
  function dashboardGridMetrics() {
    const grid=document.querySelector('.dashboard-grid');if(!grid)return null;
    const style=getComputedStyle(grid);const padding=parseFloat(style.paddingLeft)||14;const gap=14;
    const inner=grid.clientWidth-padding*2;const col=(inner-gap*11)/12;
    return {grid,inner,col,gap,padding};
  }
  document.addEventListener('pointerdown',(event)=>{
    const handle=event.target.closest?.('[data-chart-resize]');const head=event.target.closest?.('.dash-chart-head');
    const card=(handle||head)?.closest('[data-dashboard-chart]');
    if(!card||(!handle&&event.target.closest('button,summary')))return;
    const metrics=dashboardGridMetrics();if(!metrics)return;
    const rect=card.getBoundingClientRect();
    chartDrag={mode:handle?'resize':'move',id:card.dataset.dashboardChart,card,startX:event.clientX,startY:event.clientY,startW:rect.width,startH:rect.height,startLeft:card.offsetLeft,startTop:card.offsetTop,...metrics};
    chartDrag.x=Number(card.dataset.chartX)||0;chartDrag.y=Number(card.dataset.chartY)||0;chartDrag.w=Number(card.dataset.chartWidth)||4;chartDrag.h=Number(card.dataset.chartHeight)||340;
    event.preventDefault();event.stopPropagation();card.classList.add('is-resizing');document.body.classList.add('chart-dragging');
    try{(handle||head).setPointerCapture?.(event.pointerId);}catch(_){}
  });
  document.addEventListener('pointermove',(event)=>{
    if(!chartDrag)return;
    const {card,col,gap,inner,startX,startY,startW,startH,startLeft,startTop}=chartDrag;
    if(chartDrag.mode==='move'){
      const left=Math.max(0,Math.min(inner-card.offsetWidth,startLeft+event.clientX-startX));
      const top=Math.max(0,startTop+event.clientY-startY);
      const x=Math.max(0,Math.min(12-chartDrag.w,Math.round(left/col)));
      const y=Math.max(0,Math.round(top/20)*20);
      card.style.left=`${(x/12*100).toFixed(4)}%`;card.style.top=`${y}px`;
      card.dataset.chartX=x;card.dataset.chartY=y;chartDrag.x=x;chartDrag.y=y;
    }else{
      const width=startW+event.clientX-startX;const height=Math.max(260,startH+event.clientY-startY);
      const w=Math.max(2,Math.min(12,Math.round((width+gap)/(col+gap))));
      card.style.width=`calc(${(w/12*100).toFixed(4)}% - 14px)`;card.style.height=`${Math.round(height)}px`;
      card.dataset.chartWidth=w;card.dataset.chartHeight=Math.round(height);chartDrag.w=w;chartDrag.h=Math.round(height);fitDashboardChartScale(card);
    }
    card.closest('.dashboard-grid').style.minHeight=`${Math.max(420,card.offsetTop+card.offsetHeight+28)}px`;
  });
  document.addEventListener('pointerup',()=>{
    if(!chartDrag)return;
    const {id,card}=chartDrag;
    card.classList.remove('is-resizing');document.body.classList.remove('chart-dragging');chartDrag=null;
    saveChartLayout(id,{x:Number(card.dataset.chartX)||0,y:Number(card.dataset.chartY)||0,w:Number(card.dataset.chartWidth)||4,h:Number(card.dataset.chartHeight)||340});
    render();
  });
  document.addEventListener('change',(event)=>{
    const owner=event.target.closest?.('[data-daily-owner]');
    if(owner){void saveDailyOwner(owner);return;}
    const usage=event.target.closest?.('[data-usage-field]');
    if(usage)void saveMaterialUsageField(usage);
  });
  document.addEventListener('input',(event)=>{
    const field=usageSuggestField(event.target);
    if(!field)return;
    if(field==='name')syncUsageCatalogFields();
    showUsageSuggest(field);
  });
  document.addEventListener('focusin',(event)=>{
    const field=usageSuggestField(event.target);
    if(field&&$('material-usage-dialog')?.open)showUsageSuggest(field);
  });
  document.addEventListener('keydown',(event)=>{
    const field=usageSuggestField(event.target);
    if(!field)return;
    const panel=$('usage-suggest');
    if(!panel||panel.hidden)return;
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();
      const count=usageSuggestState.items.length;
      if(!count)return;
      usageSuggestState.index=(usageSuggestState.index+(event.key==='ArrowDown'?1:-1)+count)%count;
      panel.querySelectorAll('.usage-suggest-item').forEach((item,index)=>item.classList.toggle('is-active',index===usageSuggestState.index));
      panel.querySelector('.usage-suggest-item.is-active')?.scrollIntoView({block:'nearest'});
    }else if(event.key==='Enter'){
      if(usageSuggestState.index>=0){event.preventDefault();pickUsageSuggestion(usageSuggestState.index);}
    }else if(event.key==='Escape'){
      event.preventDefault();hideUsageSuggest();
    }
  },true);
  document.addEventListener('pointerdown',(event)=>{
    const item=event.target.closest?.('[data-usage-suggest-index]');
    if(!item)return;
    event.preventDefault();
    pickUsageSuggestion(Number(item.dataset.usageSuggestIndex));
  },true);
  document.addEventListener('click',(event)=>{
    const item=event.target.closest?.('[data-usage-suggest-index]');
    if(item){event.preventDefault();pickUsageSuggestion(Number(item.dataset.usageSuggestIndex));return;}
    if(event.target.closest?.('#usage-suggest'))return;
    if(usageSuggestField(event.target))return;
    hideUsageSuggest();
  });
  document.addEventListener('close',(event)=>{
    if(event.target.id==='material-usage-dialog')hideUsageSuggest();
  },true);
  function handleClick(event) {
    const tick=event.target.closest('.node-rail-dot');
    if(tick){
      setSiteSection('workflow',{scroll:false});
      $('drawer-body').querySelector(`[data-node-editor="${CSS.escape(tick.dataset.railNode)}"]`)?.scrollIntoView({block:'center'});
      return;
    }
    const nav=event.target.closest('#navigation [data-view]');if(nav){navigate(nav.dataset.view);return;}
    const mode=event.target.closest('[data-mode]');if(mode?.tagName==='BUTTON'){state.mode=mode.dataset.mode;renderPreserveFilter();return;}
    const page=event.target.closest('button[data-page]');if(page){state.page=Number(page.dataset.page);renderPreserveFilter();return;}
    const button=event.target.closest('[data-action]');
    if(!button){const row=event.target.closest('[data-site-row]');if(row&&!event.target.closest('a,input,select,textarea,[data-inline-field]')){row.querySelector('button')?.focus({preventScroll:true});openSite(row.dataset.siteRow,row.querySelector('button')?.dataset.focusNode);}return;}
    const action=button.dataset.action;
    if(action==='toggle-node-date'){state.nodeDateOpen=!state.nodeDateOpen;renderPreserveFilter();return;}
    if(action==='ledger-node-pick'){const node=button.dataset.node||'all';state.ledgerNode=state.ledgerNode===node?'all':node;state.page=1;state.activeLedgerView=null;state.bulk={mode:false,ids:new Set()};state.multiOpen=null;renderPreserveFilter();return;}
    if(action==='clear-node-date'){state.nodeDateFrom='';state.nodeDateTo='';state.page=1;state.activeLedgerView=null;renderPreserveFilter();return;}
    if(action.startsWith('vault-')||action.startsWith('credential-')||action.startsWith('recovery-')||action==='lock-vault'){void handleCredentialAction(action,button);return;}
    if(action==='toggle-site-focus'){void toggleFocus('site',button.dataset.siteId,button);return;}
    if(action==='toggle-project-focus'){void toggleFocus('project',button.dataset.projectId,button);return;}
    if(action==='toggle-overview-orientation'){state.overviewTransposed=!state.overviewTransposed;render();return;}
    const actions={'today-open-due':()=>{state.due=button.dataset.due||'overdue';navigate('reminders');},'today-open-design':()=>navigate('design'),'today-open-project':()=>{state.project=[button.dataset.project];navigate('ledger');},'today-open-gap':()=>{const gap=button.dataset.gap;if(gap==='unassigned'){navigate('unassigned');return;}state.actualMode=gap==='actual'?'empty':'all';navigate('ledger');},'drawer-jump-unfinished':()=>{const node=button.dataset.node;const info=state.nodes.find((item)=>item.id===node);setSiteSection(info?.id==='materials'?'materials':'workflow',{scroll:false});const target=node?$('drawer-body').querySelector(`[data-node-editor="${node}"]`):$('drawer-body').querySelector('.node-editor');if(target){target.scrollIntoView({behavior:'smooth',block:'center'});const focus=target.querySelector('select,input,textarea');if(focus)focus.focus({preventScroll:true});}},'drawer-close':()=>closeSite(),'copy-project-code':()=>void copyProjectCode(button),'choose-site-project':()=>chooseSiteProject(button.dataset.project),'toggle-project-picker':openProjectPicker,'copy-resource-entry-name':copyResourceEntryName,'reset-site-columns':resetSiteColWidths,'undo-bulk-edit':()=>void undoBulkEdit(),'toggle-site-density':toggleSiteDensity,'reset-site-columns-visible':()=>{state.siteCols=Object.fromEntries(SITE_COLUMN_DEFS.map(([key])=>[key,true]));try{localStorage.setItem(SITE_COL_STORE,JSON.stringify(state.siteCols));}catch(_){}render();},'toggle-advanced-filters':()=>{state.filtersAdvanced=!state.filtersAdvanced;render();},'toggle-bulk-sites':()=>toggleBulkSites('delete'),'toggle-bulk-sites-edit':()=>toggleBulkSites('edit'),'open-bulk-edit-sites':()=>openBulkEditSites(),'select-bulk-filtered':selectBulkFilteredSites,'bulk-preview':openBulkPreview,'reminder-category':()=>{state.dueCategory=button.dataset.category||'all';render();},'new-rule':()=>openReminderRuleEdit(),'edit-rule':()=>openReminderRuleEdit(button.dataset.rule),'close-rule':()=>$('reminder-rule-dialog').close(),'save-rule':()=>void saveReminderRule(),'toggle-rule':()=>void toggleReminderRule(button.dataset.rule),'delete-rule':()=>void deleteReminderRule(button.dataset.rule),'open-rule-site':()=>openSite(button.dataset.site,button.dataset.ruleTarget||''),'preview-site':()=>previewSite(button.dataset.site),'close-preview':()=>$('site-preview').close(),'preview-open-page':()=>{const id=button.dataset.site;$('site-preview').close();openSite(id);},'site-page-back':()=>closeSite(),'site-page-section':()=>scrollSitePageSection(button.dataset.section),'new-dashboard-chart':()=>openDashboardChart(),'remove-dashboard-filter':()=>{const f={...loadDashboardFilters()};const key=button.dataset.key;if(key==='nodeState')f.nodeState='all';else if(key==='actualMode'){f.actualMode='all';f.actualDate='';f.actualFrom='';f.actualTo='';}else f[key]='all';saveDashboardFilters(f);render();},'reset-dashboard-filters':()=>{saveDashboardFilters({...DASH_FILTER_DEFAULTS});render();},'edit-dashboard-chart':()=>openDashboardChart(button.dataset.chart),'close-dashboard-chart':()=>$('dashboard-chart-dialog').close(),'save-dashboard-chart':()=>void saveDashboardChart(),'delete-dashboard-chart':()=>void deleteDashboardChart(button.dataset.chart),'compact-dashboard':()=>{saveDashboardCharts(dashboardCharts().map(chart=>({...chart,h:dashboardCompactHeight(chart)})));render();toast('已按内容收紧图表高度');},'reset-dashboard':()=>resetDashboard(),'drill-gap':()=>openDashboardDetail(button.dataset.chart,button.dataset.project||'',button.dataset.node||'',button.dataset.other||''),'open-rule-doc':()=>{void materials.open(button.dataset.doc);},'close-bulk-edit-sites':()=>$('bulk-edit-sites-dialog').close(),'submit-bulk-edit-sites':()=>void submitBulkEditSites(),'exit-bulk-sites':()=>{state.bulk={mode:false,ids:new Set()};render();},'select-page-sites':()=>{const sites=sortedLedgerSites(ledgerSites());const size=ledgerPageSize();const pages=Math.max(1,Math.ceil(sites.length/size));state.page=Math.min(state.page,pages);const pageRows=sites.slice((state.page-1)*size,state.page*size);for(const s of pageRows)state.bulk.ids.add(s.id);renderPreserveFilter();},'delete-bulk-sites':()=>{void deleteSites([...state.bulk.ids]);},'sort-sites':()=>{const key=button.dataset.sort;if(!key)return;state.sort={key,dir:state.sort.key===key&&state.sort.dir==='asc'?'desc':'asc'};if(state.bulk.mode)state.bulk.ids=new Set();state.page=1;renderPreserveFilter();},'delete-site':()=>{if(state.selected)void deleteSites([state.selected],true);},'load-full-ledger':loadFullLedger,'import-sites':openImportSites,'close-import-sites':()=>$('import-sites-dialog').close(),'submit-import-sites':()=>void submitImportSites(),reload:bootstrap,'new-site':()=>openCreate('site'),'new-project':()=>openCreate('project'),'close-site':closeSite,'site-prev':()=>void navigateSite(-1),'open-material-usage':openMaterialUsageDialog,'open-global-search':openGlobalSearch,'close-global-search':closeGlobalSearch,'global-result':()=>openGlobalSearchResult(Number(button.dataset.globalResult)),'export-usage':()=>exportUsageCSV(),'usage-range':()=>{const days=Number(button.dataset.days)||0;state.usageTo=today();state.usageFrom=addDays(today(),-days);render();},'usage-reset':()=>{state.usageFrom='';state.usageTo='';state.usageMaterial='';state.usageScope='all';state.usageProjects='all';state.usageVarianceOnly=false;state.multiOpen=null;render();},'usage-day':()=>{state.usageFrom=state.usageTo=button.dataset.day;render();},'usage-site':()=>{const site=siteById(button.dataset.site);if(site){navigate('ledger');openSite(site.id);}},'close-material-usage':()=>$('material-usage-dialog').close(),'save-material-usage':()=>void saveMaterialUsageDialog(),'delete-material-usage':()=>void deleteMaterialUsage(button.dataset.usageId),'edit-material-usage':()=>startMaterialUsageEdit(button.closest('.usage-row')),'save-material-usage-row':()=>void saveMaterialUsageRow(button.closest('.usage-row')),'cancel-material-usage-edit':()=>cancelMaterialUsageEdit(button.closest('.usage-row')),'mark-material-design-change':()=>void markMaterialDesignChange(),'ignore-reminder':()=>void setReminderIgnored(button.dataset.site,button.dataset.node,true),'restore-reminder':()=>void setReminderIgnored(button.dataset.site,button.dataset.node,false),'due-filter-ignored':()=>{state.due='ignored';render();},'site-next':()=>void navigateSite(1),'close-detail':()=>$('detail-dialog').close(),'close-create':()=>{if(!$('create-submit').disabled)$('create-dialog').close();},'open-site':()=>{if(state.bulk.mode)return;openSite(button.dataset.site,button.dataset.focusNode);},'open-material-reminder':()=>{void materials.open(button.dataset.doc);},'complete-installation':()=>{const siteId=button.dataset.site;if(!siteId)return;void (async()=>{try{await api('/api/sites/'+encodeURIComponent(siteId),{method:'PATCH',body:JSON.stringify({nodes:{installation:{status:'done'}}})});await bootstrap();renderPreserveFilter();toast('已标记安装单完成，提醒已清除');}catch(error){toast(error.message,true);}})();},'matrix-detail':()=>openDetail(button.dataset.node,button.dataset.project),'ledger-status':()=>{if(!['all','done','pending','unknown'].includes(button.dataset.status))return;state.status=button.dataset.status;state.page=1;renderPreserveFilter();},'design-filter':()=>{state.designFilter=button.dataset.filter;render();},'design-refresh':()=>render(),'set-site-layout':()=>{state.siteLayout=button.dataset.layout;saveSiteLayout();render();},'set-board-group':()=>{state.boardGroup=button.dataset.group;saveSiteLayout();render();},'site-chart-drill':()=>{const label=button.dataset.group;if(state.chartGroup==='project'){const project=state.projects.find(item=>item.name===label);if(project)state.project=[project.id];}else if(state.chartGroup==='type'){state.engineeringType=[`type:${label}`];}else if(state.chartGroup==='company'){state.constructionCompany=[`company:${label}`];}else{const entry=Object.entries(STATUSES).find(([,value])=>value===label);if(entry)state.status=entry[0];}state.siteLayout='table';saveSiteLayout();render();},'completion-filter':()=>{const kind=button.dataset.kind;state.completionFilter=state.completionFilter===kind||kind==='all'?'all':kind;state.page=1;state.bulk={mode:false,ids:new Set()};render();},'open-ledger-view':openLedgerViewDialog,'export-filtered':()=>void exportFilteredCSV(),'open-project-list':openProjectList,'close-project-list':()=>$('project-list-dialog').close(),'open-project-detail':()=>openProjectDetail(button.dataset.project),'close-project-detail':()=>$('project-detail-dialog').close(),'open-project-site':()=>{$('project-detail-dialog').close();openSite(button.dataset.site);},'close-ledger-view':()=>$('ledger-view-dialog').close(),'confirm-ledger-view':saveLedgerViewFromDialog,'delete-ledger-view':deleteLedgerView,'reset-filters':()=>{Object.assign(state,{project:'all',keyword:'',status:'all',ledgerNode:'all',engineeringType:'all',problemStatus:'all',constructionCompany:'all',completionFilter:'all',actualMode:'all',actualDate:'',actualFrom:'',actualTo:'',initiationMode:'all',initiationDate:'',initiationFrom:'',initiationTo:'',nodeDateFrom:'',nodeDateTo:'',nodeDateOpen:false,page:1,bulk:{mode:false,ids:new Set()},sort:{key:'default',dir:'asc'}});render();},backup:createBackup,'restore-history-node':()=>void restoreHistoryNode(button),'preview-backup-prune':()=>void previewBackupPrune(),'run-backup-prune':()=>void runBackupPrune(),export:exportCSV,'restore-backup':()=>void restoreSelectedBackup(),'refresh-backups':()=>{state.backups=null;void loadBackups();},'refresh-onedrive':()=>{state.oneDrive=null;void loadOneDriveBackup();},'import-backup-zip':()=>void importBackupZip(),'refresh-ai':()=>{state.aiClients=null;state.aiAudit=null;void loadAiAccess();},'create-ai-client':()=>void createAiClient(),'revoke-ai-client':()=>void revokeAiClient(button.dataset.client),'copy-ai-token':()=>void copyAiToken(button),'choose-attachment':()=>$('attachment-file').click()};
    if(actions[action])void actions[action]();
  }
  function handleFilter(event) {
    const el=event.target;
    if(el.classList?.contains('date-text')&&event.type==='input')return;
    if(el.id==='usage-variance-only'){if(event.type==='change'){state.usageVarianceOnly=el.checked;state.page=1;renderPreserveFilter();}return;}
    const fields={'status-filter':'status','node-filter':'ledgerNode','type-filter':'engineeringType','company-filter':'constructionCompany','problem-filter':'problemStatus','keyword-filter':'keyword','due-filter':'due','actual-mode':'actualMode','actual-date':'actualDate','actual-from':'actualFrom','actual-to':'actualTo','initiation-mode':'initiationMode','initiation-date':'initiationDate','initiation-from':'initiationFrom','initiation-to':'initiationTo','node-date-from':'nodeDateFrom','node-date-to':'nodeDateTo','usage-from':'usageFrom','usage-to':'usageTo','usage-material':'usageMaterial','usage-scope':'usageScope'};
    if(el.id==='ledger-page-size'){setLedgerPageSize(el.value);return;}
    if(el.id==='ledger-sort-quick'){const key=el.value;state.sort={key,dir:key==='updated'?'desc':'asc'};state.page=1;state.activeLedgerView=null;renderPreserveFilter();return;}
    if(!fields[el.id])return;
    state[fields[el.id]]=el.value;state.activeLedgerView=null;state.page=1;if(state.bulk.mode)state.bulk.ids=new Set();
    clearTimeout(filterTimer);
    // Chinese IME: never rebuild the page mid-composition, or the candidate window breaks.
    if(el.id==='keyword-filter'&&(searchComposing||event.isComposing))return;
    if(el.id==='keyword-filter'||el.id==='usage-material')filterTimer=setTimeout(()=>{if(!searchComposing)renderPreserveFilter();},180);else renderPreserveFilter();
  }
  function handleBulkChange(event) {
    const box=event.target.closest?.('[data-bulk-site]');
    if(box){const id=box.dataset.bulkSite;if(box.checked)state.bulk.ids.add(id);else state.bulk.ids.delete(id);const count=$('bulk-count');if(count)count.textContent=state.bulk.ids.size;const del=document.querySelector('[data-action=delete-bulk-sites]');if(del)del.disabled=!state.bulk.ids.size;const edit=document.querySelector('[data-action=open-bulk-edit-sites]');if(edit)edit.disabled=!state.bulk.ids.size;return;}
    if(event.target.id==='bulk-all'){const sites=ledgerSites();const pageSize=ledgerPageSize();const pages=Math.max(1,Math.ceil(sites.length/pageSize));const page=Math.min(state.page,pages);const rows=sites.slice((page-1)*pageSize,page*pageSize);if(event.target.checked)for(const s of rows)state.bulk.ids.add(s.id);else for(const s of rows)state.bulk.ids.delete(s.id);renderPreserveFilter();}
  }  function handleEdit(event) {
    const el=event.target;if(!state.selected)return;
    if(el.id==='attachment-file'){if(event.type==='change')void uploadAttachment(el.files[0]);return;}
    if(el.id==='site-project-name'){if(event.type==='input'&&!event.isComposing){const matched=applySiteProjectName(el);if(matched)closeSiteProjectMenu();else openSiteProjectMenu(el.value);}return;}
    if(!el.dataset.field&&!el.dataset.nodeField)return;
    const immediate=el.tagName==='SELECT'||el.type==='date'||el.classList.contains('date-text');
    if(immediate&&event.type!=='change')return;
    if(!immediate&&event.type!=='input')return;
    if(event.isComposing)return;
    let patch;
    if(el.dataset.field){
      const field=el.dataset.field,draft=drafts.get(state.selected);
      let value=el.value;
      if(field==='name')value=value.replace(/\s*\n\s*/g,' ').trim();
      patch={[field]:field==='project_id'?(value||null):value};
      if(field==='resource_entry_name'&&draft)draft.resource_entry_name_is_default=false;
      if(field==='name'){
        $('drawer-title').textContent=value||'站点档案';
        if(draft&&draft.resource_entry_name_is_default!==false){
          draft.resource_entry_name=value;
          const resourceInput=$('site-resource_entry_name');if(resourceInput)resourceInput.value=value;
        }
      }
    }
    else {patch={nodes:{[el.dataset.node]:{[el.dataset.nodeField]:el.value}}};if(el.dataset.nodeField==='status'){const badge=[...$('drawer-body').querySelectorAll('[data-node-state]')].find((b)=>b.dataset.nodeState===el.dataset.node);if(badge){badge.innerHTML=`<i class="node-status-dot ${esc(el.value)}"></i>${STATUSES[el.value]}`;}}}
    if(el.dataset.field==='design_change_status'){
      const heading=$('drawer-body').querySelector('.design-fold summary');
      if(heading)heading.textContent='设计变更 · '+(DESIGN_STATUSES[el.value]||'无')+'　展开';
      const status=el.value;const stateBadge=$('drawer-body').querySelector('[data-design-state]');
      if(stateBadge)stateBadge.innerHTML=`<i class="node-status-dot ${esc(status)}"></i>${esc(DESIGN_STATUSES[status]||status)}`;
    }
    queueEdit(state.selected,patch,immediate);
    if(el.dataset.nodeField || el.dataset.field==='design_change_status'){
      const current=drafts.get(state.selected);
      const summary=$('drawer-body').querySelector('.drawer-summary');
      if(current && summary)summary.outerHTML=drawerSummaryHTML(current);
      if(current)labelNodeRows($('drawer-body'),current);
    }
  }

  document.addEventListener('keydown',(event)=>{if(event.target.id==='site-name'&&event.key==='Enter'){event.preventDefault();event.target.blur();}},true);
  document.addEventListener('click',handleClick);
  document.addEventListener('pointerdown',(event)=>{if(projectPickerOpen&&!$('project-picker')?.contains(event.target)&&!$('project-filter')?.contains(event.target))closeProjectPicker(false);if(!event.target.closest?.('.project-name-control'))closeSiteProjectMenu();},true);
  document.addEventListener('keydown',(event)=>{if(projectPickerOpen&&event.key==='Escape'){event.preventDefault();event.stopPropagation();closeProjectPicker(true);}else if(event.target.id==='project-filter'&&event.key==='ArrowDown'){event.preventDefault();if(!projectPickerOpen)openProjectPicker();else $('project-search').focus();}},true);
  window.addEventListener('resize',positionProjectPicker);
  window.addEventListener('resize',()=>requestAnimationFrame(()=>{fitScrollTables();if(state.view==='dashboard')fitDashboardChartScales();}));
  window.addEventListener('scroll',positionProjectPicker,true);
  $('main-content').addEventListener('input',handleFilter);$('main-content').addEventListener('change',handleFilter);
  document.addEventListener('submit',(event)=>{
    if(event.target.id==='vault-setup-form'){
      event.preventDefault();
      const password=$('vault-new-password').value;const confirmation=$('vault-confirm-password').value;
      const error=$('vault-setup-error');
      setupVault(password,confirmation).catch((err)=>{error.textContent=err.message;error.hidden=false;});
      return;
    }
    if(event.target.id==='vault-unlock-form'){
      event.preventDefault();
      const error=$('vault-unlock-error');const password=$('vault-unlock-password').value;
      unlockVault(password).catch((err)=>{error.textContent=err.message;error.hidden=false;});
      return;
    }
    if(event.target.id==='vault-reset-form'){
      event.preventDefault();
      const error=$('vault-reset-error');error.hidden=true;
      const code=$('vault-reset-code').value;const password=$('vault-reset-password').value;const confirm=$('vault-reset-confirm').value;
      resetVaultWithRecovery(code,password,confirm).catch((err)=>{error.textContent=err.message;error.hidden=false;});
      return;
    }
    if(event.target.id==='credential-form'){
      event.preventDefault();
      void saveCredentialFromForm();
    }
  });
  document.addEventListener('input',(event)=>{
    if(event.target.id!=='credential-search')return;
    if(searchComposing||event.isComposing)return;
    state.credentialSearch=event.target.value;
    state.credentialSelected=new Set();
    clearTimeout(credentialFilterTimer);
    credentialFilterTimer=setTimeout(()=>{if(!searchComposing&&state.view==='credentials')renderPreserveFilter();},150);
  });
  document.addEventListener('change',(event)=>{
    const checkbox = event.target.closest?.('[data-credential-select]');
    if (checkbox) {
      const id = checkbox.dataset.credentialSelect;
      if (checkbox.checked) state.credentialSelected.add(id);
      else state.credentialSelected.delete(id);
      checkbox.closest('.credential-row')?.classList.toggle('is-selected', checkbox.checked);
      syncCredentialBulkBar();
      return;
    }
    if (event.target.id === 'credential-select-all') {
      const visible = (state.credentials || []).filter(credentialMatches);
      if (event.target.checked) visible.forEach((entry) => state.credentialSelected.add(entry.id));
      else visible.forEach((entry) => state.credentialSelected.delete(entry.id));
      visible.forEach((entry) => {
        const box = document.querySelector(`[data-credential-select="${CSS.escape(entry.id)}"]`);
        if (box) box.checked = event.target.checked;
        box?.closest('.credential-row')?.classList.toggle('is-selected', event.target.checked);
      });
      syncCredentialBulkBar();
    }
  });
  document.addEventListener('pointerdown',touchVault,{passive:true});
  document.addEventListener('keydown',touchVault);
  setInterval(()=>{if(vaultKey&&Date.now()-vaultLastUsed>10*60*1000){lockVault();toast('密码库已自动锁定');}},30000);
  document.addEventListener('toggle',(event)=>{const details=event.target.closest?.('[data-site-history]');if(!details||!details.open||details.dataset.loaded)return;void loadSiteHistory(details);},true);
  document.addEventListener('pointerdown',(event)=>{const handle=event.target.closest?.('.site-col-resize');if(handle)startSiteColResize(event,handle);});
  document.addEventListener('pointermove',moveSiteColResize);
  document.addEventListener('pointerup',endSiteColResize);
  document.addEventListener('pointercancel',endSiteColResize);
  document.addEventListener('dblclick',(event)=>{const cell=event.target.closest?.('.inline-cell[data-inline-field]');if(cell&&cell.closest('.site-ledger-table')){event.preventDefault();startInlineEdit(cell);return;}const handle=event.target.closest?.('.site-col-resize');if(!handle)return;const table=handle.closest('table');if(!table)return;const widths=loadColWidths(table);delete widths[handle.dataset.col];if(table.classList.contains('usage-table')){usageColWidths={};try{localStorage.removeItem(USAGE_COL_STORAGE);}catch(_){}}else if(table.classList.contains('design-table'))designColWidths=widths;else siteColWidths=widths;if(!table.classList.contains('usage-table'))persistColWidths(table);const th=handle.closest('th');if(th)th.style.width='';table.style.width='';table.style.minWidth='';if(table.classList.contains('usage-table')){for(const item of siteColThs(table))item.style.width='';}applyColWidths(table);});
  document.addEventListener('keydown',(event)=>{const handle=event.target.closest?.('.site-col-resize');if(!handle||!['ArrowLeft','ArrowRight'].includes(event.key))return;event.preventDefault();const th=handle.closest('th');const table=handle.closest('table');if(!table)return;const widths=loadColWidths(table);const current=widths[handle.dataset.col]||Math.round(th.getBoundingClientRect().width);const width=Math.max(50,current+(event.key==='ArrowRight'?10:-10));widths[handle.dataset.col]=width;th.style.width=width+'px';persistColWidths(table);resizeSiteTableToWidths(table);});
  document.addEventListener('change',(event)=>{if(event.target.id==='rule-kind')syncReminderRuleKind(true);else if(event.target.id==='rule-target')syncMaterialRuleDefaultAmount();else if(['rule-trigger','rule-unit'].includes(event.target.id))updateReminderRulePreview();});
  document.addEventListener('input',(event)=>{if(event.target.id==='rule-amount')updateReminderRulePreview();});
  document.addEventListener('change',(event)=>{if(['dash-actual-mode','dash-node'].includes(event.target.id))syncDashboardFilterInputs();});
  const readDashboardMulti = (id) => {
    const root = document.querySelector(`#${id}`)?.closest('.multi-filter');
    if (!root) return 'all';
    const boxes = [...root.querySelectorAll('input[data-multi-value]')];
    const checked = boxes.filter(box => box.checked).map(box => box.dataset.multiValue);
    if (checked.length === boxes.length) return 'all';
    if (!checked.length) return 'none';
    return checked;
  };
  const readDashboardSlicer = () => {
    const node = $('slicer-node')?.value || 'all';
    return {project:readDashboardMulti('slicer-project'), type:readDashboardMulti('slicer-type'), company:readDashboardMulti('slicer-company'), node, nodeState: node === 'all' ? 'all' : ($('slicer-node-state')?.value || 'all'), actualMode: $('slicer-actual-mode')?.value || 'all', actualDate: $('slicer-actual-date')?.value || '', actualFrom: $('slicer-actual-from')?.value || '', actualTo: $('slicer-actual-to')?.value || ''};
  };
  document.addEventListener('change',(event)=>{
    if(event.target.id && event.target.id.startsWith('slicer-')){
      const filters=readDashboardSlicer();
      const field={'slicer-project':'project','slicer-type':'type','slicer-company':'company'}[event.target.id];
      if(field)filters[field]=event.target.value==='all'?'all':[event.target.value];
      saveDashboardFilters(filters);render();
    }
  });

  $('main-content').addEventListener('change',handleBulkChange);
  document.addEventListener('change',(event)=>{const toggle=event.target.closest?.('[data-bulk-edit-toggle]');if(!toggle)return;if(toggle.dataset.bulkEditToggle==='nodes'){$('node-key').disabled=!toggle.checked;$('node-status').disabled=!toggle.checked;return;}const input=$(toggle.dataset.bulkEditToggle);if(input)input.disabled=!toggle.checked;});
  $('main-content').addEventListener('compositionstart',(event)=>{if(event.target.id==='keyword-filter'||event.target.id==='usage-material'||event.target.id==='credential-search'){searchComposing=true;clearTimeout(filterTimer);clearTimeout(credentialFilterTimer);}},true);
  $('main-content').addEventListener('compositionend',(event)=>{
    if(event.target.id!=='keyword-filter'&&event.target.id!=='usage-material'&&event.target.id!=='credential-search')return;
    searchComposing=false;
    if(event.target.id==='usage-material')state.usageMaterial=event.target.value;
    else if(event.target.id==='credential-search')state.credentialSearch=event.target.value;
    else state.keyword=event.target.value;
    state.page=1;clearTimeout(filterTimer);clearTimeout(credentialFilterTimer);renderPreserveFilter();
  },true);
  $('drawer-body').addEventListener('input',handleEdit);$('drawer-body').addEventListener('change',handleEdit);
  $('drawer-body').addEventListener('compositionend',(event)=>handleEdit({target:event.target,type:'input',isComposing:false}));
  $('drawer-body').addEventListener('focusin',(event)=>{if(event.target.id==='site-project-name')openSiteProjectMenu('');});
  $('drawer-body').addEventListener('click',(event)=>{if(event.target.id==='site-project-name')openSiteProjectMenu('');});
  $('drawer-body').addEventListener('keydown',(event)=>{
    const input=event.target.id==='site-project-name'?event.target:null;
    const option=event.target.closest?.('.site-project-option');
    if(!input&&!option)return;
    const menu=$('site-project-options');
    if(!menu||menu.hidden)return;
    const options=[...menu.querySelectorAll('.site-project-option')].filter((item)=>!item.hidden);
    if(event.key==='Escape'){event.preventDefault();closeSiteProjectMenu();$('site-project-name')?.focus();return;}
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();
      if(!options.length)return;
      let index=options.indexOf(document.activeElement);
      index=event.key==='ArrowDown'?(index+1)%options.length:(index<=0?options.length-1:index-1);
      options[index].focus();
      return;
    }
    if(event.key==='Enter'&&option){event.preventDefault();option.click();}
  });
  $('create-form').addEventListener('submit',submitCreate);
  $('create-fields').addEventListener('input',(event)=>{if(event.target.id==='create-name')event.target.setCustomValidity('');});
  $('site-drawer').addEventListener('cancel',(event)=>{event.preventDefault();closeSite();});
  document.addEventListener('keydown',(event)=>{
    if(!$('site-drawer')?.open||event.isComposing||event.ctrlKey||event.metaKey)return;
    if(event.target.closest?.('input,textarea,select,[contenteditable="true"]'))return;
    const previous=(event.altKey&&event.key==='ArrowUp')||(!event.altKey&&(event.key==='k'||event.key==='K'));
    const next=(event.altKey&&event.key==='ArrowDown')||(!event.altKey&&(event.key==='j'||event.key==='J'));
    if(!previous&&!next)return;
    event.preventDefault();
    void navigateSite(previous?-1:1);
  });
  $('create-dialog').addEventListener('cancel',(event)=>{if($('create-submit').disabled)event.preventDefault();});
  $('detail-dialog').addEventListener('close',()=>{const detail=state.detail;state.detail=null;if(detail){const trigger=[...$('main-content').querySelectorAll('button[data-action="matrix-detail"]')].find((button)=>button.dataset.node===detail.nodeId&&button.dataset.project===detail.project);trigger?.focus({preventScroll:true});}});
  $('drawer-retry').addEventListener('click',()=>{if(state.selected)retrySave(state.selected);});
  $('global-save').addEventListener('click',()=>{for(const [id,q] of queues)if(q.error)retrySave(id);materials.retryAll();});
  $('global-search-button').addEventListener('click',openGlobalSearch);
  $('global-search-input').addEventListener('input',(event)=>renderGlobalSearch(event.target.value));
  $('global-search-input').addEventListener('keydown',(event)=>{
    if(event.key==='ArrowDown'){event.preventDefault();moveGlobalSearch(1);}
    else if(event.key==='ArrowUp'){event.preventDefault();moveGlobalSearch(-1);}
    else if(event.key==='Enter'){event.preventDefault();openGlobalSearchResult(globalSearchIndex);}
  });
  document.addEventListener('keydown',(event)=>{
    if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){event.preventDefault();if($('global-search-dialog').open)closeGlobalSearch();else openGlobalSearch();}
    else if(event.key==='Escape'&&$('global-search-dialog').open){closeGlobalSearch();}
  });

  document.querySelector('.brand').addEventListener('click',(event)=>{event.preventDefault();navigate('today');});
  window.addEventListener('beforeunload',(event)=>{if([...queues.values()].some((q)=>q.inFlight||hasPatch(q.pending)||q.error)){event.preventDefault();event.returnValue='';}});
  window.addEventListener('hashchange',()=>{const view=location.hash.slice(1);if(view!==state.view&&VIEWS.some((v)=>v.id===view))navigate(view);});
  for(const el of document.querySelectorAll('.icon-button[data-action^="close-"]'))el.innerHTML=icon('close');
  $('site-drawer').dataset.testid='site-drawer';
  async function importMaterialsFile(file){
    const response=await fetch('/api/materials/import',{method:'POST',headers:{'X-Local-Token':state.token,'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'},body:file});
    const text=await response.text();let data;try{data=JSON.parse(text);}catch(_){throw new Error(`服务返回无法读取的数据（HTTP ${response.status}）`);}
    if(!response.ok)throw new Error(data.error||`导入失败（HTTP ${response.status}）`);
    return data;
  }
  materials.init({api,shortProject,siteLabel,importMaterials:importMaterialsFile,token:()=>state.token,projects:()=>state.projects,sites:()=>state.sites,isView:()=>state.view==='materials',saveChanged:updateSaveStatus,toast,today,flushAll:flushSaves,openSite:(id)=>{if($('site-drawer').open)$('site-drawer').close();openSite(id);},createSite:(callback)=>{materialCreateCallback=callback;openCreate('site');$('create-project').value='';},openSiteImport:()=>openImportSites(),materialsChanged:()=>void refreshMaterialDocs()});
  memos.init({api,token:()=>state.token,projects:()=>state.projects,sites:()=>state.sites,toast,today});
  $('create-dialog').addEventListener('close',()=>{if(!$('create-submit').disabled)materialCreateCallback=null;});
  document.addEventListener('click',event=>{
    const day=event.target.closest('[data-week]');
    if(day){
      workDay=Number(day.dataset.week);
      document.querySelector('.today-tasks').innerHTML=duePanel(dailyDueRows());
    }
    const tab=event.target.closest('[data-risk-tab]');
    if(tab){
      document.querySelectorAll('[data-risk-tab]').forEach(b=>b.setAttribute('aria-pressed',String(b===tab)));
      document.querySelectorAll('[data-preview]').forEach(p=>p.hidden=p.dataset.preview!==tab.dataset.riskTab);
    }
    const select=event.target.closest('[data-choice]');
    if(select){
      const target=$(select.dataset.choice);
      if(!target)return;
      target.value=select.dataset.value;
      target.dispatchEvent(new Event('change',{bubbles:true}));
    }
  });
  function foldRail(folded) {
    document.body.classList.toggle('rail-folded',folded);
    $('rail-toggle').setAttribute('aria-expanded',String(!folded));
    requestAnimationFrame(fitScrollTables);
  }
  foldRail(localStorage.getItem('telecom.rail')==='folded');
  $('rail-toggle').addEventListener('click',()=>{
    const folded=!document.body.classList.contains('rail-folded');
    foldRail(folded);
    localStorage.setItem('telecom.rail',folded?'folded':'wide');
  });
  document.addEventListener('input',e=>{if(e.target.dataset.valueHint)e.target.title=e.target.value;});
  document.addEventListener('change',e=>{if(e.target.matches('select'))syncChoice(e.target);});
  document.addEventListener('click',e=>{
    document.querySelectorAll('details.more[open],details.filters[open]').forEach(menu=>{
      if(!menu.contains(e.target)||e.target===menu||e.target.closest('[data-dismiss]')||
        (menu.matches('.more')&&e.target.closest('button')&&!e.target.closest('.ledger-col-details')))menu.open=false;
    });
  });
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape' && state.filtersAdvanced && !document.querySelector('dialog[open]')){state.filtersAdvanced=false;render();}
    if(e.key==='Escape')document.querySelectorAll('.more[open],.filters[open]').forEach(el=>el.open=false);
  });
  ensureProjectPicker();
  try { const saved=JSON.parse(localStorage.getItem(SITE_LAYOUT_STORE)||'{}'); if(['table','board','list','chart'].includes(saved.layout))state.siteLayout=saved.layout; if(['project','status'].includes(saved.boardGroup))state.boardGroup=saved.boardGroup; if(['project','type','company','status'].includes(saved.chartGroup))state.chartGroup=saved.chartGroup; if(['bar','donut','number'].includes(saved.chartType))state.chartType=saved.chartType; } catch (_) {}
  if(!localStorage.getItem(SITE_LAYOUT_STORE)&&window.matchMedia('(max-width:700px)').matches)state.siteLayout='list';
  const initialView=location.hash.slice(1);if(VIEWS.some((v)=>v.id===initialView))state.view=initialView;
  new MutationObserver(queueDateEnhance).observe(document.body,{childList:true,subtree:true});
  queueDateEnhance();
  void bootstrap();
})();
