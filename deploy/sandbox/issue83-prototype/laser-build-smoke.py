# Throwaway: actual bundled Python writer, not model/ACP/plugin orchestration.
import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from openpyxl import Workbook, load_workbook
from PIL import Image

with TemporaryDirectory(prefix='issue83-laser-') as tmp:
    root = Path(tmp)
    template, outputs = root / 'template.xlsx', [root / 'round-a.xlsx', root / 'round-b.xlsx']
    book = Workbook()
    for cell, value in {'A1': 'Synthetic writer fixture', 'C2': 'SN', 'F2': 'Note', 'K2': 'Image', 'AC2': 'X', 'AD2': 'Y'}.items():
        book.active[cell] = value
    book.active.column_dimensions['K'].width = 41.4
    book.save(template)
    for i, label in enumerate(('A', 'B')):
        image = root / f'{label}.png'
        Image.new('RGB', (80, 60), ('navy', 'orange')[i]).save(image)
        params = root / f'{label}.json'
        params.write_text(json.dumps(dict(templatePath=str(template), outputPath=str(outputs[i]),
            baseWorkbook=str(outputs[0] if i else template),
            row=dict(sn=f'SYNTH-M1-{label}', note=f'source={label}.png', sizes={'Center': [120 + i, 220 + i]}),
            images={'imgBlue': str(image)})), encoding='utf8')
        subprocess.run([sys.executable, '/opt/plugins/dsh-laser-report/python/laser.py', 'build', str(params)], check=True)
        with outputs[i].open('rb') as file:
            sheet = load_workbook(file).active
            got = [tuple(sheet[f'{column}{row}'].value for column in ('C', 'F', 'AC', 'AD'))
                   for row in range(3, sheet.max_row + 1) if sheet[f'C{row}'].value is not None]
            expected = [(f'SYNTH-M1-{part}', f'source={part}.png', 120 + j, 220 + j)
                        for j, part in enumerate(('A', 'B')[:i + 1])]
            assert got == expected, (got, expected)
            assert [(p.anchor._from.col, p.anchor._from.row) for p in sheet._images] == [(10, 2 + j) for j in range(i + 1)]
            print(f'Round {label} XLSX reopened: {got}; images={len(sheet._images)}', flush=True)
