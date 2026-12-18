from pathlib import Path

root = Path(__file__).resolve().parents[1]
app = root / "static" / "app.js"
s = app.read_text(encoding="utf-8")

old_anchor = "  function ledgerWorkflowCells(site,nodeId) {"
new_func = '''  function ledgerNodeDateControl() {
    const active=nodeDateRangeActive();
    const rangeTitle=active?`节点办理日期：${esc(state.nodeDateFrom||'不限')} 至 ${esc(state.nodeDateTo||'不限')}`:'按流程节点办理日期筛选并查看各节点站点数';
    return `<span class="ledger-node-date-filter"><button type="button" class="text-button ledger-node-date-toggle${active?' is-active':''}" data-action="toggle-node-date" aria-expanded="${state.nodeDateOpen?'true':'false'}" title="${rangeTitle}">节点日期${active?' · 已设':''}</button>${state.nodeDateOpen?ledgerNodeDatePanel():''}</span>`;
  }
'''
if "function ledgerNodeDateControl()" not in s:
    assert old_anchor in s
    s = s.replace(old_anchor, new_func + old_anchor, 1)

old_title = '<span class="ledger-bulk-actions">${siteColumnPicker()}'
new_title = '<span class="ledger-bulk-actions">${ledgerNodeDateControl()}${siteColumnPicker()}'
assert old_title in s
s = s.replace(old_title, new_title, 1)

old_body = '${completionStrip()}${ledgerFilters()}${ledgerNodeDatePanel()}${ledgerNodeSummary()}'
new_body = '${completionStrip()}${ledgerFilters()}${ledgerNodeSummary()}'
assert old_body in s
s = s.replace(old_body, new_body, 1)

old_nav = "actualTo:'',nodeDateFrom:'',nodeDateTo:'',page:1"
new_nav = "actualTo:'',nodeDateFrom:'',nodeDateTo:'',nodeDateOpen:false,page:1"
assert old_nav in s
s = s.replace(old_nav, new_nav, 1)

old_click = "    if(action==='ledger-node-pick'){"
new_click = "    if(action==='toggle-node-date'){state.nodeDateOpen=!state.nodeDateOpen;renderPreserveFilter();return;}\n    if(action==='ledger-node-pick'){"
assert old_click in s
s = s.replace(old_click, new_click, 1)

app.write_text(s, encoding="utf-8")

css = root / "static" / "styles.css"
c = css.read_text(encoding="utf-8")
if "/* node date popover */" not in c:
    c += '''
/* node date popover */
.ledger-node-date-filter{position:relative;display:inline-flex;align-items:center}
.ledger-node-date-toggle{white-space:nowrap}
.ledger-node-date-toggle.is-active{color:#1f4f80;font-weight:700}
#main-content[data-view=ledger] .ledger-node-date-filter .ledger-node-date-panel,
#main-content[data-view=unassigned] .ledger-node-date-filter .ledger-node-date-panel{position:absolute;top:calc(100% + 8px);right:0;width:min(820px,calc(100vw - 300px));margin:0;z-index:40;box-shadow:0 14px 34px rgba(22,45,72,.18);background:#fff}
@media(max-width:900px){#main-content[data-view=ledger] .ledger-node-date-filter .ledger-node-date-panel,#main-content[data-view=unassigned] .ledger-node-date-filter .ledger-node-date-panel{position:fixed;left:12px;right:12px;top:76px;bottom:auto;width:auto;max-height:70vh;overflow:auto;margin:0;z-index:300}}
'''
    css.write_text(c, encoding="utf-8")

test = root / "tests" / "browser_node_date.mjs"
t = test.read_text(encoding="utf-8")
old = "  await click('button[data-view=ledger]');await wait(()=>ev(\"!!document.querySelector('#node-date-from')&&!!document.querySelector('.ledger-node-date-chip')\"),'node date panel');"
new = "  await click('button[data-view=ledger]');await click('button[data-action=toggle-node-date]');await wait(()=>ev(\"!!document.querySelector('#node-date-from')&&!!document.querySelector('.ledger-node-date-chip')\"),'node date panel');"
assert old in t
t = t.replace(old, new, 1)
old2 = "  await wait(()=>ev(\"!!document.querySelector('.ledger-summary-note')&&!!document.querySelector('#node-date-from')\"),'summary ledger')"
new2 = "  await wait(()=>ev(\"!!document.querySelector('.ledger-summary-note')\"),'summary ledger');await click('button[data-action=toggle-node-date]');await wait(()=>ev(\"!!document.querySelector('#node-date-from')\"),'summary node date panel')"
assert old2 in t
t = t.replace(old2, new2, 1)
test.write_text(t, encoding="utf-8")
print("patched")
