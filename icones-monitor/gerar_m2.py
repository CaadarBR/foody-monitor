# Rodada 2 (24/12/2026): variações dos favoritos M3 (pino), M4 (pino + sinal) e M5 (pulso). Base: gerar_m1.py.
exec(open("gerar_m1.py", encoding="utf-8").read().split("I = [")[0])
def pin(x=100, y=100, s=1.0, f=O, furo=W):
    p = f'<path d="M100 152C82 128 68 112 68 90a32 32 0 0 1 64 0c0 22-14 38-32 62z" fill="{f}"/><circle cx="100" cy="90" r="12" fill="{furo}"/>'
    return f'<g transform="translate({x} {y}) scale({s}) translate(-100 -100)">{p}</g>'
def ondas(dx=0, f=B, w=7):
    return f'<g transform="translate({dx} 0)"><path d="M134 70a40 40 0 0 1 0 44M146 58a58 58 0 0 1 0 68" fill="none" stroke="{f}" stroke-width="{w}" stroke-linecap="round"/></g>'
def ondas2(f=B, w=7):  # dos dois lados
    return (f'<path d="M134 70a40 40 0 0 1 0 44M146 58a58 58 0 0 1 0 68" fill="none" stroke="{f}" stroke-width="{w}" stroke-linecap="round"/>'
            f'<path d="M66 70a40 40 0 0 0 0 44M54 58a58 58 0 0 0 0 68" fill="none" stroke="{f}" stroke-width="{w}" stroke-linecap="round"/>')
def pulso(f=O, w=12, y=104, pts="42,0 68,0 82,-32 102,34 118,-16 128,0 158,0"):
    pp = " ".join(f"{a.split(',')[0]},{int(a.split(',')[1])+y}" for a in pts.split())
    return f'<polyline points="{pp}" fill="none" stroke="{f}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round"/>'
PULSO_PIN = ('<path d="M100 150C84 128 72 114 72 94a28 28 0 0 1 56 0c0 20-12 34-28 56z" fill="#E8590C"/>'
             '<polyline points="80,94 90,94 96,80 104,108 110,94 120,94" fill="none" stroke="#FFFFFF" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>')
ANEL = '<circle cx="100" cy="100" r="70" fill="none" stroke="#FFFFFF" stroke-width="9"/>'
I = [
    ("M3 original (pino + brilho)", CIRC + pin() + spark(160, 44, 18, B)),
    ("Pino bordô + brilho laranja", CIRC + pin(f=B) + spark(160, 44, 18, O)),
    ("Pino com furo bordô + brilho", CIRC + pin(furo=B) + spark(160, 44, 18, B)),
    ("Pino branco direto no laranja + brilho", pin(s=1.15, f=W, furo=O) + spark(160, 44, 18, B) + spark(40, 154, 9, B)),
    ("M4 original (pino + sinal)", CIRC + pin(86, 100, .8) + ondas(-14)),
    ("Pino + sinal laranja + brilho", CIRC + pin(86, 100, .8) + ondas(-14, O) + spark(160, 44, 16, B)),
    ("Pino + sinal dos 2 lados", CIRC + pin(100, 104, .72) + ondas2(B, 6)),
    ("Pino + sinal, branco no laranja", pin(86, 100, .92, W, O) + ondas(-8, W, 8) + spark(40, 154, 9, B)),
    ("M5 original (pulso + brilho)", CIRC + pulso() + spark(160, 44, 18, B)),
    ("Pulso bordô + brilho laranja", CIRC + pulso(B) + spark(160, 44, 18, O)),
    ("Pulso branco direto no laranja", pulso(W, 14) + spark(160, 44, 18, B) + spark(40, 154, 9, B)),
    ("Pulso no anel branco", ANEL + pulso(W, 12) + spark(160, 44, 18, B)),
    ("MISTURA: pulso dentro do pino", CIRC + PULSO_PIN + spark(160, 44, 18, B)),
    ("MISTURA: pino + pulso embaixo", CIRC + pin(100, 86, .62) + pulso(B, 7, 136, "52,0 74,0 84,-12 96,12 106,-6 114,0 148,0") + spark(160, 44, 16, B)),
    ("MISTURA: pulso dentro do pino + sinal", CIRC + '<g transform="translate(-12 0)">' + PULSO_PIN + '</g>' + ondas(-10, B, 6)),
    ("MISTURA: pino branco c/ pulso, no laranja", '<g transform="translate(100 100) scale(1.15) translate(-100 -100)"><path d="M100 150C84 128 72 114 72 94a28 28 0 0 1 56 0c0 20-12 34-28 56z" fill="#FFFFFF"/><polyline points="80,94 90,94 96,80 104,108 110,94 120,94" fill="none" stroke="#E8590C" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/></g>' + spark(160, 44, 18, B)),
]
VANDA = CIRC + txt("Va", O, x=96) + spark(160, 44, 18, B)
cells = []
for i, (nome, svg) in enumerate(I, 1):
    s = f'<svg viewBox="0 0 200 200">{GR.format(i=i) + svg}</svg>'
    v = f'<svg viewBox="0 0 200 200">{GR.format(i=100+i) + VANDA}</svg>'
    cells.append(f'<div class="c"><div class="big">{s}</div><div class="sm">{v}{s}</div><div class="n">P{i}</div><div class="d">{nome}</div></div>')
html = ('<!DOCTYPE html><html><head><meta charset="utf-8"><style>'
        'body{margin:0;background:#fff;font-family:Segoe UI,Arial;padding:30px;width:1600px;box-sizing:border-box}'
        'h1{color:#E8590C;margin:0 0 6px}p{margin:0 0 22px;color:#444;font-size:18px}'
        '.g{display:grid;grid-template-columns:repeat(8,1fr);gap:30px 16px}.c{text-align:center}'
        '.big svg{width:150px;height:150px;border-radius:34px;box-shadow:0 4px 12px rgba(0,0,0,.2)}'
        '.sm{display:flex;gap:10px;justify-content:center;margin-top:8px}.sm svg{width:48px;height:48px;border-radius:11px}'
        '.n{font-size:24px;font-weight:800;margin-top:4px}.d{font-size:14px;color:#555}'
        '</style></head><body><h1>Monitor: rodada 2 (P1 a P16), variações do M3, M4 e M5</h1>'
        '<p>Linha 1: pino (M3) e pino + sinal (M4). Linha 2: pulso (M5) e misturas. Embaixo: a Vanda do lado, tamanho do celular.</p>'
        '<div class="g">' + "".join(cells) + '</div></body></html>')
open("rodada2.html", "w", encoding="utf-8").write(html)
