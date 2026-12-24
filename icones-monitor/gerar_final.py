# ÍCONE OFICIAL do Monitor = P9 (John 24/12/2026: "P9 por enquanto"). Gera os PNGs do app em ../public/icons.
import subprocess, os
from PIL import Image
ns = {}
exec(open("gerar_m2.py", encoding="utf-8").read().split("VANDA =")[0], ns)
GR, I = ns["GR"], ns["I"]
P9 = I[8][1]
normal = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">{GR.format(i=1) + P9}</svg>'
# maskable: desenho encolhido pra caber na zona segura do Android
mask = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">{GR.format(i=2)}'
        f'<g transform="translate(100 100) scale(.8) translate(-100 -100)">{P9}</g></svg>')
open("P9.svg", "w", encoding="utf-8").write(normal)
open("P9_maskable.svg", "w", encoding="utf-8").write(mask)
CH = r"C:/Program Files/Google/Chrome/Application/chrome.exe"
def render(svgfile, out):
    h = os.path.abspath(svgfile + ".html")
    open(h, "w", encoding="utf-8").write(f'<html><body style="margin:0"><img src="{os.path.basename(svgfile)}" width="1024" height="1024" style="display:block"></body></html>')
    subprocess.run([CH, "--headless", "--disable-gpu", "--hide-scrollbars", f"--screenshot={os.path.abspath(out)}", "--window-size=1024,1024", "file:///" + h.replace("\\", "/")], capture_output=True)
    os.remove(h)
render("P9.svg", "P9_1024.png"); render("P9_maskable.svg", "P9_maskable_1024.png")
dst = os.path.join("..", "public", "icons"); os.makedirs(dst, exist_ok=True)
big, mbig = Image.open("P9_1024.png").convert("RGB"), Image.open("P9_maskable_1024.png").convert("RGB")
for s in (512, 192, 180, 32):
    big.resize((s, s), Image.LANCZOS).save(os.path.join(dst, f"icon-{s}.png"))
mbig.resize((512, 512), Image.LANCZOS).save(os.path.join(dst, "icon-maskable-512.png"))
print("ok")
