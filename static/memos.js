(function () {
  'use strict';

  const $ = (selector, scope = document) => scope.querySelector(selector);
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
  const attr = (value) => esc(value).replace(/\n/g, ' ');
  const STATUS = {
    pending: { label: '待跟进', tone: 'warn' },
    done: { label: '已办', tone: 'done' },
    archived: { label: '已归档', tone: 'neutral' },
  };

  let cfg = null;
  let root = null;
  let searchTimer = 0;
  let loadSeq = 0;

  const state = {
    loaded: false,
    loading: false,
    error: '',
    memos: [],
    status: 'pending',
    q: '',
    trash: false,
    editing: null,
    isNew: false,
    saving: false,
    saveError: '',
    dirty: false,
    historyOpen: false,
  };

  function init(options) {
    cfg = options || {};
  }

  function pageHTML() {
    return '<div id="memo-root" class="memo-root"><div class="memo-loading">正在读取备忘…</div></div>';
  }

  function mountPage() {
    root = $('#memo-root');
    if (!root) return;
    if (!root.dataset.bound) {
      root.dataset.bound = '1';
      root.addEventListener('click', onClick);
      root.addEventListener('input', onInput);
      root.addEventListener('change', onChange);
      root.addEventListener('paste', onPaste);
    }
    if (!state.loaded && !state.loading) {
      void loadList();
    } else {
      render();
    }
  }

  function toast(message, isError = false) {
    if (typeof cfg.toast === 'function') cfg.toast(message, isError);
  }

  async function api(path, options = {}) {
    return cfg.api(path, options);
  }

  async function loadList() {
    const seq = ++loadSeq;
    state.loading = true;
    state.error = '';
    render();
    const params = new URLSearchParams({ status: state.status, q: state.q, trash: state.trash ? '1' : '0' });
    try {
      const data = await api('/api/memos?' + params.toString());
      if (seq !== loadSeq) return;
      state.memos = data.memos || [];
      state.loaded = true;
    } catch (error) {
      if (seq !== loadSeq) return;
      state.error = error.message || '读取备忘失败';
    } finally {
      if (seq === loadSeq) {
        state.loading = false;
        render();
      }
    }
  }

  function today() {
    return typeof cfg.today === 'function' ? cfg.today() : new Date().toISOString().slice(0, 10);
  }

  function projects() {
    return typeof cfg.projects === 'function' ? cfg.projects() || [] : [];
  }

  function sites() {
    return typeof cfg.sites === 'function' ? cfg.sites() || [] : [];
  }

  function projectName(id) {
    return (projects().find((item) => item.id === id) || {}).name || '';
  }

  function projectCode(id) {
    return (projects().find((item) => item.id === id) || {}).code || '';
  }

  function siteById(id) {
    return sites().find((item) => item.id === id) || null;
  }

  function statusMeta(status) {
    return STATUS[status] || STATUS.pending;
  }

  function reviewInfo(memo) {
    if (!memo.review_date) return null;
    const diff = Math.round(
      (Date.parse(memo.review_date + 'T00:00:00') - Date.parse(today() + 'T00:00:00')) / 86400000,
    );
    if (diff < 0) return { label: `回顾逾期 ${-diff} 天`, tone: 'danger' };
    if (diff === 0) return { label: '今天回顾', tone: 'danger' };
    if (diff <= 3) return { label: `${diff} 天后回顾`, tone: 'warn' };
    return { label: `${memo.review_date} 回顾`, tone: '' };
  }

  function fmtTime(value) {
    return String(value || '').replace('T', ' ').slice(0, 16);
  }

  function tagsOf(memo) {
    return String(memo.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean);
  }

  function linkedLabel(memo) {
    if (memo.site_id) {
      const site = siteById(memo.site_id);
      return `站点：${site ? site.name : memo.site_name || '已关联站点'}`;
    }
    if (memo.project_id) return `项目：${memo.project_name || projectName(memo.project_id) || '已关联项目'}`;
    return '未关联项目或站点';
  }

  function listHTML() {
    const chips = [
      { id: 'pending', label: '待跟进' },
      { id: 'done', label: '已办' },
      { id: 'archived', label: '已归档' },
      { id: 'all', label: '全部' },
    ].map((item) => `<button type="button" class="memo-chip ${state.status === item.id && !state.trash ? 'is-active' : ''}" data-memo-action="status" data-value="${item.id}">${item.label}</button>`).join('');
    const rows = state.memos.map(memoRowHTML).join('');
    return `
      <div class="page-head"><div class="page-title-group"><span class="page-index">06</span><div><h1>备忘记录</h1><p>重要事项、现场照片和表格记录；独立于工程节点统计与提醒口径。</p></div></div><div class="head-actions"><button type="button" class="button primary" data-memo-action="new">＋ 新建备忘</button></div></div>
      <section class="panel memo-panel">
        <div class="memo-toolbar">
          <label class="memo-search" for="memo-search">🔎<input id="memo-search" type="search" value="${attr(state.q)}" placeholder="搜索标题、正文、表格、图片说明或标签…" autocomplete="off"></label>
          <div class="memo-filter-chips">${chips}</div>
          <button type="button" class="memo-trash-button ${state.trash ? 'is-active' : ''}" data-memo-action="trash">${state.trash ? '退出回收站' : '回收站'}</button>
        </div>
        ${state.error ? `<div class="inline-error" role="alert">${esc(state.error)}</div>` : ''}
        ${state.loading && !state.memos.length ? '<div class="memo-loading">正在读取备忘…</div>' : ''}
        ${!state.loading && !state.memos.length ? `<div class="memo-empty"><strong title="${state.trash ? '删除的备忘会先进入这里。' : '记下需要以后翻阅的事项、照片或表格。'}">${state.trash ? '回收站是空的' : '还没有备忘'}</strong>${state.trash ? '' : '<button type="button" class="button secondary" data-memo-action="new">新建第一条备忘</button>'}</div>` : ''}
        <div class="memo-list"><div class="memo-list-head"><span>备忘内容</span><span>时间</span><span>状态</span></div>${rows}</div>
      </section>`;
  }

  function memoRowHTML(memo) {
    const status = statusMeta(memo.status);
    const review = reviewInfo(memo);
    const tags = tagsOf(memo).map((tag) => `<span class="memo-tag">${esc(tag)}</span>`).join('');
    return `
      <article class="memo-row ${memo.status === 'archived' ? 'is-archived' : ''}">
        <button type="button" class="memo-row-main" title="${attr([memo.preview,linkedLabel(memo)].filter(Boolean).join(' · '))}" data-memo-action="open" data-id="${attr(memo.id)}">
          <span class="memo-row-title">${esc(memo.title || '未命名备忘')}</span>
          ${memo.site_id||memo.project_id||tags?`<span class="memo-row-meta">${memo.site_id||memo.project_id?`<span>${esc(linkedLabel(memo))}</span>`:''}${tags}</span>`:''}
        </button>
        <time class="memo-row-date number" datetime="${attr(memo.memo_date || '')}" title="备忘日期 ${attr(memo.memo_date||'')}">${esc(memo.memo_date||'')}</time>
        <div class="memo-row-side">
          <span class="memo-status ${status.tone}">${status.label}</span>
          ${review ? `<span class="memo-review ${review.tone}">${esc(review.label)}</span>` : ''}
          ${state.trash ? `<span class="memo-trash-actions"><button type="button" class="text-button" data-memo-action="restore" data-id="${attr(memo.id)}">恢复</button><button type="button" class="text-button danger" data-memo-action="purge" data-id="${attr(memo.id)}">彻底删除</button></span>` : ''}
        </div>
      </article>`;
  }

  function projectOptions(selected) {
    return '<option value="">不关联项目</option>' + projects()
      .slice()
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'))
      .map((project) => `<option value="${attr(project.id)}" ${selected === project.id ? 'selected' : ''}>${esc(project.name)}${project.code ? ' · ' + esc(project.code) : ''}</option>`)
      .join('');
  }

  function siteOptions(selected) {
    const project = state.editing && state.editing.project_id;
    const list = sites().filter((site) => !project || site.project_id === project);
    return '<option value="">不关联站点</option>' + list
      .slice()
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'))
      .map((site) => `<option value="${attr(site.id)}" ${selected === site.id ? 'selected' : ''}>${esc(site.name)}${site.code ? ' · ' + esc(site.code) : ''}</option>`)
      .join('');
  }

  function editorHTML() {
    const memo = state.editing;
    const isNew = state.isNew || !memo.id;
    const status = statusMeta(memo.status);
    const versions = memo.versions || [];
    return `
      <div class="page-head memo-editor-head"><div class="page-title-group"><span class="page-index">${isNew ? '＋' : '✎'}</span><div><h1>${isNew ? '新建备忘' : esc(memo.title || '备忘详情')}</h1><p>${isNew ? '保存后可插入本地图片；正文独立于工程节点统计。' : `最近保存 ${esc(fmtTime(memo.updated_at))} · 第 ${esc(memo.version || 1)} 版`}</p></div></div><div class="head-actions"><button type="button" class="text-button" data-memo-action="back">← 返回列表</button><button type="button" class="button secondary" data-memo-action="save" ${state.saving ? 'disabled' : ''}>${state.saving ? '保存中…' : '保存'}</button><button type="button" class="text-button" data-memo-action="history">历史版本${versions.length ? ` ${versions.length}` : ''}</button><button type="button" class="text-button danger" data-memo-action="delete">${isNew ? '放弃' : '删除'}</button></div></div>
      ${state.saveError ? `<div class="inline-error" role="alert">${esc(state.saveError)}</div>` : ''}
      <div class="memo-editor-grid">
        <section class="panel memo-form">
          <div class="memo-form-grid">
            <label class="form-field memo-title-field"><span>标题</span><input id="memo-title" data-memo-field="title" value="${attr(memo.title || '')}" maxlength="120" placeholder="需要以后翻阅的事情…"></label>
            <label class="form-field"><span>状态</span><select id="memo-status" data-memo-field="status">${Object.entries(STATUS).map(([key, value]) => `<option value="${key}" ${(memo.status || 'pending') === key ? 'selected' : ''}>${value.label}</option>`).join('')}</select></label>
            <label class="form-field"><span>备忘日期</span><input id="memo-date" type="date" data-memo-field="memo_date" value="${attr(memo.memo_date || today())}"></label>
            <label class="form-field"><span>回顾日期（选填）</span><input id="memo-review" type="date" data-memo-field="review_date" value="${attr(memo.review_date || '')}"></label>
            <label class="form-field"><span>关联项目（选填）</span><select id="memo-project" data-memo-field="project_id">${projectOptions(memo.project_id || '')}</select></label>
            <label class="form-field"><span>关联站点（选填）</span><select id="memo-site" data-memo-field="site_id">${siteOptions(memo.site_id || '')}</select><small class="input-help">选择站点后自动带出所属项目。</small></label>
            <label class="form-field memo-tags-field"><span>标签</span><input id="memo-tags" data-memo-field="tags" value="${attr(tagsOf(memo).join('，'))}" placeholder="多个标签用逗号分隔，例如：现场，需复核"></label>
          </div>
          ${isNew ? '<p class="memo-hint">提示：先保存一次，才能插入本地图片。</p>' : ''}
          <div class="memo-block-toolbar"><span>正文</span><button type="button" class="text-button" data-memo-action="add-block" data-kind="text">＋ 文字</button><button type="button" class="text-button" data-memo-action="add-block" data-kind="table">＋ 表格</button><button type="button" class="text-button" data-memo-action="add-block" data-kind="image">＋ 图片</button><input id="memo-image-file" type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden multiple></div>
          <div id="memo-blocks" class="memo-blocks">${(memo.blocks || []).map((block, index) => memoBlockHTML(block, index)).join('') || '<div class="memo-blocks-empty">还没有内容，从上方添加文字、表格或图片。</div>'}</div>
          <div class="memo-savebar"><span>${isNew ? '尚未保存' : state.dirty ? '有未保存修改' : '所有修改已保存'}</span><button type="button" class="button primary" data-memo-action="save" ${state.saving ? 'disabled' : ''}>${state.saving ? '保存中…' : '保存备忘'}</button></div>
        </section>
        <aside class="memo-side">
          <section class="panel memo-summary-card">
            <h3>记录概览</h3>
            <dl><dt>状态</dt><dd><span class="memo-status ${status.tone}">${status.label}</span></dd><dt>关联</dt><dd>${esc(linkedLabel(memo))}</dd><dt>回顾</dt><dd>${memo.review_date ? esc((reviewInfo(memo) || {}).label || memo.review_date) : '未设置'}</dd><dt>版本</dt><dd>${isNew ? '—' : `${esc(memo.version || 1)} 个已保存版本`}</dd></dl>
            <p class="input-help">备忘只保存在本机；图片位于本地文件目录，并随备份一起打包。</p>
          </section>
          ${state.historyOpen ? historyHTML(versions) : ''}
        </aside>
      </div>`;
  }

  function memoBlockHTML(block, index) {
    const type = block.type;
    const label = type === 'text' ? '文字' : type === 'table' ? '表格' : '图片';
    return `<section class="memo-block" data-block-index="${index}">
      <div class="memo-block-head"><span class="memo-block-type">${label}</span><span class="memo-block-tools"><button type="button" class="icon-button" title="上移" data-memo-action="move-block" data-index="${index}" data-dir="-1">↑</button><button type="button" class="icon-button" title="下移" data-memo-action="move-block" data-index="${index}" data-dir="1">↓</button><button type="button" class="icon-button" title="删除内容块" data-memo-action="remove-block" data-index="${index}">×</button></span></div>
      <div class="memo-block-body">${type === 'text' ? textBlockHTML(block, index) : type === 'table' ? tableBlockHTML(block, index) : imageBlockHTML(block, index)}</div>
    </section>`;
  }

  function textBlockHTML(block, index) {
    return `<textarea class="memo-text" rows="4" data-memo-block-text data-index="${index}" placeholder="记录文字内容…">${esc(block.text || '')}</textarea>`;
  }

  function tableBlockHTML(block, index) {
    const columns = block.columns || ['列 1', '列 2'];
    const rows = block.rows || [];
    const head = columns.map((column, ci) => `<th><input class="memo-col-name" value="${attr(column)}" data-memo-col="${index}:${ci}" aria-label="列名"><button type="button" class="memo-mini-button" data-memo-action="remove-col" data-index="${index}" data-col="${ci}" ${columns.length <= 1 ? 'disabled' : ''} title="删除列">×</button></th>`).join('') + '<th class="memo-table-actions"></th>';
    const body = rows.map((row, ri) => `<tr>${columns.map((_, ci) => `<td><input class="memo-cell" value="${attr(row[ci] || '')}" data-memo-cell="${index}:${ri}:${ci}" aria-label="单元格"></td>`).join('')}<td class="memo-table-actions"><button type="button" class="memo-mini-button" data-memo-action="remove-row" data-index="${index}" data-row="${ri}" title="删除行">×</button></td></tr>`).join('');
    return `<div class="memo-table-wrap"><table class="memo-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div><div class="memo-table-tools"><button type="button" class="text-button" data-memo-action="add-row" data-index="${index}">＋ 行</button><button type="button" class="text-button" data-memo-action="add-col" data-index="${index}">＋ 列</button><span>支持从 Excel 直接粘贴；只保存值，不支持公式。</span></div>`;
  }

  function imageBlockHTML(block, index) {
    const asset = (state.editing.assets || []).find((item) => item.id === block.asset_id);
    if (!asset) return '<div class="memo-image-missing">图片不可用，可能已被删除。</div>';
    return `<figure class="memo-image"><img src="/api/memo-assets/${encodeURIComponent(asset.id)}" alt="${attr(block.caption || asset.filename || '备忘图片')}" loading="lazy"><figcaption><input value="${attr(block.caption || '')}" data-memo-caption data-index="${index}" placeholder="图片说明（可搜索）"></figcaption></figure>`;
  }

  function historyHTML(versions) {
    const rows = versions.length ? versions.map((version) => `<li><div><strong>第 ${version.version_no} 版</strong><span>${esc(fmtTime(version.created_at))}</span></div><div><button type="button" class="text-button" data-memo-action="view-version" data-version="${attr(version.id)}">查看</button><button type="button" class="text-button" data-memo-action="restore-version" data-version="${attr(version.id)}">恢复</button></div></li>`).join('') : '<li class="memo-history-empty">还没有历史版本；保存修改后会保留旧版。</li>';
    return `<section class="panel memo-history"><div class="panel-titlebar"><h3>历史版本</h3><button type="button" class="text-button" data-memo-action="history">收起</button></div><p class="input-help">每次保存保留一个旧版本，最多保留最近 30 个。</p><ol>${rows}</ol></section>`;
  }

  function render() {
    if (!root) return;
    root.innerHTML = state.editing ? editorHTML() : listHTML();
  }

  async function openMemo(id) {
    state.saveError = '';
    state.historyOpen = false;
    state.editing = null;
    root.innerHTML = '<div class="memo-loading">正在读取备忘…</div>';
    try {
      const data = await api('/api/memos/' + encodeURIComponent(id));
      state.editing = data.memo;
      state.isNew = false;
      state.dirty = false;
      render();
    } catch (error) {
      state.error = error.message;
      render();
    }
  }

  function newMemo() {
    state.editing = {
      id: '', title: '', status: 'pending', memo_date: today(), review_date: '',
      project_id: '', site_id: '', tags: '', blocks: [], assets: [], versions: [], version: 0,
      created_at: '', updated_at: '',
    };
    state.isNew = true;
    state.dirty = false;
    state.saveError = '';
    state.historyOpen = false;
    render();
    setTimeout(() => $('#memo-title')?.focus(), 0);
  }

  function backToList() {
    if (state.dirty && !window.confirm('有未保存的修改，返回列表会丢失，继续？')) return;
    state.editing = null;
    state.isNew = false;
    state.dirty = false;
    state.historyOpen = false;
    state.loaded = false;
    void loadList();
  }

  function markDirty() {
    state.dirty = true;
    const marker = root.querySelector('.memo-savebar span');
    if (marker) marker.textContent = '有未保存修改';
  }

  function currentBlock(index) {
    return state.editing && (state.editing.blocks || [])[index];
  }

  function addBlock(kind) {
    if (!state.editing) return;
    if (kind === 'image') {
      if (!state.editing.id) {
        toast('先保存这条备忘，再插入图片', true);
        return;
      }
      const input = $('#memo-image-file');
      if (input) input.click();
      return;
    }
    if (kind === 'table') {
      state.editing.blocks.push({ type: 'table', columns: ['列 1', '列 2'], rows: [['', '']] });
    } else {
      state.editing.blocks.push({ type: 'text', text: '' });
    }
    markDirty();
    render();
    const blocks = root.querySelectorAll('.memo-block');
    blocks[blocks.length - 1]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function removeBlock(index) {
    state.editing.blocks.splice(index, 1);
    markDirty();
    render();
  }

  function moveBlock(index, dir) {
    const target = index + dir;
    const blocks = state.editing.blocks;
    if (target < 0 || target >= blocks.length) return;
    [blocks[index], blocks[target]] = [blocks[target], blocks[index]];
    markDirty();
    render();
  }

  function addRow(index) {
    const block = currentBlock(index);
    if (!block || block.type !== 'table') return;
    block.rows.push(block.columns.map(() => ''));
    markDirty();
    render();
  }

  function addCol(index) {
    const block = currentBlock(index);
    if (!block || block.type !== 'table') return;
    if (block.columns.length >= 30) { toast('表格最多 30 列', true); return; }
    block.columns.push(`列 ${block.columns.length + 1}`);
    block.rows.forEach((row) => row.push(''));
    markDirty();
    render();
  }

  function removeRow(index, rowIndex) {
    const block = currentBlock(index);
    if (!block || block.type !== 'table') return;
    block.rows.splice(rowIndex, 1);
    markDirty();
    render();
  }

  function removeCol(index, colIndex) {
    const block = currentBlock(index);
    if (!block || block.type !== 'table' || block.columns.length <= 1) return;
    block.columns.splice(colIndex, 1);
    block.rows.forEach((row) => row.splice(colIndex, 1));
    markDirty();
    render();
  }

  function onPaste(event) {
    const input = event.target.closest('[data-memo-cell]');
    if (!input) return;
    const text = (event.clipboardData && event.clipboardData.getData('text/plain')) || '';
    if (!text.includes('\t') && !text.includes('\n')) return;
    const parts = text.replace(/\r/g, '').split('\n');
    while (parts.length && parts[parts.length - 1] === '') parts.pop();
    if (!parts.length) return;
    event.preventDefault();
    const [blockIndex, rowIndex, colIndex] = input.dataset.memoCell.split(':').map(Number);
    const block = currentBlock(blockIndex);
    if (!block || block.type !== 'table') return;
    const matrix = parts.map((line) => line.split('\t'));
    const neededCols = Math.max(...matrix.map((row) => row.length)) + colIndex;
    while (block.columns.length < Math.min(30, neededCols)) {
      block.columns.push(`列 ${block.columns.length + 1}`);
      block.rows.forEach((row) => row.push(''));
    }
    while (block.rows.length < rowIndex + matrix.length) {
      block.rows.push(block.columns.map(() => ''));
    }
    matrix.forEach((row, ri) => {
      row.forEach((value, ci) => {
        const targetRow = rowIndex + ri;
        const targetCol = colIndex + ci;
        if (block.rows[targetRow] && targetCol < block.columns.length) {
          block.rows[targetRow][targetCol] = value;
        }
      });
    });
    markDirty();
    render();
    setTimeout(() => root.querySelector(`[data-memo-cell="${blockIndex}:${rowIndex}:${colIndex}"]`)?.focus(), 0);
  }

  function onInput(event) {
    const target = event.target;
    if (target.id === 'memo-search') {
      state.q = target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { state.loaded = false; void loadList(); }, 220);
      return;
    }
    if (!state.editing) return;
    if (target.dataset.memoField) {
      state.editing[target.dataset.memoField] = target.value;
      markDirty();
      return;
    }
    if (target.matches('[data-memo-block-text]')) {
      const block = currentBlock(Number(target.dataset.index));
      if (block) { block.text = target.value; markDirty(); }
      return;
    }
    if (target.matches('[data-memo-cell]')) {
      const [bi, ri, ci] = target.dataset.memoCell.split(':').map(Number);
      const block = currentBlock(bi);
      if (block && block.rows[ri]) { block.rows[ri][ci] = target.value; markDirty(); }
      return;
    }
    if (target.matches('[data-memo-col]')) {
      const [bi, ci] = target.dataset.memoCol.split(':').map(Number);
      const block = currentBlock(bi);
      if (block) { block.columns[ci] = target.value; markDirty(); }
      return;
    }
    if (target.matches('[data-memo-caption]')) {
      const block = currentBlock(Number(target.dataset.index));
      if (block) { block.caption = target.value; markDirty(); }
    }
  }

  function onChange(event) {
    const target = event.target;
    if (!state.editing) return;
    if (target.id === 'memo-project') {
      state.editing.project_id = target.value;
      const site = siteById(state.editing.site_id);
      if (site && site.project_id !== target.value) state.editing.site_id = '';
      markDirty();
      render();
      return;
    }
    if (target.id === 'memo-site') {
      state.editing.site_id = target.value;
      if (target.value) {
        const site = siteById(target.value);
        if (site) state.editing.project_id = site.project_id || '';
      }
      markDirty();
      render();
      return;
    }
    if (target.id === 'memo-image-file') {
      void uploadImages([...target.files || []]);
      target.value = '';
    }
  }

  async function uploadImages(files) {
    if (!files.length || !state.editing) return;
    if (!state.editing.id) {
      const saved = await saveMemo(true);
      if (!saved) return;
    }
    for (const file of files) {
      if (file.size > 10 * 1024 * 1024) { toast(`${file.name} 超过 10MB`, true); continue; }
      const content = await readBase64(file);
      try {
        const data = await api(`/api/memos/${encodeURIComponent(state.editing.id)}/assets`, {
          method: 'POST', body: JSON.stringify({ filename: file.name, content_base64: content }),
        });
        state.editing.assets = [...(state.editing.assets || []), data.asset];
        state.editing.blocks.push({ type: 'image', asset_id: data.asset.id, caption: '' });
        markDirty();
      } catch (error) {
        toast(`${file.name} 上传失败：${error.message}`, true);
      }
    }
    render();
  }

  function readBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(new Error('无法读取图片'));
      reader.readAsDataURL(file);
    });
  }

  async function saveMemo(silent = false) {
    if (!state.editing || state.saving) return false;
    state.saving = true;
    state.saveError = '';
    render();
    try {
      const memo = state.editing;
      const body = {
        title: memo.title || '', status: memo.status || 'pending', memo_date: memo.memo_date || today(),
        review_date: memo.review_date || '', project_id: memo.project_id || '', site_id: memo.site_id || '',
        tags: memo.tags || '', blocks: memo.blocks || [],
      };
      const data = memo.id
        ? await api('/api/memos/' + encodeURIComponent(memo.id), { method: 'PATCH', body: JSON.stringify(body) })
        : await api('/api/memos', { method: 'POST', body: JSON.stringify(body) });
      state.editing = data.memo;
      state.isNew = false;
      state.dirty = false;
      state.loaded = false;
      if (!silent) toast('备忘已保存');
      state.saving = false;
      render();
      return true;
    } catch (error) {
      state.saving = false;
      state.saveError = error.message;
      render();
      return false;
    }
  }

  async function deleteMemo() {
    if (!state.editing) return;
    if (!state.editing.id) { backToList(); return; }
    if (!window.confirm('把这条备忘放入回收站？可在回收站恢复。')) return;
    try {
      await api('/api/memos/' + encodeURIComponent(state.editing.id), { method: 'DELETE' });
      state.editing = null;
      state.loaded = false;
      toast('已放入回收站');
      void loadList();
    } catch (error) { toast(error.message, true); }
  }

  async function restoreMemo(id) {
    try {
      await api(`/api/memos/${encodeURIComponent(id)}/restore`, { method: 'POST', body: '{}' });
      state.loaded = false; toast('备忘已恢复'); void loadList();
    } catch (error) { toast(error.message, true); }
  }

  async function purgeMemo(id) {
    if (!window.confirm('彻底删除后无法恢复，确定删除？')) return;
    try {
      await api(`/api/memos/${encodeURIComponent(id)}?permanent=1`, { method: 'DELETE' });
      state.loaded = false; toast('备忘已彻底删除'); void loadList();
    } catch (error) { toast(error.message, true); }
  }

  async function viewVersion(versionId) {
    if (!state.editing || !state.editing.id) return;
    try {
      const data = await api(`/api/memos/${encodeURIComponent(state.editing.id)}/versions/${encodeURIComponent(versionId)}`);
      showVersionDialog(data.version);
    } catch (error) { toast(error.message, true); }
  }

  function readonlyBlockHTML(block) {
    if (block.type === 'text') return `<p class="memo-readonly-text">${esc(block.text || '').replace(/\n/g, '<br>')}</p>`;
    if (block.type === 'table') return `<div class="memo-table-wrap"><table class="memo-table memo-readonly-table"><thead><tr>${(block.columns || []).map((col) => `<th>${esc(col)}</th>`).join('')}</tr></thead><tbody>${(block.rows || []).map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    if (block.type === 'image') return `<figure class="memo-image"><img src="/api/memo-assets/${encodeURIComponent(block.asset_id)}" alt="${attr(block.caption || '备忘图片')}" loading="lazy"><figcaption>${esc(block.caption || '')}</figcaption></figure>`;
    return '';
  }

  function showVersionDialog(version) {
    let dialog = document.getElementById('memo-version-dialog');
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.id = 'memo-version-dialog';
      dialog.className = 'memo-version-dialog side-dialog';
      document.body.append(dialog);
    }
    const snapshot = version.snapshot || {};
    dialog.innerHTML = `<div class="dialog-head"><div><span class="eyebrow">MEMO VERSION</span><h2>第 ${esc(version.version_no)} 版 · ${esc(fmtTime(version.created_at))}</h2></div><button type="button" class="icon-button" data-memo-version="close" aria-label="关闭">×</button></div><div class="memo-version-body"><p class="memo-version-title">${esc(snapshot.title || '未命名备忘')}</p>${(snapshot.blocks || []).map(readonlyBlockHTML).join('') || '<p class="input-help">该版本没有正文。</p>'}</div><div class="dialog-actions"><button type="button" class="button secondary" data-memo-version="close">关闭</button><button type="button" class="button primary" data-memo-version="restore">恢复此版本</button></div>`;
    dialog.onclick = async (event) => {
      const button = event.target.closest('[data-memo-version]');
      if (!button) return;
      if (button.dataset.memoVersion === 'close') { dialog.close(); return; }
      if (button.dataset.memoVersion === 'restore') {
        if (!window.confirm('恢复这个历史版本？当前内容会先保存为一个新版本。')) return;
        try {
          const data = await api(`/api/memos/${encodeURIComponent(state.editing.id)}/versions/${encodeURIComponent(version.id)}/restore`, { method: 'POST', body: '{}' });
          state.editing = data.memo;
          state.dirty = false;
          dialog.close();
          toast('已恢复历史版本');
          render();
        } catch (error) { toast(error.message, true); }
      }
    };
    dialog.showModal();
  }

  function onClick(event) {
    const button = event.target.closest('[data-memo-action]');
    if (!button) return;
    const action = button.dataset.memoAction;
    if (action === 'new') { newMemo(); return; }
    if (action === 'open') { void openMemo(button.dataset.id); return; }
    if (action === 'status') {
      state.status = button.dataset.value || 'pending';
      state.trash = false;
      state.loaded = false;
      void loadList();
      return;
    }
    if (action === 'trash') {
      state.trash = !state.trash;
      if (state.trash) state.status = 'all';
      state.loaded = false;
      void loadList();
      return;
    }
    if (action === 'back') { backToList(); return; }
    if (action === 'save') { void saveMemo(); return; }
    if (action === 'delete') { void deleteMemo(); return; }
    if (action === 'history') {
      state.historyOpen = !state.historyOpen;
      if (state.historyOpen && state.editing.id) {
        void api('/api/memos/' + encodeURIComponent(state.editing.id)).then((data) => {
          state.editing = data.memo;
          render();
        }).catch((error) => toast(error.message, true));
      } else {
        render();
      }
      return;
    }
    if (action === 'add-block') { addBlock(button.dataset.kind); return; }
    if (action === 'remove-block') { removeBlock(Number(button.dataset.index)); return; }
    if (action === 'move-block') { moveBlock(Number(button.dataset.index), Number(button.dataset.dir)); return; }
    if (action === 'add-row') { addRow(Number(button.dataset.index)); return; }
    if (action === 'add-col') { addCol(Number(button.dataset.index)); return; }
    if (action === 'remove-row') { removeRow(Number(button.dataset.index), Number(button.dataset.row)); return; }
    if (action === 'remove-col') { removeCol(Number(button.dataset.index), Number(button.dataset.col)); return; }
    if (action === 'restore') { void restoreMemo(button.dataset.id); return; }
    if (action === 'purge') { void purgeMemo(button.dataset.id); return; }
    if (action === 'view-version') { void viewVersion(button.dataset.version); return; }
    if (action === 'restore-version') {
      if (!window.confirm('恢复这个历史版本？当前内容会先保存为一个新版本。')) return;
      void api(`/api/memos/${encodeURIComponent(state.editing.id)}/versions/${encodeURIComponent(button.dataset.version)}/restore`, { method: 'POST', body: '{}' })
        .then((data) => { state.editing = data.memo; state.dirty = false; render(); toast('已恢复历史版本'); })
        .catch((error) => toast(error.message, true));
    }
  }

  window.MemoManager = { init, pageHTML, mountPage };
})();
