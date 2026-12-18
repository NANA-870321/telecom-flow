from pathlib import Path
p=Path(r"D:\DSH_workspace\日常对话\telecom-flow\static\app.js")
s=p.read_text(encoding="utf-8")
start=s.index("  function ruleRemindersHTML(scopeSites) {")
end=s.index("  function openReminderRuleEdit(id = null) {")
new_rule=r'''  function reminderRuleBasis(row) {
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
  function reminderTaskRow(task) {
    const remaining = daysBetween(today(), task.due);
    const timing = remaining < 0 ? `逾期 ${Math.abs(remaining)} 天` : remaining === 0 ? '今天到期' : `${remaining} 天后到期`;
    const timingClass = remaining < 0 ? 'danger' : remaining === 0 ? 'warn' : 'neutral';
    if (task.kind === 'material') {
      const doc = task.doc;
      const lines = doc.lines || [];
      const summary = lines.slice(0, 2).map(line => `${line.material_name || '未填物料'}${line.spec ? ' ' + line.spec : ''}`).join('；') + (lines.length > 2 ? ` 等 ${lines.length} 项` : '');
      const status = MATERIAL_STATUS_LABELS[doc.status] || doc.status;
      return `<tr data-doc-row="${esc(doc.id)}"><td><span class="badge ${timingClass} number">${esc(task.due)} · ${timing}</span></td><td class="reminder-site-cell"><button type="button" class="record-name" data-action="open-rule-doc" data-doc="${esc(doc.id)}">${esc(doc.number || '未填写申领单号')}</button><span class="record-code">${esc(summary || '—')}</span></td><td class="project-cell">${esc(projectName(doc.project_id) || '未关联项目')}</td><td><span class="reminder-type">物料领取</span> <span class="badge neutral">规则</span></td><td class="reminder-basis-cell"><span class="reminder-basis">${esc(task.ruleBasis)}；${esc(status)}</span></td><td><span class="badge pending">${esc(status)}</span></td><td class="reminder-actions"><button type="button" class="icon-button" data-action="open-rule-doc" data-doc="${esc(doc.id)}" aria-label="打开申领单">${icon('chevron')}</button></td></tr>`;
    }
    const site = task.site, node = task.node, item = task.item;
    const source = task.fromRule ? '规则' : task.ruleIds.length ? '节点+规则' : '节点';
    let basis = reminderDueBasis(site, node, item, task.computed);
    if (task.fromRule) basis = `${task.ruleBasis}；${STATUSES[item.status] || '待核对'}`;
    else if (task.mergedDue && task.mergedDue < task.nodeDue) basis = `规则更早：${task.ruleNames.join('、')}；原节点依据：${basis}`;
    else if (task.ruleIds.length) basis = `${basis}；关联规则：${task.ruleNames.join('、')}`;
    const status = STATUSES[item.status] || '待核对';
    return `<tr data-site-row="${esc(site.id)}" data-node-row="${esc(node.id)}"><td><span class="badge ${timingClass} number">${esc(task.due)} · ${timing}</span></td><td class="reminder-site-cell"><button type="button" class="record-name" data-action="open-site" data-site="${esc(site.id)}" title="${esc(site.name)}">${esc(site.name)}</button><span class="record-code" title="${esc(site.code||'无来源编码')}">${esc(site.code||'无来源编码')}</span></td><td class="project-cell" title="${esc(projectName(site.project_id))}">${esc(projectName(site.project_id))}</td><td><span class="reminder-type">${esc(node.label)}</span> <span class="badge neutral">${source}</span></td><td class="reminder-basis-cell"><span class="reminder-basis">${esc(basis)}</span></td><td><span class="badge ${item.status==='unknown'?'unknown':'pending'}">${status}</span></td><td class="reminder-actions">${task.ignored ? `<button type="button" class="text-button" data-action="restore-reminder" data-site="${esc(site.id)}" data-node="${esc(node.id)}">恢复</button>` : `<button type="button" class="text-button" data-action="ignore-reminder" data-site="${esc(site.id)}" data-node="${esc(node.id)}">忽略</button>`}<button type="button" class="icon-button" data-action="open-site" data-site="${esc(site.id)}" data-focus-node="${esc(node.id)}" aria-label="编辑${esc(site.name)}的${esc(node.label)}">${icon('chevron')}</button></td></tr>`;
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
'''
s=s[:start]+new_rule+s[end:]

