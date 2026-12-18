"""Generate a requisition-import workbook for the fixture end-to-end test."""
import sys
from pathlib import Path

from openpyxl import Workbook

OUT = Path(sys.argv[1] if len(sys.argv) > 1 else 'test-artifacts/material-import/import.xlsx')
SITE_CODE = sys.argv[2] if len(sys.argv) > 2 else ''

HEADERS = [
    '申领单号*', '领料人', '渠道（纸质/PMS，留空=纸质）', '记账方式（实际领用/冲销，留空=实际领用）',
    '单据日期（YYYY-MM-DD）', '项目名称', '物料名称*', '规格', '单位', '数量', '实领数量',
    '分配站点名称或编码', '台账外施工站点名称', '施工队/接收人', '台账外项目名称',
    '台账外站点编码', '分配数量', '备注',
]
STAMP = sys.argv[3] if len(sys.argv) > 3 else 'TEST'
OUT.parent.mkdir(parents=True, exist_ok=True)
wb = Workbook()
ws = wb.active
ws.title = '申领单据'
ws.append(HEADERS)
ws.append([f'示例-{STAMP}', '张三', '纸质', '实际领用', '2026-11-01', '', '光缆', 'G.652D|GYTS|24芯', 'KM', '10', '10', '', '', '', '', '', '', '示例行，导入时跳过'])
rows = [
    [f'IMP-{STAMP}-A', '李四', '纸质', '实际领用', '2026-11-05', '', '光缆', 'G.652D|GYTS|24芯', 'KM', '20', '20', SITE_CODE, '', '', '', '', '20', '第一条物料'],
    [f'IMP-{STAMP}-A', '李四', '纸质', '实际领用', '2026-11-05', '', '跳纤', 'SC/SC|3m|大方方', '根', '5', '5', '', '外部施工-测试站', '施工三队', '转交项目', 'EXT-T1', '5', '台账外分配'],
    [f'IMP-{STAMP}-B', '王五', '纸质', '实际领用', '2026-11-06', '', '电力电缆', '黄绿相间|ZA-RVV 1×6', '米', '100', '100', SITE_CODE, '', '', '', '', '100', ''],
]
for row in rows:
    ws.append(row)
wb.save(OUT)
print(str(OUT))
