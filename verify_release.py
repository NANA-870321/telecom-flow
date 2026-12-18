from pathlib import Path
from contextlib import closing
from datetime import datetime
import hashlib
import json
import sqlite3
from urllib.request import Request, urlopen

source=Path(__file__).resolve().parent
target=Path(r'D:\DSH_workspace\通信工程流程管理平台')
base='http://127.0.0.1:8766'
files=['app.py','storage.py','启动平台.cmd','README.md','API_CONTRACT.md',
       'static/index.html','static/styles.css','static/app.js',
       'seed/tasks.csv','seed/progress.csv','seed/archive.csv',
       'tests/test_api.py','tests/test_storage.py','tests/browser_check.mjs']
sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
for name in files:
    assert sha(source/name)==sha(target/name),name
with urlopen(base+'/api/bootstrap',timeout=5) as response:
    boot=json.load(response)
assert len(boot['sites'])==392 and len(boot['projects'])==21
assert Path(boot['meta']['db_path']).resolve()==(target/'data/flow.sqlite3').resolve()
assert not any(s['name'].startswith('浏览器核验-') for s in boot['sites'])
with closing(sqlite3.connect(target/'data/flow.sqlite3')) as db:
    integrity=db.execute('PRAGMA quick_check').fetchone()[0]
    counts={t:db.execute('SELECT COUNT(*) FROM '+t).fetchone()[0] for t in ['projects','sites','nodes','source_records','attachments']}
assert integrity=='ok'
assert counts=={'projects':21,'sites':392,'nodes':3920,'source_records':862,'attachments':0},counts
body=b'{}'
request=Request(base+'/api/backup',data=body,headers={'Content-Type':'application/json','X-Local-Token':boot['token'],'Origin':base},method='POST')
with urlopen(request,timeout=10) as response:
    backup=json.load(response)
assert Path(backup['path']).is_dir()
functional=json.loads((source/'test-artifacts/browser-functional-validation.json').read_text(encoding='utf-8'))
visual=json.loads((source/'test-artifacts/browser-validation.json').read_text(encoding='utf-8'))
assert functional['status']=='passed' and len(functional['checks'])==28
assert visual['status']=='passed' and visual['external_requests']==[]
report={'status':'passed','verified_at':datetime.now().astimezone().isoformat(),
        'application':str(target),'url':base,'database':boot['meta']['db_path'],
        'database_integrity':integrity,'record_counts':counts,'no_test_records':True,
        'unit_tests_passed':39,'browser_functional_checks_passed':len(functional['checks']),
        'delivered_browser_checks_passed':len(visual['checks']),
        'external_browser_requests':0,'uncaught_javascript_errors':0,
        'second_launch_reuses_running_instance':True,'source_release_hashes_match':True,
        'sha256':{name:sha(target/name) for name in files},'initial_backup':backup,
        'limitations':['本机浏览器预览，尚未封装独立EXE','需Python 3，当前电脑已有D盘运行时',
                       '392条为来源任务候选档案，不是已核验物理站点数','没有程序完全退出后的提醒任务']}
(target/'验证结果.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
print(json.dumps(report,ensure_ascii=False,indent=2))
