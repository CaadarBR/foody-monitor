# Rodada 3 (24/12/2026): os 8 favoritos do John (P4 P5 P7 P8 P9 P10 P11 P14) na tela do celular,
# do lado da Vanda. Base: Atendente/icones-vanda/gerar_r4_celular.py.
ns = {}
exec(open("gerar_m2.py", encoding="utf-8").read().split("VANDA =")[0], ns)
I, GR, CIRC, txt, spark, O, B = ns["I"], ns["GR"], ns["CIRC"], ns["txt"], ns["spark"], ns["O"], ns["B"]
ESCOLHIDOS = [4, 5, 7, 8, 9, 10, 11, 14]
VANDA = CIRC + txt("Va", O, x=96) + spark(160, 44, 18, B)
def svg(body, k):
    return f'<svg viewBox="0 0 200 200">{GR.format(i=k) + body}</svg>'
VIZ = [("#EA1D2C", "Delivery"), ("#25D366", "WhatsApp"), ("#7B2FF7", "Cardápio"), ("#1877F2", "Banco"),
       ("#111111", "Câmera"), ("#FFB800", "Notas")]
def app(cor, nome):
    return f'<div class="ap"><div class="q" style="background:{cor}"></div><div class="l">{nome}</div></div>'
telas = []
for i in ESCOLHIDOS:
    g = [app(c, n) for c, n in VIZ]
    g.insert(4, f'<div class="ap"><div class="q">{svg(VANDA, f"v{i}")}</div><div class="l">Vanda</div></div>')
    g.insert(5, f'<div class="ap"><div class="q">{svg(I[i-1][1], f"m{i}")}</div><div class="l">Monitor</div></div>')
    telas.append(f'<div class="tel"><div class="big">{svg(I[i-1][1], f"b{i}")}</div><div class="tela"><div class="g">{"".join(g)}</div></div><div class="n">P{i}</div></div>')
html = ('<!DOCTYPE html><html><head><meta charset="utf-8"><style>'
        'body{margin:0;background:#fff;font-family:Segoe UI,Arial;padding:24px;width:1640px;box-sizing:border-box}'
        'h1{color:#E8590C;margin:0 0 6px}p{margin:0 0 18px;color:#444;font-size:18px}'
        '.fila{display:grid;grid-template-columns:repeat(4,1fr);gap:26px 18px}.tel{text-align:center}'
        '.big svg{width:120px;height:120px;border-radius:27px;box-shadow:0 4px 12px rgba(0,0,0,.2);margin-bottom:12px}'
        '.tela{width:230px;height:190px;margin:0 auto;border-radius:30px;padding:24px 14px;box-sizing:border-box;'
        'background:linear-gradient(160deg,#1d2b4a,#3a1f3d);border:6px solid #111}'
        '.g{display:grid;grid-template-columns:repeat(4,1fr);gap:16px 8px}'
        '.q{width:42px;height:42px;border-radius:10px;margin:0 auto;overflow:hidden}.q svg{width:42px;height:42px;display:block}'
        '.l{font-size:9px;color:#fff;margin-top:3px}.n{font-size:26px;font-weight:800;margin-top:8px}'
        '</style></head><body><h1>Monitor: seus 8 favoritos na tela do celular</h1>'
        '<p>Monitor do lado da Vanda, no tamanho real do celular.</p><div class="fila">'
        + "".join(telas) + '</div></body></html>')
open("rodada3_celular.html", "w", encoding="utf-8").write(html)
