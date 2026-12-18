"""Generate a small import workbook for the browser integration test."""
import json
import sys
import time
from pathlib import Path

import openpyxl

sys.path.insert(0, str(Path(__file__).resolve().parent))
import json as _json
import urllib.request

OUT = Path(r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\import-sites')
OUT.mkdir(parents=True, exist_ok=True)
boot = _json.loads(urllib.request.urlopen('http://127.0.0.1:8767/api/bootstrap', timeout=10).read().decode('utf-8'))
project = boot['projects'][0]['name']
stamp = time.strftime('%H%M%S')
names = [f'UI导入测试站点A-{stamp}', f'UI导入测试站点B-{stamp}']
wb = openpyxl.Workbook()
ws = wb.active
ws.title = '站点导入'
ws.append(['站点工程名称*', '来源编码', '项目归属（项目名称）', '工程类型', '档案备注'])
for index, name in enumerate(names):
    ws.append([name, f'UIIMP-{stamp}-{index + 1}', project, '基站', '仅浏览器导入测试'])
path = OUT / 'fixture.xlsx'
wb.save(path)
(OUT / 'fixture.json').write_text(json.dumps({'names': names, 'project': project, 'file': str(path)}, ensure_ascii=False), encoding='utf-8')
print(json.dumps({'file': str(path), 'names': names}, ensure_ascii=False))
