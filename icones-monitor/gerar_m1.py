# Ícone do Monitor (23/12/2026), mesma família da Vanda (base: Atendente/icones-vanda/gerar_r4_familia.py, F1).
B, C, W, O = "#8E1B28", "#F4ECDD", "#FFFFFF", "#E8590C"
GR = '<defs><linearGradient id="g{i}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FF9A3C"/><stop offset="1" stop-color="#E8590C"/></linearGradient></defs><rect width="200" height="200" fill="url(#g{i})"/>'
CIRC = '<circle cx="100" cy="100" r="72" fill="#FFFFFF"/>'
def spark(x, y, r, f):
    a, b = r * .28, r * .72
    return f'<path d="M{x} {y-r}l{a} {b} {b} {a}-{b} {a}-{a} {b}-{a}-{b}-{b}-{a} {b}-{a}z" fill="{f}"/>'
def txt(t, fill, x=98, size=78, y=126):
    return f'<text x="{x}" y="{y}" text-anchor="middle" font-family="Georgia,serif" font-style="italic" font-weight="700" font-size="{size}" fill="{fill}">{t}</text>'
PIN = '<path d="M100 152C82 128 68 112 68 90a32 32 0 0 1 64 0c0 22-14 38-32 62z" fill="#E8590C"/><circle cx="100" cy="90" r="12" fill="#FFFFFF"/>'
PIN_S = '<g transform="translate(100 100) scale(.8) translate(-100 -100)">' + PIN + '</g>'
ONDAS = '<path d="M134 70a40 40 0 0 1 0 44M146 58a58 58 0 0 1 0 68" fill="none" stroke="#8E1B28" stroke-width="7" stroke-linecap="round"/>'
PULSO = '<polyline points="42,104 68,104 82,72 102,138 118,88 128,104 158,104" fill="none" stroke="#E8590C" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>'
VELO = ('<path d="M52 128a48 48 0 0 1 96 0" fill="none" stroke="#E8590C" stroke-width="14" stroke-linecap="round"/>'
        '<path d="M100 128L126 92" stroke="#8E1B28" stroke-width="9" stroke-linecap="round"/><circle cx="100" cy="128" r="10" fill="#E8590C"/>')
MOTO = ('<g fill="none" stroke="#E8590C" stroke-width="9" stroke-linecap="round" stroke-linejoin="round">'
        '<circle cx="62" cy="130" r="17"/><circle cx="140" cy="130" r="17"/>'
        '<path d="M62 130h44l20-38h14M118 78h16l6 52M80 110h34"/></g>'
        '<rect x="56" y="88" width="30" height="22" rx="4" fill="#8E1B28"/>')
I = [
    ("Mo no círculo + brilho (igual Vanda)", CIRC + txt("Mo", O, x=100, size=64, y=122) + spark(160, 44, 18, B)),
    ("M no círculo + brilho", CIRC + txt("M", O, x=100, size=96, y=132) + spark(160, 44, 18, B)),
    ("Pino de mapa + brilho", CIRC + PIN + spark(160, 44, 18, B)),
    ("Pino + sinal ao vivo", CIRC + '<g transform="translate(-14 0)">' + PIN_S + '</g>' + ONDAS),
    ("Linha de pulso (ao vivo) + brilho", CIRC + PULSO + spark(160, 44, 18, B)),
    ("Velocímetro + brilho", CIRC + VELO + spark(160, 44, 18, B)),
    ("Moto com a bag + brilho", CIRC + "<g transform=\"translate(100 104) scale(.78) translate(-101 -110)\">" + MOTO + "</g>" + spark(160, 44, 18, B)),
    ("Mo branco direto no laranja + brilho", txt("Mo", W, x=98, size=96, y=134) + spark(160, 44, 18, B) + spark(40, 154, 9, B)),
]
VANDA = CIRC + txt("Va", O, x=96) + spark(160, 44, 18, B)
cells = []
for i, (nome, svg) in enumerate(I, 1):
    s = f'<svg viewBox="0 0 200 200">{GR.format(i=i) + svg}</svg>'
    v = f'<svg viewBox="0 0 200 200">{GR.format(i=100+i) + VANDA}</svg>'
    cells.append(f'<div class="c"><div class="big">{s}</div><div class="sm">{v}{s}</div><div class="n">M{i}</div><div class="d">{nome}</div></div>')
html = ('<!DOCTYPE html><html><head><meta charset="utf-8"><style>'
        'body{margin:0;background:#fff;font-family:Segoe UI,Arial;padding:30px;width:1600px;box-sizing:border-box}'
        'h1{color:#E8590C;margin:0 0 6px}p{margin:0 0 22px;color:#444;font-size:18px}'
        '.g{display:grid;grid-template-columns:repeat(4,1fr);gap:34px 16px}.c{text-align:center}'
        '.big svg{width:180px;height:180px;border-radius:40px;box-shadow:0 4px 12px rgba(0,0,0,.2)}'
        '.sm{display:flex;gap:12px;justify-content:center;margin-top:10px}.sm svg{width:56px;height:56px;border-radius:13px}'
        '.n{font-size:26px;font-weight:800;margin-top:6px}.d{font-size:15px;color:#555}'
        '</style></head><body><h1>Monitor: ícone na família da Vanda (M1 a M8)</h1>'
        '<p>Embaixo de cada um: a Vanda do lado, no tamanho da tela do celular.</p>'
        '<div class="g">' + "".join(cells) + '</div></body></html>')
open("rodada1.html", "w", encoding="utf-8").write(html)
