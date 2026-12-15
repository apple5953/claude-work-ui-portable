"""發版前執行：python tools/make_version.py 1.1.0 "更新內容"
重新計算程式檔的 SHA256，寫入 version.json。啟動器的「檢查／更新本程式」依這個檔案更新。"""
import hashlib, json, sys, datetime, pathlib
ROOT = pathlib.Path(__file__).resolve().parent.parent
FILES = ['Launcher.bat', 'Start-Chat.bat', 'launcher.ps1', 'server.js', 'public/index.html', '使用說明.md']
ver, notes = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else '')
data = {'version': ver, 'date': datetime.date.today().isoformat(), 'notes': notes,
        'files': {f: hashlib.sha256((ROOT / f).read_bytes()).hexdigest().upper() for f in FILES}}
(ROOT / 'version.json').write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
print(json.dumps(data, ensure_ascii=False, indent=2))
