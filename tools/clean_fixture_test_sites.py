"""Remove browser-test-created fixture sites so the regression fixture stays small."""
import json
import urllib.request

BASE = 'http://127.0.0.1:8767'
PREFIXES = ('浏览器核验-', 'RESOURCE-NAME-', '派单日期测试-', '批量', 'BULK-', 'NAME-', 'IMP-', 'DISP-', 'UI-',
            '问题标记', 'E2E-', 'DELE', '测试站点', '外部施工-测试', '验收测试', '派单测试')

boot = json.loads(urllib.request.urlopen(BASE + '/api/bootstrap', timeout=30).read())
token = boot['token']
removed = blocked = 0
for site in boot['sites']:
    name = site.get('name') or ''
    code = site.get('code') or ''
    if not (name.startswith(PREFIXES) or code.startswith(('RESOURCE-NAME-', 'BULK-', 'NAME-', 'IMP-', 'DISP-', 'E2E-'))):
        continue
    request = urllib.request.Request(BASE + '/api/sites/' + site['id'], method='DELETE',
                                     headers={'X-Local-Token': token})
    try:
        urllib.request.urlopen(request, timeout=20).read()
        removed += 1
    except Exception:
        blocked += 1
print(json.dumps({'sites_before': len(boot['sites']), 'removed': removed, 'blocked': blocked}, ensure_ascii=False))
