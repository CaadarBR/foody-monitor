# Foody Monitor (`\monitor` → monitor.varandaspizzaria.com)

Node app de monitoramento AO VIVO das entregas no Foody (`server.js` único + `public/index.html`).
Repo: CaadarBR/foody-monitor. Rroda no Easypanel.

# ⚠️ Dois projetos que se cruzam: `\monitor` (este) e `\entregas`

Existem DOIS sistemas que falam com o **mesmo Foody** (mesma conta/sessão) e **um pode interferir no outro** — SEMPRE confira os dois ao mexer em qualquer coisa de Foody:

- **`\monitor`** (este projeto): `server.js` **liga/desliga courier no Foody** (`toggleCourier` → `/api/v2/courier/toggle/{id}`) em dois lugares:
  - **auto-block**: segurou pedido sem aceitar além do limite → desconecta por X min.
  - **auto-shift** ("Desligar no fim do expediente / religar no horário"): no fim do turno desliga todos que estavam conectados, guarda a lista e religa só eles no horário (padrão 17:00). ⚠️ O disparo é só na MADRUGADA (`isLateNightBRT`), pra não re-desligar na janela de loja-fechada do dia/pré-abertura (bug corrigido 02/10/2026 — ver comentário no `processAutoShift`/loop do poll).
  Também poll de 1–10s no Foody (rastreamento/pedidos) → soma carga = risco de **429**.
- **`\entregas`** (`C:\Users\johnc\Claude\Varandas Pizzaria\Entregas`, `entregas.varandaspizzaria.com`): `lib/foody.ts` → `syncFoody()` também **liga/desliga courier no Foody** (`toggleFoody`) pra casar com o `ativo` de lá; e puxa relatórios pro ranking/diárias (também dá 429).

**Consequência prática:** se um courier aparece/some como ativo/online, offline, ou "algo desativando de novo", **NÃO assuma que é só este projeto** — pode ser o `\entregas` (`syncFoody`) ou vice-versa. Os dois disputam o toggle do Foody e somam carga na API. Ao debugar Foody, abra os dois e cheque qual está agindo.

# 📲 Cobrança no WhatsApp do entregador (espelho) — estado em 09/12/2026

- **Como manda:** o monitor NÃO fala com o WAHA. Chama `POST https://entregas.varandaspizzaria.com/api/entregadores/notificar`
  (header `x-cron-secret` = env **`ENTREGAS_TOKEN`**, já configurada no Easypanel = CRON_SECRET do Entregas) com `{nome, texto}`.
  O Entregas acha o entregador pelo **NOME** no cadastro (tabela `Entregador`, ativos, no Supabase `wytyocyqesgkelwgjjxm`
  — o MESMO banco do app Entregas) e manda pelo WAHA. Telefone mudou lá → zap já vai pro número novo.
  **Sai pela sessão WAHA `default` (558288568505, número da pizzaria)** — NUNCA pela JOHN (pessoal). Entregas aeb7683, 12/12.
- **Travas (todas na tela ADM):** master "Ligar o espelho no WhatsApp" + 📲 ZAP por tipo de mensagem (e no "vai atrasar")
  + **dias da semana** (`whatsappNotify.days`, vazio = todo dia, conta o dia do TURNO) + **anti-enxurrada**: no máx.
  **1 zap por pedido** e **N por entregador no turno** (`whatsappNotify.maxPorTurno`, padrão 5; 0 = sem limite).
- **Por que o limite:** entregador já ignora o chat do Foody (o monitor manda 35–52 msgs/dia pra um mesmo entregador:
  aceita + sai + vai atrasar por pedido). O zap só funciona se chegar pouco.
- **Decisão do John:** master **DESLIGADO**; ele liga só aos **domingos** e escolhe as mensagens. Não ligar por conta própria.
- **Diagnóstico:** `GET /api/wa-status?k=<mapToken>` → master, dias, valeHoje, maxPorTurno, zapsNoTurno, tokenConfigurado, tipos.
  Cada envio vira log `wa_mirror` (enviado true/false + motivo) no histórico do dia (`/api/log?date=AAAA-MM-DD&k=...`).
