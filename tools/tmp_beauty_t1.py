from pathlib import Path

p = Path(r"static/app.js")
s = p.read_text(encoding="utf-8")

old_state = "siteLayout:'table',"
assert s.count(old_state) == 1, s.count(old_state)
s = s.replace(old_state, "siteLayout:'table',siteSection:'base',")

old_open = "    const sourceJSON=JSON.stringify(site.source_records||[],null,2);"
assert s.count(old_open) == 1
s = s.replace(old_open, "    state.siteSection=focusNode?'workflow':'base';\n" + old_open)

old_mount = "    materials.mountSite(id);"
assert s.count(old_mount) == 1
s = s.replace(old_mount, "    $('drawer-body').dataset.activeSection=state.siteSection;\n" + old_mount)

old_sync = '''  function syncSitePageTabs() {
    const tabs=$('drawer-page-tabs'); if(!tabs)return;
    for(const button of tabs.querySelectorAll('[data-section]')) {
      const section=button.dataset.section;
      const target=section==='materials'?$('site-material-usage'):$('site-section-'+section);
      button.disabled=!target;
    }
  }
  function scrollSitePageSection(section) {
    const target=section==='materials'?$('site-material-usage'):$('site-section-'+section);
    if(!target)return;
    target.scrollIntoView({behavior:'smooth',block:'start'});
    const first=target.querySelector('input,select,textarea,button');
    if(first)setTimeout(()=>first.focus({preventScroll:true}),250);
  }'''
assert s.count(old_sync) == 1
new_sync = '''  function syncSitePageTabs() {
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
    if(scroll)body.scrollTop=0;
    syncSitePageTabs();
  }
  function scrollSitePageSection(section) {
    setSiteSection(section,{scroll:false});
    const target=section==='materials'?$('site-material-usage'):$('site-section-'+section);
    const body=$('drawer-body'); if(body)body.scrollTop=0;
    if(!target)return;
    if(section!=='base')target.scrollIntoView({behavior:'smooth',block:'start'});
    const first=target.querySelector('input,select,textarea,button');
    if(first)setTimeout(()=>first.focus({preventScroll:true}),250);
  }'''
s = s.replace(old_sync, new_sync)

old_focus = '''if(focusNode){const el=$(`node-${focusNode}-status`);if(el){const settings=el.closest('details.material-node-settings');if(settings)settings.open=true;el.focus();el.scrollIntoView({block:'center'});}}'''
assert s.count(old_focus) == 1
new_focus = '''if(focusNode){const info=state.nodes.find((node)=>node.id===focusNode);setSiteSection(info?.group==='materials'?'materials':'workflow',{scroll:false});const el=$(`node-${focusNode}-status`);if(el){const settings=el.closest('details.material-node-settings');if(settings)settings.open=true;el.focus();el.scrollIntoView({block:'center'});}}'''
s = s.replace(old_focus, new_focus)

old_jump = "'drawer-jump-unfinished':()=>{const node=button.dataset.node;const target=node?$('drawer-body').querySelector(`[data-node-editor=\"${node}\"]`):$('drawer-body').querySelector('.node-editor');"
assert s.count(old_jump) == 1
new_jump = "'drawer-jump-unfinished':()=>{const node=button.dataset.node;const info=state.nodes.find((item)=>item.id===node);setSiteSection(info?.group==='materials'?'materials':'workflow',{scroll:false});const target=node?$('drawer-body').querySelector(`[data-node-editor=\"${node}\"]`):$('drawer-body').querySelector('.node-editor');"
s = s.replace(old_jump, new_jump)

p.write_text(s, encoding="utf-8")

css = Path(r"static/styles.css")
c = css.read_text(encoding="utf-8")
c += '''

/* 美化二期 T1：站点详情分区切换 */
#drawer-body[data-active-section="base"] #site-section-workflow,
#drawer-body[data-active-section="base"] #site-section-attachments,
#drawer-body[data-active-section="workflow"] #site-section-base,
#drawer-body[data-active-section="workflow"] #site-section-attachments,
#drawer-body[data-active-section="materials"] #site-section-base,
#drawer-body[data-active-section="materials"] #site-section-attachments,
#drawer-body[data-active-section="attachments"] #site-section-base,
#drawer-body[data-active-section="attachments"] #site-section-workflow{display:none}
#drawer-body[data-active-section="materials"] #site-section-workflow>.section-title,
#drawer-body[data-active-section="materials"] #site-section-workflow>.workflow-explainer,
#drawer-body[data-active-section="materials"] #site-section-workflow .node-group:not(.node-group-materials){display:none}
#drawer-body[data-active-section="materials"] #site-section-workflow .node-group-materials{display:block}
#drawer-page-tabs button[aria-selected="true"]{background:#fff;color:#1f3f57;box-shadow:0 1px 2px rgba(31,63,87,.12)}
#site-drawer:has(#drawer-body[data-active-section="base"]) .node-rail,
#site-drawer:has(#drawer-body[data-active-section="materials"]) .node-rail,
#site-drawer:has(#drawer-body[data-active-section="attachments"]) .node-rail{display:none}
@media print{
  #drawer-body[data-active-section] #site-section-base,
  #drawer-body[data-active-section] #site-section-workflow,
  #drawer-body[data-active-section] #site-section-attachments{display:block!important}
  #drawer-body[data-active-section="materials"] #site-section-workflow .node-group,
  #drawer-body[data-active-section="materials"] #site-section-workflow>.section-title,
  #drawer-body[data-active-section="materials"] #site-section-workflow>.workflow-explainer{display:block!important}
  #drawer-page-tabs,.node-rail{display:none!important}
}
'''
css.write_text(c, encoding="utf-8")
print('patched')