start=s.index("  function renderReminders() {")
end=s.index("  const DASH_STORE = 'telecom.dashboard.v1'")
new_render=r'''  function renderReminders() {
    const scopeSites=filteredBase();
    const allTasks=reminderTaskRows(scopeSites,false);
    const ignoredTasks=reminderTaskRows(scopeSites,true);
    if(state.materialDocs===null&&!state.materialDocsLoading)void loadReminderMaterials();
    if(state.reminderRules===null&&!state.reminderRulesLoading)void loadReminderRuleList();
    const countMode = mode => mode === 'ignored' ? ignoredTasks.length : allTasks.filter(task => reminderTaskMatchesDue(task.due, mode)).length;
    const summary=`<div class="reminder-summary"><span><strong>${countMode('overdue')}</strong>项已逾期</span><span><strong class="sub-count">${countMode('today')}</strong>项今日到期</span><span><strong class="sub-count">${countMode('soon')}</strong>项未来 7 天到期</span><button type="button" class="text-button reminder-ignored-count" data-action="due-filter-ignored"><strong class="sub-count">${countMode('ignored')}</strong>项已忽略</button><span class="muted">统计基准 ${esc(today())} · 节点截止 + 提醒规则统一去重</span></div>`;
    const filter=`<select id="due-filter" class="field-select" aria-label="提醒日期范围">${[['overdue','已逾期'],['today','今日到期'],['soon','未来 7 天'],['all','全部有截止日期'],['ignored','已忽略']].map(([k,v])=>`<option value="${k}" ${state.due===k?'selected':''}>${v}</option>`).join('')}</select>${projectControl()}${searchControl()}`;
    const dueTasks=state.due==='ignored'?ignoredTasks:allTasks.filter(task => reminderTaskMatchesDue(task.due, state.due));
    const categories=[{id:'all',label:'全部',count:dueTasks.length}];
    const seen=new Set();
    for(const task of dueTasks){const id=reminderTaskCategory(task);if(seen.has(id))continue;seen.add(id);categories.push({id,label:reminderTaskCategoryLabel(task),count:dueTasks.filter(item=>reminderTaskCategory(item)===id).length});}
    const selectedCategory=categories.some(category=>category.id===state.dueCategory)?state.dueCategory:'all';
    state.dueCategory=selectedCategory;
    const items=selectedCategory==='all'?dueTasks:dueTasks.filter(task=>reminderTaskCategory(task)===selectedCategory);
    const categoryBar=`<div class="reminder-categories" role="group" aria-label="待办分类"><span class="reminder-categories-label">待办分类</span>${categories.map(category=>`<button type="button" class="reminder-category ${category.id===selectedCategory?'is-active':''}" data-action="reminder-category" data-category="${esc(category.id)}" aria-pressed="${category.id===selectedCategory}"><span>${esc(category.label)}</span><strong>${formatNumber(category.count)}</strong></button>`).join('')}</div>`;
    const table=items.length?`<div class="table-wrap"><table class="ledger-table reminder-table"><thead><tr><th>截止日期</th><th>事项</th><th>项目 / 对象</th><th>类型 / 环节</th><th>逾期依据</th><th>当前状态</th><th aria-label="操作"></th></tr></thead><tbody>${items.map(reminderTaskRow).join('')}</tbody></table></div>`:empty(state.due==='ignored'?'没有已忽略的提醒':'当前范围没有到期事项',state.due==='ignored'?'在待办列表中点击“忽略”即可移到这里。':'节点截止日期和提醒规则都没有产生当前范围内的待办。');
    return pageHeader('04','到期提醒','节点截止日期与提醒规则合并为一张待办清单；同一站点同一节点只保留更早的截止日期。',newSiteButton())+summary+
      `<section class="panel"><div class="panel-titlebar"><div class="panel-heading"><h3>待办提醒</h3>${countLabel(items.length)}</div><span class="panel-subtitle">节点截止日期与提醒规则统一去重；物料领取按申领单显示</span></div><div class="toolbar">${filter}</div>${categoryBar}${table}<div class="panel-footer"><span>同一站点同一目标节点取节点日期与规则日期中更早者</span><span>日期依据本地服务 ${esc(today())}</span></div></section>`+ruleRemindersHTML(scopeSites,allTasks);
  }
'''
s=s[:start]+new_render+s[end:]

p.write_text(s,encoding="utf-8")
print("patched", len(new_rule), len(new_render))