- ⚠️ Status "Em preparação" do CardápioWeb NÃO prova que o pedido não está pronto (alguém pode voltar o status
  depois do Pronto; o Foody não recebe a volta). Quem diz se está pronto é o **Foody**. (Caso #2 de 02/12, regra revertida.)

# 🎯 Por que existe a cobrança e a análise (contexto do John, 22/12/2026)

**O problema:** quando o John não está na loja, os entregadores relaxam e os pedidos atrasam
(tem pedido de 40, 50, 60, 70 min). Ninguém olha. O John não quer ter que olhar, nem a
atendente. **O monitor é quem olha.** Os entregadores não gostam de ser cobrados, mas vão
ser cobrados no WhatsApp.

**REGRA DE OURO DA COBRANÇA: nunca cobrar errado, nunca cobrar injusto.** Na dúvida, NÃO cobra.
- Esperar na loja pra juntar mais pedido é **permitido** (5 min, até 10 min, tudo bem).
- O que não pode é **dar a hora de sair e não sair**. Ex.: está com 2 pedidos, o prazo está
  chegando e ele continua parado na pizzaria. Aí cobra.
- Por isso o zap sai só quando **faltam ≤10 min pro prazo** (`willLate`) **e** ele está
  **na loja** há ≥5 min. O cronômetro conta só com ele DENTRO do raio da loja (quem aceita
  voltando de outra entrega não conta). O "Demora pra sair" de 5 min fixos saiu do zap
  (migração 22/12), porque mandava zap com o prazo ainda folgado.
- Novas formas de cobrar vão surgir com o tempo. Toda cobrança nova precisa provar com o log
  que só pega caso certo, antes de ligar no zap.

**ANÁLISE (só relatório, não cobra; começando 22/12, o John vai passar mais regras):**
- **Tempo de retorno:** terminou a última entrega → voltou pra loja. Referência do John:
  perto ~5 min, meio do caminho ~10 min, bem longe (tipo Antares) até ~15 min. Mais de 10 min
  já é estranho, mas depende da distância. Medir de forma realista (distância × velocidade).
- **Velocidade de entrega:** tem entregador que entrega mais devagar. Medir a velocidade de cada um.
- **Rota com vários pedidos:** tempo até a 1ª, 2ª e 3ª entrega. A ordem certa é pelo **prazo**
  (o mais apertado primeiro), **exceto** quando esse é bem longe: aí entrega primeiro os perto
  (ex.: dois a 1–2 km e um lá pro aeroporto → os perto primeiro). Avaliar se a ordem foi sensata.

# 💡 Ideias pendentes (não construídas)

- **Agrupar por localização quando sai com 1** — quando o entregador sai com só 1 pedido,
  checar se tinha outro pedido pronto/na fila indo pra PERTO (raio em metros, ex 500m) + pronto
  na mesma janela de tempo → avisar que dava pra agrupar. Alerta (🧩) + msg opcional. Depende da
  **coordenada do destino** do pedido (confirmar nos campos via `[DIAG]`).
- **5º pedido como última entrega (auto-dispatch oportunista)** — hoje o máx/entregador é 4
  (`config.autoDispatch.max`). Permitir/sugerir um 5º pedido ACIMA do máx QUANDO: (a) o pedido
  está pronto com **prazo baixo** (urgente), (b) o destino fica na **mesma região/rota** dos que
  o cara já vai levar, e (c) entraria como a **ÚLTIMA parada** — aí o tempo ainda fica OK e o
  entregador já está na região. "Encaixe" oportunista aproveitando que já tem alguém indo pra lá.
  Depende de: coords do destino + `deliveryDueDate` (já confirmado que existe) + ordem/rota.

# Infra / deploy
Roda no **Easypanel** (VPS 72.60.52.8), serviço `foody-monitor` no projeto `varandas_pizzaria`,
host `monitor.varandaspizzaria.com`. **AUTO-DEPLOY: um `git push origin main` dispara build+deploy
sozinho** (integração GitHub→Easypanel ligada neste serviço — confirmado 03/11/2026 pushando e
vendo as rotas novas subirem sem webhook). NÃO precisa de webhook nem de PM2/`.bat` (os scripts PM2
no repo são legado de quando rodava em casa). Build leva ~2-5min; confere subindo batendo numa rota
nova (ex.: `curl https://monitor.varandaspizzaria.com/api/relatorio` → 401 = subiu).
⚠️ Working tree LOCAL costuma ficar ATRASADO em relação ao origin — **sempre `git fetch` + conferir
ahead/behind ANTES de editar** (03/11 o local estava 5 commits atrás; em 02/10, 12 atrás). Edite
sempre sobre `origin/main`, nunca sobre o local velho, senão o push reverte produção.
