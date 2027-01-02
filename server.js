const express = require('express');
const fetch = require('node-fetch');
const path = require('path');
const fs = require('fs');
const webpush = require('web-push');

// Evita que erros inesperados derrubem o processo
process.on('uncaughtException',  err  => console.error('[ERRO]', err));
process.on('unhandledRejection', reason => console.error('[PROMISE]', reason));

const SERVER_STARTED_AT = Date.now();
// Versão do código em execução (commit do git) — aparece no painel pra saber se o deploy pegou.
let BUILD_VERSION = 'desconhecida';
try {
  const { execSync } = require('child_process');
  const hash = execSync('git rev-parse --short HEAD', { cwd: __dirname }).toString().trim();
  const data = execSync('git log -1 --format=%cd --date=format:%d/%m %H:%M', { cwd: __dirname }).toString().trim();
  if (hash) BUILD_VERSION = `${hash}${data ? ' · ' + data : ''}`;
} catch (e) { /* sem git disponível — fica 'desconhecida' */ }

const app = express();
app.set('trust proxy', true);
app.use(express.json());

app.use(express.static(path.join(__dirname, 'public')));

const LOGS_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR);

// ── Config ────────────────────────────────────────────────────────────────────
// Salvo em logs/config.json — mesma pasta do volume persistente do EasyPanel

const CONFIG_FILE = path.join(LOGS_DIR, 'config.json');

// Mensagens padrão editáveis, uma por tipo de alerta. label/icon são fixos no código;
// o ADM MASTER edita só { text, auto }. 'auto' = manda sozinha no chat do Foody quando
// o alerta dispara. TUDO desligado por padrão — envia mensagem REAL pro entregador.
const DEFAULT_AUTO_MESSAGES = {
  slow:       { label: 'Demora no retorno',     icon: '⚠️', text: 'Pedido pronto aguardando para entrega' },
  accept:     { label: 'Demora pra aceitar',    icon: '⏳', text: 'Favor aceitar o pedido' },
  depart:     { label: 'Demora pra sair',       icon: '⏳', text: 'Favor sair para entrega' },
  stationary: { label: 'Parado no mesmo local', icon: '⏸️', text: 'Está tudo certo? Notamos uma parada mais longa.' },
  idlefree:   { label: 'Livre e parado',        icon: '🅿️', text: 'Você está livre e parado há um tempo — se puder, retorne à loja para a próxima entrega. 🛵' },
  missing:    { label: 'Sumiu / desconectou',   icon: '🚨', text: 'App Desconectado' },
  // ── Novos (27/11/2026): um aviso pra CADA status do monitor. Todos nascem DESLIGADOS
  // (auto/whatsapp só ligam quando o ADM marca). Texto neutro/factual. {PEDIDO} = nº do pedido.
  single:     { label: 'Saiu com 1 pedido',          icon: '✅', text: 'Saída registrada com 1 pedido {PEDIDO}.' },
  reassigned: { label: 'Pedido reatribuído',         icon: '🔁', text: 'Pedido {PEDIDO} atribuído a você.' },
  assigned:   { label: 'Pedido posto na mão',        icon: '✋', text: 'Pedido {PEDIDO} atribuído a você.' },
  online:     { label: 'Conectou (1ª vez no dia)',   icon: '🟢', text: 'Conexão registrada. Bom expediente!' },
  reconnect:  { label: 'Reconectou',                 icon: '🔄', text: 'Reconexão registrada.' },
  zone:       { label: 'Entrou/saiu de zona',        icon: '🗺️', text: 'Movimentação registrada: {ZONA}.' },
  block:      { label: 'Desconectado (block)',       icon: '⛔', text: 'Conexão suspensa por {MIN} min — pedido recebido sem aceite.' },
  unblock:    { label: 'Reconectado (fim do block)', icon: '🔓', text: 'Conexão liberada.' },
};

// Botões rápidos do modal "alertar entregador" (atalhos manuais). O ADM pode editar/adicionar/remover.
const DEFAULT_QUICK_MESSAGES = [
  { label: 'Pedido pronto',    text: 'Pedido pronto aguardando para entrega' },
  { label: 'Em atraso',        text: 'Pedido em atraso' },
  { label: 'Retornar',         text: 'Favor retornar à loja' },
  { label: 'App desconectado', text: 'App Desconectado' },
];

// Lista atual de botões rápidos (salva do ADM, ou o padrão).
function quickMessages() {
  const q = config.quickMessages;
  return (Array.isArray(q) && q.length) ? q : DEFAULT_QUICK_MESSAGES;
}

let config = {
  cookie: '', alertMinutes: 15,
  adminPassword: '',   // senha do ADM MASTER (John) — protege Configurações e libera os dados
  allowedIps: [],       // IPs liberados a ver os dados sem precisar logar como ADM
  pollIntervalMs: 10000, // de quanto em quanto tempo consulta o Foody
  autoNudgeMissing: false, // legado — hoje mora em autoMessages.missing.auto (mantido pra migração)
  autoMessages: {},     // { [tipo]: { text, auto } } — sobrescreve texto/liga automático das padrão
  quickMessages: null,  // botões rápidos do modal "alertar entregador" (editáveis) — null = usa DEFAULT_QUICK_MESSAGES
  // Auto-block: passou de X min segurando um pedido sem aceitar → desconecta (força offline no
  // app) por Y min. Ação REAL e agressiva — desligado por padrão, tempos editáveis pelo ADM.
  autoBlock: { enabled: false, thresholdMin: 15, blockMin: 30 },
  // Pedidos por entregador dinâmico: com pouco pedido pra muito entregador, baixa o limite pra
  // espalhar melhor. Regra: ceil(prontos ÷ disponíveis), travado entre 1 e max. Desligado por padrão.
  autoDispatch: { enabled: false, max: 4, intervalMs: 2000 },
  // Desliga todo mundo ao encerrar o expediente e reativa SÓ quem estava conectado, no horário
  // de volta (padrão 17:00 BRT, editável). Ação real e agressiva — desligado por padrão.
  autoShift: { enabled: false, reactivateAt: '17:00' },
  // Mensagem única de "fim de expediente". Dois destinos independentes:
  //  - enabled     → manda no chat do Foody pra todos os entregadores ativos (padrão OFF).
  //  - notifyOwner → manda a notificação push pro celular do John (padrão ON).
  shiftEndMessage: { enabled: false, notifyOwner: true, text: 'Expediente encerrado. Obrigado pelo trabalho de hoje! 🌙' },
  // Espelhar no WhatsApp do entregador (via API do app Entregas — número sai SEMPRE do cadastro
  // de lá, que é a fonte atualizada). MASTER off por padrão; além dele, cada tipo tem seu próprio
  // flag `whatsapp` (em autoMessages[tipo].whatsapp e willLate.whatsapp), também off por padrão.
  // Só manda no zap quando whatsappNotify.enabled E o flag do tipo estão ligados.
  whatsappNotify: { enabled: false },
  // "PEDIDO VAI ATRASAR": pedido mandado pro entregador que ele NÃO aceitou em notAcceptedMin
  // E o prazo de entrega (deliveryDueDate) está a <= slaLeftMin de estourar → manda msg REAL
  // automática pro entregador. ATIVO por padrão (pedido do John, 02/10). Tempos/texto editáveis.
  // whatsapp: espelha esse aviso também no zap do entregador (off por padrão).
  willLate: { enabled: true, foodyChat: false, whatsapp: false, notAcceptedMin: 5, slaLeftMin: 10, text: '⚠️ {PEDIDO} está perto do prazo de entrega — 10min para o pedido atrasar' },
  zones: [],            // cercas virtuais: [{ id, name, polygon: [[lat,lng],...] }]
  mapToken: '',         // token do LINK PRIVADO do mapa (só o John). Gerado 1x no load; libera só leitura.
};

function loadConfig() {
  if (process.env.FOODY_COOKIE) config.cookie = process.env.FOODY_COOKIE;
  if (process.env.ADMIN_PASSWORD) config.adminPassword = process.env.ADMIN_PASSWORD;
  // Tenta localização antiga (./config.json) para migrar cookie existente
  for (const f of ['./config.json', CONFIG_FILE]) {
    try {
      const saved = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (saved.cookie) config.cookie = saved.cookie;
      if (saved.alertMinutes) config.alertMinutes = saved.alertMinutes;
      if (saved.vapidKeys) config.vapidKeys = saved.vapidKeys;
      if (saved.adminPassword) config.adminPassword = saved.adminPassword;
      if (Array.isArray(saved.allowedIps)) config.allowedIps = saved.allowedIps;
      if (saved.pollIntervalMs) config.pollIntervalMs = saved.pollIntervalMs;
      if (typeof saved.autoNudgeMissing === 'boolean') config.autoNudgeMissing = saved.autoNudgeMissing;
      if (saved.autoMessages && typeof saved.autoMessages === 'object') config.autoMessages = saved.autoMessages;
      if (Array.isArray(saved.quickMessages)) config.quickMessages = saved.quickMessages;
      if (saved.autoBlock && typeof saved.autoBlock === 'object') config.autoBlock = { ...config.autoBlock, ...saved.autoBlock };
      if (saved.autoDispatch && typeof saved.autoDispatch === 'object') config.autoDispatch = { ...config.autoDispatch, ...saved.autoDispatch };
      if (saved.autoShift && typeof saved.autoShift === 'object') config.autoShift = { ...config.autoShift, ...saved.autoShift };
      if (saved.shiftEndMessage && typeof saved.shiftEndMessage === 'object') config.shiftEndMessage = { ...config.shiftEndMessage, ...saved.shiftEndMessage };
      if (saved.whatsappNotify && typeof saved.whatsappNotify === 'object') config.whatsappNotify = { ...config.whatsappNotify, ...saved.whatsappNotify };
      if (saved.willLate && typeof saved.willLate === 'object') config.willLate = { ...config.willLate, ...saved.willLate };
      if (Array.isArray(saved.zones)) config.zones = saved.zones;
      if (saved.mapToken) config.mapToken = saved.mapToken;
      if (saved.webhooks && typeof saved.webhooks === 'object') config.webhooks = saved.webhooks;
      if (Array.isArray(saved.lojaDevices)) config.lojaDevices = saved.lojaDevices;
    } catch (e) {}
  }
  // Webhooks (ex.: "expediente encerrado" pra outras aplicações). Chave secreta gerada 1x.
  if (!config.webhooks) config.webhooks = { fimExpediente: [], secret: '' };
  if (!config.webhooks.secret) {
    try { config.webhooks.secret = require('crypto').randomBytes(16).toString('hex'); } catch (e) { config.webhooks.secret = 'w' + Date.now().toString(36); }
    saveConfig();
  }
  // Link privado do mapa: gera um token aleatório 1x (persiste). Só o John tem o link.
  if (!config.mapToken) {
    try { config.mapToken = require('crypto').randomUUID().replace(/-/g, ''); }
    catch (e) { config.mapToken = 'm' + Date.now().toString(36) + Math.round(1e9 * Math.random()).toString(36); }
    saveConfig();
  }
  // Migra a config antiga (só "App Desconectado" pra quem some) pro novo formato de mensagens
  if (config.autoNudgeMissing && !(config.autoMessages && config.autoMessages.missing)) {
    config.autoMessages = { ...(config.autoMessages || {}), missing: { auto: true } };
  }
  // Troca o texto antigo do "vai atrasar" (longo/imperativo) pelo novo, 1x, sem mexer se o John já customizou.
  const WILLLATE_OLD = '⚠️ {PEDIDO} está perto do prazo de entrega — por favor aceite e saia AGORA pra não atrasar! 🛵';
  if (config.willLate && config.willLate.text === WILLLATE_OLD) {
    config.willLate.text = '⚠️ {PEDIDO} está perto do prazo de entrega — 10min para o pedido atrasar';
    saveConfig();
  }
  // Pedido do John 22/12/2026: zap de cobrança também na SEXTA + feriados 25/12 e 01/01. 1x só.
  const wn = config.whatsappNotify || {};
  if (!wn.migrouSexFeriados) {
    const dias = Array.isArray(wn.days) ? wn.days : [];
    config.whatsappNotify = {
      ...wn,
      days: dias.length ? [...new Set([...dias, 5])].sort() : dias,
      extraDates: [...new Set([...(wn.extraDates || []), '2026-12-25', '2027-01-01'])].sort(),
      migrouSexFeriados: true,
    };
    saveConfig();
  }
  // Regra do John 22/12/2026: só cobra no zap quando o PRAZO está perto (≤10min) e ele está
  // parado na loja (≥5min). Esperar 5–10 min juntando pedido é permitido. O "Demora pra sair"
  // (5min fixos, sem olhar prazo) mandava 29 de 54 zaps com prazo folgado → sai do zap.
  if (!(config.whatsappNotify || {}).migrouZapSoPrazo) {
    config.autoMessages = config.autoMessages || {};
    config.autoMessages.depart = { ...(config.autoMessages.depart || {}), whatsapp: false };
    config.willLate = { ...(config.willLate || {}), whatsapp: true };
    config.whatsappNotify = { ...(config.whatsappNotify || {}), migrouZapSoPrazo: true };
    saveConfig();
  }
}

// Junta os padrões fixos (label/ícone/texto) com o que o ADM salvou (texto + auto).
function mergedAutoMessages() {
  const saved = config.autoMessages || {};
  const out = {};
  for (const [type, def] of Object.entries(DEFAULT_AUTO_MESSAGES)) {
    const s = saved[type] || {};
    out[type] = {
      label: def.label,
      icon:  def.icon,
      text:  (typeof s.text === 'string' && s.text.trim()) ? s.text : def.text,
      auto:  !!s.auto,       // manda no chat do Foody
      whatsapp: !!s.whatsapp, // espelha no WhatsApp do entregador (via app Entregas)
    };
  }
  return out;
}

// Texto da mensagem automática pra um tipo de alerta, ou null se não estiver ligada.
function autoMsg(type) {
  const m = mergedAutoMessages()[type];
  return (m && m.auto && m.text) ? m.text : null;
}

// Dispara a mensagem automática pro entregador. Dois canais INDEPENDENTES, cada um com seu flag:
//   - auto     → chat do Foody (sendNudgeMessage)
//   - whatsapp → WhatsApp do entregador (via app Entregas; só se o MASTER também estiver ligado)
// vars (opcional): { pedido, zona, min } → troca {PEDIDO} {ZONA} {MIN} no texto.
function fillMsgVars(text, vars = {}) {
  const ped = (vars.pedido != null && vars.pedido !== '')
    ? String(vars.pedido).split(',').map(x => '#' + String(x).trim().replace(/^#/, '')).join(', ')
    : '';
  return String(text)
    .replace(/\{PEDIDO\}/gi, ped)
    .replace(/\{ZONA\}/gi, vars.zona || '')
    .replace(/\{NOME\}/gi, vars.nome || '')
    .replace(/\{MIN\}/gi, vars.min != null ? String(vars.min) : '')
    .replace(/\s{2,}/g, ' ').replace(/\s+([.,!?])/g, '$1').trim();
}

function maybeAutoMessage(type, courierName, vars = {}) {
  if (!courierName) return;
  const m0 = mergedAutoMessages()[type];
  if (!m0 || !m0.text) return;
  const m = { ...m0, text: fillMsgVars(m0.text, vars) };
  if (m.auto) {
    sendNudgeMessage(courierName, m.text)
      .then(r => {
        appendLog({ type: 'auto_nudge', courierName: r.courierName, msg: m.text, alertType: type });
        console.log(`[AUTO-MSG:${type}] → ${r.courierName}: ${m.text}`);
      })
      .catch(e => console.error(`[AUTO-MSG:${type}]`, e.message));
  }
  if (m.whatsapp) queueCourierWhatsApp(courierName, m0.text, type, vars);
}

// Junta num zap só os pedidos da MESMA saída (John 22/12: 20/12 o Thiberio levou 2 zaps
// no mesmo segundo, o Pedrinho 3 em 13/12 — e cada um gastava 1 do limite do turno).
// Espera 15s agrupando por entregador+tipo e manda "Pedidos #37, #40 precisam sair...".
const WA_BATCH_MS = 15000;
const WILLLATE_ZAP_TEXT = 'Pedido {PEDIDO} está perto do prazo de entrega e precisa sair agora';
const _waBatch = new Map();
function queueCourierWhatsApp(courierName, rawText, type, vars = {}) {
  const k = String(courierName).trim().toLowerCase() + '|' + type;
  let b = _waBatch.get(k);
  if (!b) {
    b = { courierName, rawText, type, vars: { ...vars }, pedidos: [] };
    _waBatch.set(k, b);
    setTimeout(() => {
      _waBatch.delete(k);
      const ped = b.pedidos.join(',');
      // Cobrança: se nos ~15s de agrupar ele JÁ SAIU da loja, não manda (regra de ouro — caso
      // Thiberio 01/01 21:40: zap chegou 6s depois de ele ter saído com os 4 pedidos).
      if (b.type === 'willlate' && courierDepartedStore(b.courierName)) {
        appendLog({ type: 'wa_mirror', courierName: b.courierName, alertType: b.type, pedido: ped, enviado: false, motivo: 'já saiu da loja antes do envio' });
        return;
      }
      let text = fillMsgVars(b.rawText, { ...b.vars, pedido: ped });
      if (b.pedidos.length > 1) text = text.replace(/\b([Oo]) pedido\b/, '$1s pedidos').replace(/\b([Pp])edido\b(?!s)/, '$1edidos').replace(/\bprecisa\b/, 'precisam').replace(/\bestá(?=\s)/, 'estão').replace(/\b(com|levar|entregar) ele\b/, '$1 eles');
      notifyCourierWhatsApp(b.courierName, text, b.type, ped || undefined);
    }, WA_BATCH_MS);
  }
  if (vars.pedido != null && vars.pedido !== '') {
    String(vars.pedido).split(',').map(p => p.trim().replace(/^#/, '')).filter(Boolean)
      .forEach(p => { if (!b.pedidos.includes(p)) b.pedidos.push(p); });
  }
}

// ── Espelho no WhatsApp do entregador ──────────────────────────────────────────
// Não falamos WAHA direto: chamamos a API do app Entregas, que resolve o número pelo
// CADASTRO (fonte única, sempre atualizada) e manda com a lógica dele (9º dígito etc.).
// Gate duplo: whatsappNotify.enabled (master) + o flag do tipo. Dedup por nome+tipo+texto
// (5 min) pra não martelar o mesmo entregador (defesa contra bloqueio do WhatsApp).
const ENTREGAS_URL = (process.env.ENTREGAS_URL || 'https://entregas.varandaspizzaria.com').replace(/\/+$/, '');
const ENTREGAS_TOKEN = process.env.ENTREGAS_TOKEN || '';
const _waDedup = new Map(); // key -> ts
const WA_DEDUP_MS = 5 * 60 * 1000;

// Dias da semana em que o zap vale (0=domingo … 6=sábado). Vazio = todos os dias.
// Usa o dia do TURNO (operationalDate): domingo à noite depois da meia-noite ainda é domingo.
function waDiaLiberado() {
  const dias = (config.whatsappNotify || {}).days;
  if (!Array.isArray(dias) || dias.length === 0) return true;
  const extras = (config.whatsappNotify || {}).extraDates;          // feriados (AAAA-MM-DD)
  if (Array.isArray(extras) && extras.includes(operationalDate())) return true;
  const dow = new Date(operationalDate() + 'T12:00:00Z').getUTCDay();
  return dias.includes(dow);
}

// Anti-enxurrada (zap só funciona se chegar pouco): no máx. 1 zap por pedido e
// no máx. N zaps por entregador no turno (config.whatsappNotify.maxPorTurno, padrão 5; 0 = sem limite).
// Contagem em memória por turno (operationalDate) — zera sozinha no turno seguinte.
const _waTurno = { data: null, porEntregador: new Map(), pedidos: new Set() };
function waTurnoAtual() {
  const d = operationalDate();
  if (_waTurno.data !== d) { _waTurno.data = d; _waTurno.porEntregador.clear(); _waTurno.pedidos.clear(); }
  return _waTurno;
}

function notifyCourierWhatsApp(courierName, text, kind, pedido) {
  if (!(config.whatsappNotify || {}).enabled) return;         // master off
  if (!waDiaLiberado()) return;                                // fora dos dias escolhidos
  if (!courierName || !text) return;
  const turno = waTurnoAtual();
  const nomeKey = String(courierName).trim().toLowerCase();
  const nums = String(pedido == null ? '' : pedido).split(',').map(s => s.trim().replace(/^#/, '')).filter(Boolean);
  if (nums.length && nums.every(n => turno.pedidos.has(n))) return; // esse(s) pedido(s) já levaram zap
  const max = Number.isFinite(+(config.whatsappNotify || {}).maxPorTurno) ? +(config.whatsappNotify || {}).maxPorTurno : 5;
  const jaFoi = turno.porEntregador.get(nomeKey) || 0;
  if (max > 0 && jaFoi >= max) {
    if (jaFoi === max) { turno.porEntregador.set(nomeKey, jaFoi + 1); appendLog({ type: 'wa_mirror', courierName, msg: text, alertType: kind, enviado: false, motivo: `limite de ${max} zaps no turno atingido` }); }
    return;
  }
  if (!ENTREGAS_TOKEN) {
    console.warn('[WA-MIRROR] ENTREGAS_TOKEN não configurado — pulando');
    if (!notifyCourierWhatsApp._avisouSemToken) { notifyCourierWhatsApp._avisouSemToken = true; appendLog({ type: 'wa_mirror', courierName, msg: text, alertType: kind, enviado: false, motivo: 'ENTREGAS_TOKEN não configurado no servidor' }); }
    return;
  }
  const key = `${courierName}|${kind}|${text}`;
  const now = Date.now();
  const last = _waDedup.get(key);
  if (last && now - last < WA_DEDUP_MS) return;               // já mandou isso há pouco
  _waDedup.set(key, now);
  if (_waDedup.size > 500) { for (const [k, ts] of _waDedup) if (now - ts > WA_DEDUP_MS) _waDedup.delete(k); }
  turno.porEntregador.set(nomeKey, jaFoi + 1);
  nums.forEach(n => turno.pedidos.add(n));

  fetch(`${ENTREGAS_URL}/api/entregadores/notificar`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cron-secret': ENTREGAS_TOKEN },
    body: JSON.stringify({ nome: courierName, texto: text }),
  })
    .then(r => r.json().catch(() => ({})))
    .then(j => {
      appendLog({ type: 'wa_mirror', courierName, msg: text, alertType: kind, enviado: !!j.enviado, motivo: j.motivo || null });
      console.log(`[WA-MIRROR:${kind}] ${courierName} → ${j.enviado ? 'enviado' : 'NÃO (' + (j.motivo || j.erro || '?') + ')'}`);
    })
    .catch(e => console.error(`[WA-MIRROR:${kind}]`, e.message));
}

function ensureVapidKeys() {
  if (!config.vapidKeys) {
    config.vapidKeys = webpush.generateVAPIDKeys();
    saveConfig();
    console.log('[INFO] Chaves VAPID geradas.');
  }
  webpush.setVapidDetails(
    'mailto:varandaspizzaria.mcz@gmail.com',
    config.vapidKeys.publicKey,
    config.vapidKeys.privateKey
  );
}

function saveConfig() {
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2)); }
  catch (e) { console.error('[WRITE-FAIL saveConfig]', CONFIG_FILE, e.message); }
}

loadConfig();
ensureVapidKeys();

// ── Push subscriptions ────────────────────────────────────────────────────────

const SUBS_FILE = path.join(LOGS_DIR, 'push-subscriptions.json');
let pushSubscriptions = [];

function loadSubscriptions() {
  try { pushSubscriptions = JSON.parse(fs.readFileSync(SUBS_FILE, 'utf8')); } catch (e) {}
}

function saveSubscriptions() {
  try { fs.writeFileSync(SUBS_FILE, JSON.stringify(pushSubscriptions, null, 2)); } catch (e) {}
}

async function sendPush(payload) {
  if (!pushSubscriptions.length) return;
  const dead = new Set();
  await Promise.all(pushSubscriptions.map((sub, i) =>
    webpush.sendNotification(sub, JSON.stringify(payload)).catch(() => dead.add(i))
  ));
  if (dead.size) {
    pushSubscriptions = pushSubscriptions.filter((_, i) => !dead.has(i));
    saveSubscriptions();
  }
}

loadSubscriptions();

// ── Registro de visitantes (IP, dispositivo, SO, navegador) ──────────────────

const VISITS_FILE = path.join(LOGS_DIR, 'visits.json');
let visits = [];

function loadVisits() {
  try { visits = JSON.parse(fs.readFileSync(VISITS_FILE, 'utf8')); } catch (e) {}
}
function saveVisits() {
  try { fs.writeFileSync(VISITS_FILE, JSON.stringify(visits, null, 2)); } catch (e) {}
}
loadVisits();

function parseUserAgent(ua) {
  ua = ua || '';
  let os = 'Desconhecido';
  if (/windows nt 10/i.test(ua))            os = 'Windows 10/11';
  else if (/windows nt 6\.3/i.test(ua))     os = 'Windows 8.1';
  else if (/windows nt 6\.1/i.test(ua))     os = 'Windows 7';
  else if (/windows/i.test(ua))             os = 'Windows';
  else if (/android\s([\d.]+)/i.test(ua))   os = `Android ${RegExp.$1}`;
  else if (/iphone os ([\d_]+)/i.test(ua))  os = `iOS ${RegExp.$1.replace(/_/g, '.')}`;
  else if (/ipad.*os ([\d_]+)/i.test(ua))   os = `iPadOS ${RegExp.$1.replace(/_/g, '.')}`;
  else if (/mac os x ([\d_]+)/i.test(ua))   os = `macOS ${RegExp.$1.replace(/_/g, '.')}`;
  else if (/linux/i.test(ua))               os = 'Linux';

  let browser = 'Desconhecido';
  if (/edg\//i.test(ua))                              browser = 'Edge';
  else if (/opr\//i.test(ua))                         browser = 'Opera';
  else if (/chrome\//i.test(ua) && !/edg\/|opr\//i.test(ua)) browser = 'Chrome';
  else if (/firefox\//i.test(ua))                     browser = 'Firefox';
  else if (/safari\//i.test(ua) && !/chrome\//i.test(ua))    browser = 'Safari';

  const isTablet = /ipad|tablet/i.test(ua);
  const isMobile = !isTablet && /mobi|android|iphone|ipod/i.test(ua);

  // Modelo só costuma aparecer em Android (ex: "; SM-G991B Build/"). iOS não expõe modelo por privacidade.
  let model = null;
  const m = ua.match(/;\s*([A-Za-z0-9\- ]+)\sBuild\//);
  if (m) model = m[1].trim();

  return {
    os, browser, model,
    deviceType: isTablet ? 'tablet' : isMobile ? 'celular' : 'computador',
  };
}

// ── Logs ──────────────────────────────────────────────────────────────────────

function operationalDate() {
  const now = new Date();
  // Turno encerra às 05:00 BRT = 08:00 UTC. Usa UTC puro para evitar bug de fuso.
  if (now.getUTCHours() < 8) now.setUTCDate(now.getUTCDate() - 1);
  return now.toISOString().slice(0, 10);
}

// Timestamp (ms) de quando o turno atual começou (05:00 BRT / 08:00 UTC).
// Usado pra ignorar entregas de turnos passados ao calcular "desde quando descansando".
function operationalDayStartMs() {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 8, 0, 0, 0));
  if (now.getUTCHours() < 8) start.setUTCDate(start.getUTCDate() - 1);
  return start.getTime();
}

// Madrugada = entre 00:00 e 05:00 BRT (03:00–08:00 UTC), quando a loja já fechou
// mas o turno operacional ainda não virou. É a janela em que faz sentido detectar
// "acabaram as entregas" — durante o dia um lull momentâneo não deve contar.
function isLateNightBRT() {
  const h = new Date().getUTCHours();
  return h >= 3 && h < 8;
}

// Fim de expediente? Loja fechada (ou madrugada, se não sei o horário) E sem pedido pronto
// esperando na fila. Nessa janela, quem desconecta está indo embora — não é sumiço a cobrar.
// Usado pra NÃO mandar auto-mensagem "App Desconectado" pra quem some no fim do turno.
function isShiftEnding() {
  const storeOpen   = isStoreOpenNowBRT();
  const storeClosed = storeOpen === false || (storeOpen === null && isLateNightBRT());
  return storeClosed && readyOrdersCount === 0;
}

// ── Loja aberta/fechada (CardápioWeb) ──────────────────────────────────────────
// Fonte de verdade do horário: GET /api/partner/v1/merchant → opening_hours + custom_dates.
// Rate limit 5/min, então busco e faço cache (renova a cada 30min).
const CW_API_KEY     = process.env.CW_API_KEY     || '9kyY4VvYq39YQ1u9QRK4rudY8wJNEWt5ckMfhQzg';
const CW_PARTNER_KEY = process.env.CW_PARTNER_KEY || '12418';

// ── Relay Cloudflare pro CardápioWeb ────────────────────────────────────────────
// A VPS (IP de datacenter) é bloqueada pelo Cloudflare do cardapioweb.com → 403 em TODA
// chamada ao integracao.cardapioweb.com (merchant/horário E pedidos pendentes). Isso quebrava
// o fim de expediente: temPedidoPendenteCW() tomava 403 → fail-safe retornava "tem pedido" →
// a msg de fim de expediente e o auto-shift nunca disparavam. Fix: rotear pelo relay (Worker
// em IP limpo do Cloudflare). Ver skill /cloudflare-relay. Sem as envs, chama direto (fallback).
const CW_RELAY_URL = (process.env.OXEMENU_RELAY_URL || 'https://relay-cardapioweb.lolsandlols.workers.dev').trim();
const CW_RELAY_KEY = (process.env.OXEMENU_RELAY_KEY || 'd3fc764422dc993c4a4dd1abc6f445e1efcf9845f2eb3aa6').trim();
const CW_HOST_RE   = /:\/\/[^/]*cardapioweb\.com(?::\d+)?(?:\/|$)/i;

// fetch que, pra URLs do cardapioweb.com, sai pelo relay (burla o 403 do Cloudflare na VPS).
function cwFetch(url, opts = {}) {
  if (CW_RELAY_URL && CW_RELAY_KEY && CW_HOST_RE.test(url)) {
    const headers = { ...(opts.headers || {}), 'X-Relay-Key': CW_RELAY_KEY, 'X-Relay-Target': url };
    return fetch(CW_RELAY_URL, { ...opts, headers });
  }
  return fetch(url, opts);
}

let merchantCache = null;
let merchantFetchedAt = 0;

async function refreshMerchant() {
  if (Date.now() - merchantFetchedAt < 30 * 60 * 1000 && merchantCache) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const r = await cwFetch('https://integracao.cardapioweb.com/api/partner/v1/merchant', {
      headers: { 'X-API-KEY': CW_API_KEY, 'X-PARTNER-KEY': CW_PARTNER_KEY, 'Accept': 'application/json' },
      signal: controller.signal,
    });
    const j = await r.json();
    if (j && j.opening_hours) { merchantCache = j; merchantFetchedAt = Date.now(); }
  } catch (e) { console.error('[MERCHANT]', e.message); }
  finally { clearTimeout(timer); }
}

// Loja aberta agora? true/false, ou null se não sei (sem cache). Horário em BRT (UTC-3).
function isStoreOpenNowBRT() {
  const oh = merchantCache && merchantCache.opening_hours;
  if (!oh) return null;
  const now = new Date(Date.now() - 3 * 3600 * 1000); // desloca pra BRT e leio em UTC
  const y = now.getUTCFullYear(), mo = String(now.getUTCMonth() + 1).padStart(2, '0'), d = String(now.getUTCDate()).padStart(2, '0');
  const dateKey = `${y}-${mo}-${d}`;
  const wd = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'][now.getUTCDay()];
  let intervals = (oh.custom_dates && oh.custom_dates[dateKey]) ? (oh.custom_dates[dateKey].intervals || []) : (oh[wd] || []);
  const hm = now.getUTCHours() * 60 + now.getUTCMinutes();
  return intervals.some(([a, b]) => {
    const [ah, am] = a.split(':').map(Number), [bh, bm] = b.split(':').map(Number);
    return hm >= ah * 60 + am && hm <= bh * 60 + bm;
  });
}

// ── Permanência no mesmo local ─────────────────────────────────────────────────
const STATIONARY_MS    = 10 * 60 * 1000; // parado por +10min
const MOVE_THRESHOLD_M = 80;             // moveu se saiu >80m do ponto (tolera jitter de GPS)
const STORE_RADIUS_M   = 150;            // dentro disso = na loja → parado ali é normal, não alerta
const RETURN_RADIUS_M  = 2000;           // "voltou" = entrou nesse raio da loja (tempo de retorno, pedido do John 15/11)

function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000, toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Coordenada fixa da pizzaria (fallback). A API do CardápioWeb (merchant.address) é a fonte
// preferida, mas se o servidor não conseguir buscá-la (timeout/bloqueio Cloudflare na VPS),
// merchantCache fica null e a trava "na loja = não alerta" morria → alerta falso "demorando pra
// retornar" com o cara parado na porta da loja. Com o fallback, o raio da loja funciona sempre.
const STORE_FALLBACK = { lat: -9.534051095535943, lng: -35.779560861833104 };
function storeCoords() {
  const a = merchantCache && merchantCache.address;
  if (a) {
    const lat = parseFloat(a.latitude), lng = parseFloat(a.longitude);
    if (isFinite(lat) && isFinite(lng)) return { lat, lng };
  }
  return STORE_FALLBACK;
}

// Esse ponto está NA PIZZARIA? (dentro do raio da loja). Parado aqui é NORMAL — entregador
// esperando o próximo pedido, não é "parada/gargalo". Usado pra NÃO alertar e pra LIMPAR os
// pontos de permanência / relatórios da loja (inflava as estatísticas de "parado"). storeCoords()
// nunca é null (tem fallback), então vale sempre.
function isAtStore(lat, lng) {
  if (typeof lat !== 'number' || typeof lng !== 'number') return false;
  const sc = storeCoords();
  return haversineM(lat, lng, sc.lat, sc.lng) < STORE_RADIUS_M;
}

// ── Cerca virtual (geofence) ───────────────────────────────────────────────────
// Ponto dentro do polígono? Ray casting. poly = [[lat,lng], ...]. (x=lng, y=lat)
function pointInPolygon(lat, lng, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const yi = poly[i][0], xi = poly[i][1];
    const yj = poly[j][0], xj = poly[j][1];
    const intersect = ((yi > lat) !== (yj > lat)) &&
      (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

// Quais zonas contêm esse ponto (retorna as chaves id/name)
function zonesContaining(lat, lng) {
  const out = [];
  for (const z of (config.zones || [])) {
    if (z.polygon && z.polygon.length >= 3 && pointInPolygon(lat, lng, z.polygon)) out.push(z.id || z.name);
  }
  return out;
}

let lastWriteError = null; // último erro de gravação em logs/ (pra diagnóstico)

function appendLog(entry) {
  const date = operationalDate();
  const file = path.join(LOGS_DIR, `${date}.json`);
  let logs = [];
  try { logs = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
  logs.push({ timestamp: new Date().toISOString(), ...entry });
  try {
    fs.writeFileSync(file, JSON.stringify(logs, null, 2));
  } catch (e) {
    lastWriteError = { at: new Date().toISOString(), op: 'appendLog', file, msg: e.message };
    console.error('[WRITE-FAIL appendLog]', file, e.message);
  }
}

// ── Foody API ─────────────────────────────────────────────────────────────────

function foodyHeaders() {
  return {
    'accept': '*/*',
    'accept-language': 'pt-BR,pt;q=0.9',
    'cache-control': 'no-cache',
    'pragma': 'no-cache',
    'referer': 'https://app.foodydelivery.com/u/0/home',
    'x-requested-with': 'XMLHttpRequest',
    'authuser': '0', // obrigatório pra API v2 (chat/conversas) — sem ele dá 400
    'cookie': config.cookie,
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
  };
}

async function foodyFetch(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(`${url}?_=${Date.now()}`, {
      headers: foodyHeaders(),
      signal: controller.signal,
    });
    const text = await r.text();
    if (!r.ok) {
      const err = new Error(`HTTP ${r.status}`);
      err.status = r.status;
      throw err;
    }
    try {
      return JSON.parse(text);
    } catch (e) {
      // Corpo não-JSON com 200 = provável página de login (cookie caiu).
      const err = new Error('resposta não-JSON do Foody');
      err.status = r.status;
      err.nonJson = true;
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
}

// ── Fonte da verdade dos pedidos: CardápioWeb (OXE MENU) ─────────────────────────
// O monitor só enxerga o Foody; pedido ainda "em preparo" na cozinha nem chegou no
// Foody. Pra saber se o expediente REALMENTE acabou, consulta o CardápioWeb.
const CW_BASE = 'https://integracao.cardapioweb.com'; // CW_API_KEY/CW_PARTNER_KEY já declarados acima
const CW_DONE = new Set(['delivered', 'closed', 'canceled', 'canceling']);
let _cwPendenteCache = { ts: 0, val: null };
// Há pedido pendente (recente, não finalizado) no CardápioWeb? Cache de 2min (não martela a API).
// FAIL-SAFE: erro/indisponível → retorna TRUE (na dúvida, NÃO deixa desligar ninguém).
async function temPedidoPendenteCW() {
  if (_cwPendenteCache.val !== null && Date.now() - _cwPendenteCache.ts < 120000) return _cwPendenteCache.val;
  const since = new Date(Date.now() - 3 * 3600 * 1000).toISOString(); // últimas 3h (ignora pedido velho travado)
  try {
    const r = await cwFetch(`${CW_BASE}/api/partner/v1/orders?updated_since=${encodeURIComponent(since)}`, {
      headers: { 'X-API-KEY': CW_API_KEY, 'X-PARTNER-KEY': CW_PARTNER_KEY, 'accept': 'application/json' },
    });
    if (!r.ok) throw new Error('CW ' + r.status);
    const data = await r.json();
    const lista = Array.isArray(data) ? data : (data.orders || data.data || []);
    const pend = lista.filter(o => !CW_DONE.has(String(o.status || o.order_status || '').toLowerCase())).length;
    console.log(`[CW] pedidos pendentes (ult. 3h, nao finalizados): ${pend}`);
    _cwPendenteCache = { ts: Date.now(), val: pend > 0 };
    return pend > 0;
  } catch (e) {
    console.warn('[CW] consulta falhou -> fail-safe (assume pendente, nao desliga):', e.message);
    _cwPendenteCache = { ts: Date.now(), val: true };
    return true;
  }
}

// ── PEDIDOS NO MAPA (30/11/2026) ───────────────────────────────────────────────
// O Foody (listbycourier) NÃO traz endereço/coordenada do pedido. O CardápioWeb traz
// (delivery_address.latitude/longitude) e o nº do pedido no Foody == display_id do CW.
// Volume CONTIDO (CW já bloqueou o IP uma vez — ver CLAUDE.md global):
//   - só roda quando alguém está com o MAPA aberto (chamado pela rota /api/map-orders);
//   - lista do CW no máx 1x a cada 90s, e SÓ se tiver pedido do Foody sem coordenada;
//   - detalhe de cada pedido buscado 1 vez só (cache por id do CW), no máx 6 por rodada.
let lastFoodyOrders = null;                 // último listbycourier do poll (sem chamada extra ao Foody)
const cwGeoById   = new Map();              // cwId -> { num, lat, lng, bairro, endereco, createdMs } | { miss: true }
const cwNumGaveUp = new Map();              // nº do Foody sem par no CW -> ts (não insiste por 10min)
let cwGeoListTs = 0, cwGeoBusy = false;
const CW_GEO_LIST_MS = 90 * 1000;
const CW_GEO_MAX_DETAILS = 6;
const CW_GEO_KEEP_MS = 14 * 3600 * 1000;   // display_id reinicia todo dia → só vale o pedido recente

function foodyMapOrders() {
  const out = [];
  if (!lastFoodyOrders) return out;
  for (const co of (lastFoodyOrders.ordersByCourier || [])) {
    for (const o of (co.orders || [])) out.push({ o, courier: (co.courierName || '').trim() || null });
  }
  for (const o of (lastFoodyOrders.pendingOrdersByCompany || [])) out.push({ o, courier: null });
  // O listbycourier ainda devolve pedido já ENTREGUE/cancelado (até de dias anteriores) → fora do mapa
  const FIM = new Set(['delivered', 'canceled', 'cancelled', 'finished', 'closed']);
  return out.filter(x => orderNumberOf(x.o) != null && !FIM.has(String(x.o.status || '').toLowerCase()));
}

// nº do pedido -> geo mais recente no cache (display_id repete entre dias)
function cwGeoForNum(num) {
  let best = null;
  const now = Date.now();
  for (const g of cwGeoById.values()) {
    if (g.miss || g.num !== String(num)) continue;
    if (now - g.createdMs > CW_GEO_KEEP_MS) continue;
    if (!best || g.createdMs > best.createdMs) best = g;
  }
  return best;
}

let cwGeoBusySince = 0, cwGeoLastErr = null;

// ── VELOCIDADE do entregador (27/12/2026, pedido do John) ─────────────────────────
// Média nos últimos ~60s, a partir das posições que o poll JÁ recebe (zero chamada extra).
// Amostras ficam fora do courierMap pra não irem no stream (só o número vai).
const speedSamples = new Map(); // id -> [[ts, lat, lng], ...]
function updateSpeed(id, cs, now) {
  let s = speedSamples.get(id);
  if (!s) { s = []; speedSamples.set(id, s); }
  const last = s[s.length - 1];
  if (!last || last[1] !== cs.lat || last[2] !== cs.lng) s.push([now, cs.lat, cs.lng]);
  while (s.length > 1 && now - s[0][0] > 60000) s.shift();
  const o = s[0], dt = (now - o[0]) / 1000;
  if (dt < 15) return; // pouca janela → mantém o último valor
  const kmh = Math.round(haversineM(o[1], o[2], cs.lat, cs.lng) / dt * 3.6);
  cs.speedKmh = kmh > 140 ? null : kmh; // salto de GPS não vira velocidade
  cs.speedAt = now;
}
async function refreshOrderGeo() {
  // 27/12: o mapa ficou o turno inteiro "sem coordenada" — uma chamada ao CW travada (sem
  // timeout) deixava cwGeoBusy=true pra sempre. Agora toda chamada tem timeout e, por garantia,
  // a trava se solta sozinha depois de 2 min.
  if (cwGeoBusy && Date.now() - cwGeoBusySince < 120000) return;
  const now = Date.now();
  const faltam = foodyMapOrders()
    .map(x => String(orderNumberOf(x.o)))
    .filter(n => !cwGeoForNum(n) && !(cwNumGaveUp.has(n) && now - cwNumGaveUp.get(n) < 10 * 60000));
  if (!faltam.length || now - cwGeoListTs < CW_GEO_LIST_MS) return;
  cwGeoBusy = true; cwGeoBusySince = now; cwGeoListTs = now;
  try {
    const since = new Date(now - 8 * 3600 * 1000).toISOString();
    const r = await cwFetch(`${CW_BASE}/api/partner/v1/orders?updated_since=${encodeURIComponent(since)}`, {
      headers: { 'X-API-KEY': CW_API_KEY, 'X-PARTNER-KEY': CW_PARTNER_KEY, 'accept': 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error('CW lista ' + r.status);
    const data = await r.json();
    const lista = (Array.isArray(data) ? data : (data.orders || data.data || []))
      // falha numa chamada NÃO marca o pedido pra sempre: tenta de novo depois de 3 min
      .filter(o => String(o.order_type || '').toLowerCase() === 'delivery'
        && (!cwGeoById.has(o.id) || (cwGeoById.get(o.id).miss && now - (cwGeoById.get(o.id).ts || 0) > 3 * 60000))
        && !CW_DONE.has(String(o.status || '').toLowerCase())) // finalizado/cancelado não vai pro mapa
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))); // mais novos primeiro
    for (const o of lista.slice(0, CW_GEO_MAX_DETAILS)) {
      try {
        const rd = await cwFetch(`${CW_BASE}/api/partner/v1/orders/${o.id}`, {
          headers: { 'X-API-KEY': CW_API_KEY, 'X-PARTNER-KEY': CW_PARTNER_KEY, 'accept': 'application/json' },
          signal: AbortSignal.timeout(15000),
        });
        if (!rd.ok) { cwGeoById.set(o.id, { miss: true, ts: now }); continue; }
        const d = await rd.json();
        const a = d.delivery_address || {};
        const lat = parseFloat(a.latitude), lng = parseFloat(a.longitude);
        cwGeoById.set(o.id, {
          num: String(d.display_id),
          lat: Number.isFinite(lat) ? lat : null,
          lng: Number.isFinite(lng) ? lng : null,
          bairro: a.neighborhood || '',
          endereco: [a.street, a.number].filter(Boolean).join(', '),
          cliente: String((d.customer || {}).name || '').trim().split(/\s+/)[0].toLowerCase(),
          createdMs: Date.parse(d.created_at) || now,
        });
      } catch (e) { cwGeoById.set(o.id, { miss: true, ts: now }); }
    }
    // Pedido do Foody que continua sem par depois de varrer tudo → para de insistir por 10min
    if (lista.length <= CW_GEO_MAX_DETAILS) {
      for (const n of faltam) if (!cwGeoForNum(n)) cwNumGaveUp.set(n, now);
    }
    // limpa cache velho
    for (const [id, g] of cwGeoById) if (!g.miss && now - g.createdMs > 2 * CW_GEO_KEEP_MS) cwGeoById.delete(id);
    console.log(`[MAPA-PEDIDOS] coords no cache: ${[...cwGeoById.values()].filter(g => !g.miss).length}`);
    cwGeoLastErr = null;
  } catch (e) {
    cwGeoLastErr = { ts: now, msg: e.message };
    console.warn('[MAPA-PEDIDOS] CW falhou:', e.message);
  } finally {
    cwGeoBusy = false;
  }
}

// ── GAMI NO MAPA (27/12/2026) ──────────────────────────────────────────────────────
// Corridas do Gami (motoboy terceirizado) em andamento: motoboy, status e as paradas (destino
// com lat/lng e nº do pedido em id_externo). O Gami NÃO manda a posição ao vivo do motoboy
// nessa lista (precisa de HAR da tela de acompanhamento do Gami pra isso).
// Cookie da sessão: lido da data table do n8n (o n8n mantém fresco — mesmo esquema do hub).
// A chave do n8n vem SÓ da env N8N_API_KEY (este repo é PÚBLICO: não colocar chave no código).
// Volume: 1 chamada a cada 60s, e só com o mapa aberto (o painel do Gami bate a cada 10s).
// Erro (sessão caída etc.) → pausa 5 min, não insiste e não renova sessão (isso é do n8n/hub).
const N8N_BASE = (process.env.N8N_BASE_URL || 'https://varandas-pizzaria-n8n.86ltfv.easypanel.host').trim();
const N8N_API_KEY = (process.env.N8N_API_KEY || '').trim();
const GAMI_COOKIE_TABLE = (process.env.GAMI_COOKIE_DATATABLE_ID || 'YkjvBCI1sW9SgZ4Q').trim();
const GAMI_LIST_MS = 60 * 1000;
const gamiState = { ts: 0, runs: [], err: null, busy: false, cookie: null, cookieTs: 0, pauseUntil: 0 };

async function gamiCookie() {
  if (gamiState.cookie && Date.now() - gamiState.cookieTs < 5 * 60000) return gamiState.cookie;
  const r = await fetch(`${N8N_BASE}/api/v1/data-tables/${GAMI_COOKIE_TABLE}/rows`, {
    headers: { 'X-N8N-API-KEY': N8N_API_KEY, accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error('n8n ' + r.status);
  const c = (((await r.json()) || {}).data || [])[0]?.Cookie;
  if (!c) throw new Error('n8n sem cookie do Gami');
  gamiState.cookie = c; gamiState.cookieTs = Date.now();
  return c;
}

function gamiNome(s) { // "Anderson Rafael Dos Santos Silva 355" -> "Anderson Rafael"
  const p = String(s || '').replace(/\s+\d+\s*$/, '').trim().split(/\s+/).filter(Boolean);
  const out = p.slice(0, 1);
  for (const w of p.slice(1)) { out.push(w); if (!/^(d[aeo]s?|e)$/i.test(w)) break; } // "Thiago Da Silva", não "Thiago Da"
  return out.join(' ');
}

async function refreshGami() {
  const now = Date.now();
  if (!N8N_API_KEY) { gamiState.err = 'falta configurar N8N_API_KEY no Easypanel'; return; }
  if (gamiState.busy || now - gamiState.ts < GAMI_LIST_MS || now < gamiState.pauseUntil) return;
  gamiState.busy = true; gamiState.ts = now;
  try {
    const cookie = await gamiCookie();
    const r = await fetch('https://app.gamidelivery.com.br/solicitacao/listaPedidos?nova_integracao=true', {
      headers: {
        Accept: '*/*', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookie,
        Referer: 'https://app.gamidelivery.com.br/solicitacao/gestaoPedido',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (r.status === 401 || r.status === 403) throw new Error('sessão do Gami expirada');
    let d; try { d = JSON.parse(await r.text()); } catch (_) { throw new Error('sessão do Gami expirada (veio página de login)'); }
    gamiState.runs = (Array.isArray(d.response) ? d.response : [])
      .filter(s => !['F', 'C'].includes(String(s.status))) // F = entregue, C = cancelada
      .map(s => ({
        id: String(s.id), status: String(s.status || ''), statusTxt: s.status_formatado || '',
        motoboy: gamiNome(s.entregador) || null, criado: s.data_hora || null,
        paradas: (s.paradas || []).map(p => {
          const lat = parseFloat(p.lat), lng = parseFloat(p.lng);
          const num = (String(p.id_externo || '').match(/\d+/) || [])[0] || null;
          return { num, ordem: +p.parada_ordem || 0, bairro: p.bairro || '', entregue: p.status_parada === 'S',
                   lat: Number.isFinite(lat) ? lat : null, lng: Number.isFinite(lng) ? lng : null };
        }).sort((a, b) => a.ordem - b.ordem),
      }));
    gamiState.err = null;
  } catch (e) {
    gamiState.err = e.message; gamiState.pauseUntil = now + 5 * 60000; gamiState.cookieTs = 0;
    console.warn('[MAPA-GAMI]', e.message);
  } finally {
    gamiState.busy = false;
  }
}

// Erro que indica sessão/cookie inválido de verdade (vs. instabilidade momentânea).
function isAuthError(e) {
  return !!e && (e.status === 401 || e.status === 403 || (e.nonJson && e.status === 200));
}

// POST no Foody (chat/ações). Usa a mesma sessão (cookie SESSION) do foodyFetch.
async function foodyPost(url, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { ...foodyHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  } finally {
    clearTimeout(timer);
  }
}

// POST form-urlencoded no Foody (a config de despacho usa esse formato, não JSON).
async function foodyPostForm(url, formObj) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const body = Object.entries(formObj)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    const r = await fetch(url, {
      method: 'POST',
      headers: { ...foodyHeaders(), 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`);
    try { return text ? JSON.parse(text) : {}; } catch (e) { return {}; }
  } finally {
    clearTimeout(timer);
  }
}

// Lista as conexões de entregador (id Foody + status connected/inactive). Array ou {couriers:[]}.
async function listCourierConnections() {
  const r = await foodyFetch('https://app.foodydelivery.com/api/v2/courier/list-courier-connections');
  return Array.isArray(r) ? r : (r.couriers || r.courierConnections || []);
}

// Acha a conexão do entregador pelo nome (match tolerante, igual ao do chat).
async function findCourierConnection(name) {
  const norm = s => (s || '').trim().toLowerCase();
  const arr = await listCourierConnections();
  return arr.find(c => norm(c.courierName) === norm(name))
    || arr.find(c => norm(c.courierName).startsWith(norm(name)) || norm(name).startsWith(norm(c.courierName)))
    || null;
}

// Alterna a conexão do entregador (connected ⇄ inactive). Toggle CEGO — sempre cheque o
// status antes de chamar, senão dobra e volta.
async function toggleCourier(id) {
  return foodyPost(`https://app.foodydelivery.com/api/v2/courier/toggle/${id}`, {});
}

// ── Fila de entregadores do Foody ("Fila de Entregadores" do painel) ─────────
// Usada SÓ pra ordenar os cards de "Disponível" na mesma ordem da fila do Foody.
// Busca a cada 20s, fora do poll principal (não soma carga no ciclo de 1–10s → menos 429).
// Formato do Foody não confirmado ainda (ver /api/fila-debug): parse tolerante. Se não der
// pra ler, a fila fica vazia e o painel cai no fallback (quem está disponível há mais tempo).
const QUEUE_REFRESH_MS = 20000;
let courierQueue = [];      // [{ name, at }] na ordem da fila
let queueFetchedAt = 0;
let queueFetching = false;

function parseCourierQueue(cc) {
  let arr = cc && cc.couriersForDespatching;
  if (arr && !Array.isArray(arr)) arr = arr.couriers || arr.queue || arr.items || Object.values(arr);
  if (!Array.isArray(arr)) return [];
  const out = arr.map((e, i) => {
    if (!e || typeof e !== 'object') return null;
    const name = e.courierName || e.name || (e.courier && (e.courier.name || e.courier.courierName)) || null;
    if (!name) return null;
    // "Entrou na fila em": pega o 1º campo que pareça data (nome varia; ex. queueDate/enteredAt)
    let at = null;
    for (const [k, v] of Object.entries(e)) {
      if (!/date|time|since|queue|enter|entr/i.test(k) || v == null || typeof v === 'boolean') continue;
      const t = typeof v === 'number' ? v : Date.parse(v);
      if (Number.isFinite(t) && t > 1e12) { at = t; break; }
    }
    return { name: String(name).trim(), at, idx: i };
  }).filter(Boolean);
  // Com horário de entrada → ordena por ele; senão mantém a ordem que o Foody mandou.
  if (out.length && out.every(q => q.at != null)) out.sort((a, b) => a.at - b.at || a.idx - b.idx);
  return out.map(({ name, at }) => ({ name, at }));
}

async function refreshCourierQueue() {
  if (queueFetching || Date.now() - queueFetchedAt < QUEUE_REFRESH_MS) return;
  queueFetching = true;
  queueFetchedAt = Date.now();
  try {
    const cc = await foodyFetch('https://app.foodydelivery.com/api/home-data/company-connections');
    courierQueue = parseCourierQueue(cc);
  } catch (e) {
    console.error('[FILA]', e.message); // mantém a última fila boa
  } finally {
    queueFetching = false;
  }
}

// ── Estado do monitor ─────────────────────────────────────────────────────────

const courierMap = new Map();
let activeAlerts    = [];
let readyOrdersCount = 0;

// Delay pra um pedido "pronto" contar como "esperando": o sistema leva ~10s pra
// despachar pra alguém, e o monitor (poll ~1s) é mais rápido que o Foody. Sem isso,
// dispara "tem pedido esperando" no instante que a pizza fica pronta (falso alarme).
const READY_DELAY_MS = 10000;
const readyOrderSince = new Map(); // uid do pedido pronto -> quando apareceu pronto

// Alertas de demora do entregador com o pedido já na mão:
//  - status 'dispatched' (recebeu, não aceitou) por +5min
//  - status 'accepted'   (aceitou, não saiu)    por +5min
const ACCEPT_DELAY_MS = 5 * 60 * 1000;
const orderStageSince = new Map(); // uid -> { status, since, alerted, courier, num }
// Marcos de tempo de CADA pedido, pra medir SEMPRE (não só quando estoura o limite) os tempos que
// o John quer no relatório: "tempo pra aceite" (dispatched→accepted) e "tempo aceite→saída"
// (accepted→saiu da loja). Gravados em order_timing nos logs do dia. (feature 15/11/2026)
const orderMarks = new Map(); // uid -> { courier, num, dispatchedAt, acceptedAt, acceptLogged, departLogged }
const willlateAlertedOrders = new Set(); // uid dos pedidos que já receberam o aviso "vai atrasar" (1x por pedido)
const orderHolder = new Map();      // uid -> { courier, num, ts } — quem estava com o pedido (pra detectar reatribuição)
const REASSIGN_TTL = 45 * 60 * 1000;
// Atribuição de pedido → entregador (manual x automático). O Foody não traz flag "manual"; o único
// candidato é o campo `despatchMode` de cada pedido, cujos valores nunca foram capturados.
const assignmentSeen   = new Map(); // uid -> courierName (último entregador visto com o pedido)
const despatchModeSeen = new Set(); // valores de despatchMode já dumpados (amostra 1x cada)
let lastSnapshotAt = 0;              // última vez que gravei um snapshot da operação (gargalo)
let lastUpdated      = null;
let sessionOk        = false;
let pollRunning      = false;
let hasLoggedStart   = false;
let currentOpDate    = operationalDate();
let shiftIdle         = false; // true quando não há mais pedido pronto/em rota e ninguém ativo (encerrado)
let shiftClosing      = false; // true quando a loja fechou e não há mais nada pra distribuir (encerrando)
let shiftEndAlertedDate = null; // opDate em que já disparei o ALERTA "Expediente encerrado" (1x por turno)
let shiftEndMsgSentDate  = null; // opDate em que já MANDEI a msg pros entregadores (flag separada do alerta:
                                 // assim, ligar o toggle DEPOIS do encerramento ainda dispara na volta seguinte)
let turnoMovimentoDate = null;   // opDate em que o turno TEVE movimento (loja aberta / pedido pronto / em rota).
                                 // Sem isso, entregador que ficou conectado pela virada das 05:00 fazia o turno
                                 // NOVO parecer "com expediente" e o aviso de encerrado saía às 05:00 (11/12).
const conectadosNaVirada = new Set(); // nomes que já estavam online quando o turno virou (não é "conectou" de verdade)

let lastCookieAlertAt = 0;
let consecutiveFailures = 0;

const STATE_FILE = path.join(LOGS_DIR, 'state.json');

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      opDate:          currentOpDate,
      couriers:        [...courierMap.entries()],
      activeAlerts,
      readyOrdersCount,
      shiftIdle,
      shiftClosing,
      shiftEndAlertedDate,
      shiftEndMsgSentDate,
      turnoMovimentoDate,
      savedAt:         Date.now(),
    }));
  } catch (e) { console.error('[WRITE-FAIL saveState]', STATE_FILE, e.message); }
}

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw.opDate !== operationalDate()) {
      // Turno diferente — zera geral, não carrega nada do dia anterior.
      return;
    }
    for (const [id, cs] of raw.couriers) courierMap.set(id, cs);
    activeAlerts     = raw.activeAlerts     || [];
    readyOrdersCount = raw.readyOrdersCount || 0;
    shiftIdle        = !!raw.shiftIdle;    // não re-dispara "Expediente encerrado" a cada restart
    shiftClosing     = !!raw.shiftClosing;
    shiftEndAlertedDate = raw.shiftEndAlertedDate || null;
    shiftEndMsgSentDate = raw.shiftEndMsgSentDate || null;
    turnoMovimentoDate  = raw.turnoMovimentoDate  || null;
    // Restart depois que o turno já encerrou (alerta já disparou hoje) NÃO deve re-mandar a msg
    // pros entregadores do nada — seed a flag pra considerar o turno "já tratado". (evita blast ao
    // subir deploy na madrugada). A rescue de "liguei o toggle depois" segue valendo sem restart.
    if (!shiftEndMsgSentDate && shiftEndAlertedDate === operationalDate()) shiftEndMsgSentDate = shiftEndAlertedDate;
    // Limpa duplicatas de "Expediente encerrado" (bug antigo de restart) — mantém só a mais nova
    const shiftEnds = activeAlerts.filter(a => a.type === 'shiftEnd');
    if (shiftEnds.length > 1) {
      const keep = shiftEnds[0]; // activeAlerts é mais-novo-primeiro
      activeAlerts = activeAlerts.filter(a => a.type !== 'shiftEnd' || a === keep);
    }
    if (shiftEnds.length > 0 && !shiftEndAlertedDate) shiftEndAlertedDate = operationalDate();
    console.log(`[INFO] Estado restaurado: ${courierMap.size} entregadores, ${activeAlerts.length} alertas.`);
  } catch (e) {}
}

// Guarda quando cada entregador apareceu pela primeira vez hoje
const courierOnlineSince = new Map(); // nome → timestamp
// Quando cada entregador saiu do mapa (pra registrar "reconectou" no histórico). Só em memória:
// após restart fica vazio, então ninguém gera "reconectou" falso ao reaparecer.
const courierLastDrop = new Map(); // nome → timestamp

loadState();

function loadOnlineTimes() {
  try {
    const file = path.join(LOGS_DIR, `${operationalDate()}.json`);
    const logs = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const e of logs) {
      if (e.type === 'courier_online')
        courierOnlineSince.set(e.courierName, new Date(e.timestamp).getTime());
    }
    if (courierOnlineSince.size > 0)
      console.log(`[INFO] Horários de entrada restaurados: ${courierOnlineSince.size} entregadores.`);
  } catch (e) {}
}

loadOnlineTimes();
// Turno sem ninguém conectado ainda → qualquer "Expediente encerrado" restaurado é falso (bug da
// virada das 05:00). Limpa pra o aviso real do fim do turno sair normalmente.
if (courierOnlineSince.size === 0 && (shiftEndAlertedDate || activeAlerts.some(a => a.type === 'shiftEnd'))) {
  shiftEndAlertedDate = null;
  shiftEndMsgSentDate = null;
  activeAlerts = activeAlerts.filter(a => a.type !== 'shiftEnd');
  console.log('[INFO] Expediente encerrado falso (turno sem ninguém) descartado.');
}

let lastAlertId = 0; // id único mesmo com vários alertas no mesmo ms (ex.: 2 conectando juntos)
function addAlert(type, msg, courierName = null, extra = {}, opts = {}) {
  lastAlertId = Math.max(Date.now(), lastAlertId + 1);
  const alert = { id: lastAlertId, type, msg, time: new Date().toISOString(), courierName, ...extra };
  activeAlerts.unshift(alert);
  if (activeAlerts.length > 80) activeAlerts.pop(); // 80: conexões/reconexões também entram no histórico
  appendLog({ type: 'alert', alertType: type, msg, courierName,
    ...(extra.lat != null && extra.lng != null ? { lat: extra.lat, lng: extra.lng } : {}),
    ...(extra.stageSince != null ? { stageSince: extra.stageSince } : {}),
    ...(extra.gpsNull ? { gpsNull: true } : {}) });
  console.log(`[ALERTA] ${msg}`);
  // opts.push === false → registra o alerta na tela mas NÃO manda notificação pro celular.
  if (opts.push === false) return alert;
  sendPush({
    title: type === 'missing' ? '🚨 Sumiu do mapa!'
      : type === 'dropped'   ? '🚨 Desconectou com pedido'
      : type === 'reassigned'? '🔁 Pedido reatribuído'
      : type === 'assigned'  ? '✋ Pedido posto na mão'
      : type === 'stationary'? '⏸️ Parado no mesmo local'
      : type === 'idlefree'  ? '🅿️ Livre e parado — demora pra retornar'
      : type === 'willlate'  ? '⏰ Pedido vai atrasar!'
      : type === 'zone'      ? '📍 Zona'
      : type === 'single'    ? '✅ Saiu com 1 entrega'
      : type === 'cookie'    ? '🍪 Cookie expirado!'
      : type === 'shiftEnd'  ? '🌙 Expediente encerrado'
      : type === 'accept'    ? '⏳ Demora pra aceitar'
      : type === 'depart'    ? '⏳ Demora pra sair'
      : type === 'block'     ? '⛔ Entregador desconectado'
      : type === 'unblock'   ? '✅ Entregador reconectado'
      : type === 'autoshift' ? '🌙 Turno encerrado — entregadores desligados'
      : type === 'autoshifton' ? '☀️ Entregadores reativados'
      : '⚠️ Demora no retorno',
    body: msg,
    tag: `${type}-${courierName || Date.now()}`,
    type,
  }).catch(e => console.error('[PUSH]', e.message));
  return alert;
}

// Congela o(s) cronômetro(s) dos alertas de uma etapa quando ela termina (o entregador
// aceitou/saiu, o pedido mudou de dono, saiu da lista, ou — via GPS — saiu da loja).
// Congela tanto o alerta de "demora" (accept/depart) quanto o de "VAI ATRASAR" (willlate).
function resolveStageAlert(prev, now) {
  if (!prev) return;
  for (const id of [prev.alertId, prev.willlateAlertId]) {
    if (!id) continue;
    const al = activeAlerts.find(a => a.id === id);
    if (al && !al.resolvedAt) al.resolvedAt = now;
  }
}

function orderNumberOf(o) {
  return o.orderNumber ?? o.number ?? o.code ?? o.orderCode ?? o.orderId ?? o.id ?? null;
}

// Prazo de entrega (ms, epoch) do pedido. O Foody varia o nome do campo e o formato, então
// tenta vários nomes e aceita ISO ou "DD/MM/YYYY HH:mm" (em BRT). Retorna null se não achar.
function orderDueMs(o) {
  const raw = o.deliveryDueDate || o.dueDate || o.deliveryForecast || o.forecast
    || o.estimatedDeliveryDate || o.estimatedDeliveryTime || o.maxDeliveryDate
    || o.promisedDeliveryDate || o.deliveryForecastDate || null;
  if (!raw) return null;
  const iso = Date.parse(raw);
  if (!isNaN(iso)) return iso;
  const m = String(raw).match(/^(\d{2})\/(\d{2})\/(\d{4})[ T](\d{2}):(\d{2})/);
  if (m) return Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4] + 3, +m[5], 0, 0); // "DD/MM/YYYY HH:mm" BRT → UTC
  return null;
}
// Loga UMA vez os campos de um pedido real — pra confirmar o nome certo do campo de prazo
// depois do deploy (o 'willlate' depende dele). Ver [DIAG] nos logs do PM2.
let _loggedOrderKeys = false;

// O entregador JÁ SAIU da loja? (GPS mais longe que o raio da loja). Serve pra não
// alarmar "aceitou e não saiu" quando o cara já está na rua entregando — o status do
// Foody só ficou preso em 'accepted' porque ele não tocou "sair pra entrega" no app.
function courierDepartedStore(name) {
  const sc = storeCoords();
  if (!sc) return false; // sem coord da loja não dá pra afirmar → não suprime (seguro)
  for (const cs of courierMap.values()) {
    if (cs.name === name && typeof cs.lat === 'number' && typeof cs.lng === 'number') {
      return haversineM(cs.lat, cs.lng, sc.lat, sc.lng) > STORE_RADIUS_M;
    }
  }
  return false;
}

// Mede SEMPRE (todo pedido, não só quando estoura o limite) os tempos que o John quer no relatório:
//   accept → tempo pra aceite   = dispatched → accepted
//   depart → tempo aceite→saída = accepted → saiu da loja (status onGoing OU GPS fora do raio)
// Grava em order_timing nos logs do dia; idempotente (1x cada marco por pedido). Se o pedido troca
// de dono, reinicia o ciclo. (feature 15/11/2026)
const lastDeliverPos = new Map(); // courier -> { lat, lng, t } da última entrega (base do retorno)
function courierPosByName(name) {
  for (const cs of courierMap.values()) {
    if (cs.name === name && typeof cs.lat === 'number' && typeof cs.lng === 'number') return { lat: cs.lat, lng: cs.lng };
  }
  return null;
}
function recordOrderTiming(key, o, courier, now, departed) {
  const status = o.status;
  const num = orderNumberOf(o);
  let mk = orderMarks.get(key);
  if (!mk || mk.courier !== courier) {
    mk = { courier, num, dispatchedAt: null, acceptedAt: null, departedAt: null, acceptLogged: false, departLogged: false, deliverLogged: false };
    orderMarks.set(key, mk);
  }
  if (num != null) mk.num = num;
  if (status === 'dispatched' && mk.dispatchedAt == null) mk.dispatchedAt = now;
  if (status === 'accepted') {
    if (mk.acceptedAt == null) mk.acceptedAt = now;
    if (!mk.acceptLogged && mk.dispatchedAt != null) {
      appendLog({ type: 'order_timing', metric: 'accept', courierName: courier, num: mk.num, secs: Math.round((now - mk.dispatchedAt) / 1000) });
      mk.acceptLogged = true;
    }
  }
  // Por GPS só conta "saiu" depois de ter sido visto NA LOJA com o pedido — senão quem aceita
  // voltando de outra entrega ganhava "saída em 0s" no relatório (já estava fora do raio).
  if (!departed) mk.inStoreSeen = true;
  const saiu = status === 'onGoing' || ((status === 'accepted' || status === 'dispatched') && departed && mk.inStoreSeen);
  if (saiu && !mk.departLogged && mk.acceptedAt != null) {
    appendLog({ type: 'order_timing', metric: 'depart', courierName: courier, num: mk.num, secs: Math.round((now - mk.acceptedAt) / 1000), dueMs: orderDueMs(o) });
    mk.departLogged = true;
    mk.departedAt = now;   // marca da saída → base pro "tempo de entrega"
  }
  // Tempo de ENTREGA: saiu da loja → pedido marcado "delivered" (usa deliveryDate do Foody, senão o 'now' do poll).
  if (status === 'delivered' && !mk.deliverLogged && mk.departedAt != null) {
    let end = now;
    if (o.deliveryDate) { const dd = new Date(o.deliveryDate).getTime(); if (isFinite(dd)) end = Math.min(dd, now); }
    // ANÁLISE (John 22/12): onde ele estava ao marcar "entregue" ≈ endereço do cliente (sem
    // chamada extra a API nenhuma). Dá distância da loja, velocidade, ordem da rota e o
    // ponto de partida do retorno. dueMs = prazo do pedido → atrasou ou não.
    const pos = courierPosByName(courier);
    const sc = storeCoords();
    const dueMs = orderDueMs(o);
    const ent = { type: 'order_timing', metric: 'deliver', courierName: courier, num: mk.num, secs: Math.max(0, Math.round((end - mk.departedAt) / 1000)), dueMs };
    if (pos) { ent.lat = pos.lat; ent.lng = pos.lng; if (sc) ent.distLojaM = Math.round(haversineM(pos.lat, pos.lng, sc.lat, sc.lng)); }
    if (dueMs != null) ent.atrasoMin = Math.round((end - dueMs) / 60000); // >0 = entregou atrasado
    appendLog(ent);
    mk.deliverLogged = true;
    if (pos) lastDeliverPos.set(courier, { ...pos, t: end });
  }
}

// Vigia quanto tempo cada pedido fica "recebido mas não aceito" (dispatched) e
// "aceito mas não saiu" (accepted). Passou de ACCEPT_DELAY_MS, alerta uma vez.
function trackOrderStages(ordersByCourierList) {
  const now  = Date.now();
  const seen = new Set();
  // DIAG (1x): loga os campos de um pedido real pra confirmar o nome do campo de prazo do willlate.
  if (!_loggedOrderKeys) {
    for (const co of ordersByCourierList || []) {
      if (co.orders && co.orders[0]) { _loggedOrderKeys = true; console.log('[DIAG] campos do pedido:', Object.keys(co.orders[0]).join(', ')); break; }
    }
  }
  for (const co of ordersByCourierList || []) {
    const courier = (co.courierName || '').trim();
    for (const o of co.orders || []) {
      const key = o.uid || o.id;
      if (key == null) continue;
      seen.add(key);
      const fora = courierDepartedStore(courier);
      recordOrderTiming(key, o, courier, now, fora);
      const prev = orderStageSince.get(key);
      if (!prev || prev.status !== o.status) {
        resolveStageAlert(prev, now); // etapa anterior terminou → congela o cronômetro
        orderStageSince.set(key, { status: o.status, since: now, alerted: false, alertId: null, courier, num: orderNumberOf(o), inStoreSince: fora ? null : now });
        continue;
      }
      // Cronômetro de "não aceitou / não saiu" só conta com o entregador NA LOJA (John 22/12).
      // Antes contava desde o aceite: quem aceitava voltando de outra entrega (900m longe)
      // levava zap "precisa sair" segundos depois de chegar (20/12 Luiz #47/#48, 19/12 Pedrinho #83).
      if (fora) prev.inStoreSince = null;
      else if (prev.inStoreSince == null) prev.inStoreSince = now;
      // Reatribuição com o MESMO status (ex.: dispatched Bruno → dispatched Cesar): o dono
      // mudou mas o status não. Atualiza o entregador e reinicia o cronômetro desta etapa —
      // senão o card "segurando pedido" continua no nome do entregador ANTIGO (bug).
      if (prev.courier !== courier) {
        resolveStageAlert(prev, now); // fecha o alerta do entregador anterior
        orderStageSince.set(key, { status: o.status, since: now, alerted: false, alertId: null, courier, num: orderNumberOf(o), inStoreSince: fora ? null : now });
        continue;
      }
      const naLojaHa = prev.inStoreSince == null ? 0 : now - Math.max(prev.since, prev.inStoreSince);
      // JÁ SAIU da loja com o pedido (mesmo sem tocar "aceitar"/"sair" no app do Foody)?
      // A etapa de "segurando" acabou de fato — o card já some (buildHolding), mas o alerta
      // no histórico ficava com o cronômetro correndo em VERMELHO pra sempre. Congela aqui.
      if ((o.status === 'dispatched' || o.status === 'accepted') && courierDepartedStore(courier)) {
        resolveStageAlert(prev, now);
      }

      if (!prev.alerted && naLojaHa >= ACCEPT_DELAY_MS) {
        if (o.status === 'dispatched') {
          // Só alarma "recebeu e não aceitou" se ele AINDA está na loja. Se o GPS
          // mostra que já saiu (>raio da loja), ele partiu com o pedido — não alarma.
          if (!courierDepartedStore(courier)) {
            const al = addAlert('accept', `${courier} recebeu o #${prev.num} e ainda não aceitou`, courier, { stageSince: prev.since });
            prev.alerted = true; prev.alertId = al.id;
            maybeAutoMessage('accept', courier, { pedido: prev.num });
          }
        } else if (o.status === 'accepted') {
          // Só é "não saiu" se ele AINDA está na loja. Se o GPS mostra que ele já
          // saiu (>raio da loja), ele partiu de verdade — não alarma (falso positivo).
          if (!courierDepartedStore(courier)) {
            const al = addAlert('depart', `${courier} aceitou o #${prev.num} mas ainda não saiu`, courier, { stageSince: prev.since });
            prev.alerted = true; prev.alertId = al.id;
            maybeAutoMessage('depart', courier, { pedido: prev.num });
          }
        }
      }

      // PEDIDO VAI ATRASAR: o prazo está a <= slaLeftMin de estourar E o entregador está DEMORANDO
      // (há >= notAcceptedMin): ou recebeu e NÃO aceitou, ou aceitou e NÃO deu saída. Só enquanto
      // ainda está na loja (trava de GPS — se já saiu, tá a caminho). Msg REAL 1x por PEDIDO.
      const wl = config.willLate || {};
      const demorando = (o.status === 'dispatched' || o.status === 'accepted')
        && naLojaHa >= (wl.notAcceptedMin ?? 5) * 60000
        && !fora;
      if (wl.enabled !== false && demorando && !willlateAlertedOrders.has(key)) {
        const dueMs = orderDueMs(o);
        if (dueMs != null && (dueMs - now) <= (wl.slaLeftMin ?? 10) * 60000) {
          willlateAlertedOrders.add(key);
          const faltam = Math.round((dueMs - now) / 60000);
          const quando = faltam >= 0 ? `faltam ~${faltam}min pro prazo` : `prazo já estourou há ${-faltam}min`;
          const oque = o.status === 'dispatched' ? 'não aceitou' : 'aceitou mas não saiu com';
          const wlAlert = addAlert('willlate', `${courier} ${oque} o #${prev.num} e ${quando} — VAI ATRASAR!`, courier, { stageSince: prev.since });
          prev.willlateAlertId = wlAlert.id;
          const txt = (wl.text || '⚠️ {PEDIDO} está perto do prazo de entrega').replace(/{PEDIDO}/g, `#${prev.num}`);
          // Chat do Foody: desligado por padrão (John 28/12: no chat só App Conectado/Desconectado
          // e fim de expediente). Alerta de tela e zap continuam.
          if (wl.foodyChat === true) sendNudgeMessage(courier, txt)
            .then(() => appendLog({ type: 'auto_willlate', courierName: courier, num: prev.num }))
            .catch(e => console.error('[WILLLATE]', e.message));
          // Zap: texto próprio, neutro e sem emoji; junta os pedidos da mesma saída (15s).
          if (wl.whatsapp) queueCourierWhatsApp(courier, (wl.whatsappText && wl.whatsappText.trim()) || WILLLATE_ZAP_TEXT, 'willlate', { pedido: prev.num, nome: String(courier).trim().split(/\s+/)[0] });
          console.log(`[WILLLATE] ${courier} #${prev.num} (${o.status}) — ${quando}`);
        }
      }

      // Auto-block: segurou 'dispatched' (recebeu e não aceitou) além do limite → desconecta.
      // Mesma trava de GPS dos alertas: se o cara já saiu da loja (está na rua entregando),
      // NÃO bloqueia — o status só ficou preso em 'dispatched' porque ele não tocou "aceitar".
      const ab = config.autoBlock || {};
      if (ab.enabled && o.status === 'dispatched' && !prev.blocked &&
          now - prev.since >= (ab.thresholdMin || 15) * 60000 &&
          !courierDepartedStore(courier)) {
        prev.blocked = true;
        blockCourier(courier, ab.blockMin || 30).catch(e => console.error('[BLOCK]', e.message));
      }
    }
  }
  for (const k of orderStageSince.keys()) {
    if (!seen.has(k)) {
      resolveStageAlert(orderStageSince.get(k), now); // pedido saiu da lista → congela
      orderStageSince.delete(k);
      orderMarks.delete(k);
      willlateAlertedOrders.delete(k);
    }
  }
}

// Detecta quando um pedido TROCA de entregador (reatribuição). É à prova de flicker:
// mesmo que o entregador pisque offline por 3s, se o pedido saiu do nome dele e caiu
// no de outro, isso fica registrado — não depende de "pegar ele desconectado".
// NÃO limpa por ausência (o pedido pode ir pra pendente e voltar) — expira por tempo.
function trackReassignments(ordersByCourierList, now) {
  for (const co of ordersByCourierList || []) {
    const courier = (co.courierName || '').trim();
    if (!courier) continue;
    for (const o of co.orders || []) {
      const uid = o.uid || o.id;
      if (uid == null) continue;
      const prev = orderHolder.get(uid);
      if (prev && prev.courier && prev.courier !== courier) {
        // texto factual e neutro — a tela fica à vista de todos
        addAlert('reassigned', `#${orderNumberOf(o)} reatribuído: ${prev.courier} → ${courier}`, courier);
        maybeAutoMessage('reassigned', courier, { pedido: orderNumberOf(o) });
      }
      orderHolder.set(uid, { courier, num: orderNumberOf(o), ts: now });
    }
  }
  for (const [uid, v] of orderHolder) if (now - v.ts > REASSIGN_TTL) orderHolder.delete(uid);
}

// Detecta o MOMENTO em que um pedido cai num entregador (atribuição). Diferente de
// trackReassignments (que só vê TROCA de dono), aqui pega também a PRIMEIRA atribuição.
// FASE 1 (aprender): loga cada atribuição com `despatchMode` + dump de amostra por valor novo,
// pra descobrir qual valor = manual (sem precisar de HAR).
// FASE 2 (alertar): se `config.manualAssignValue` estiver setado, dispara push só quando
// despatchMode == esse valor (= atribuição na mão). Enquanto não setado, SÓ loga.
function trackAssignments(ordersByCourierList, now) {
  const manualVal = config.manualAssignValue || null;
  for (const co of ordersByCourierList || []) {
    const courier = (co.courierName || '').trim();
    if (!courier) continue;
    for (const o of co.orders || []) {
      const uid = o.uid || o.id;
      if (uid == null) continue;
      const prev = assignmentSeen.get(uid);
      const novo = prev == null;
      const trocou = prev != null && prev !== courier;
      if (novo || trocou) {
        const dm = o.despatchMode != null ? o.despatchMode : null;
        appendLog({ type: 'assignment', id: orderNumberOf(o), courierName: courier,
          status: o.status || null, despatchMode: dm, trocou });
        const dmKey = String(dm);
        if (!despatchModeSeen.has(dmKey)) {
          despatchModeSeen.add(dmKey);
          appendLog({ type: 'assignment_sample', despatchMode: dm, order: o });
        }
        if (manualVal != null && dm === manualVal) {
          addAlert('assigned', `✋ Pedido #${orderNumberOf(o)} posto na mão → ${courier}`, courier, { num: orderNumberOf(o), despatchMode: dm });
          maybeAutoMessage('assigned', courier, { pedido: orderNumberOf(o) });
        }
      }
      assignmentSeen.set(uid, courier);
    }
  }
  if (assignmentSeen.size > 500) {
    for (const uid of assignmentSeen.keys()) if (!orderHolder.has(uid)) assignmentSeen.delete(uid);
  }
}

function processTracking(trackingList, ordersByCourierList) {
  const now        = Date.now();
  const shiftStart = operationalDayStartMs();
  const seenIds    = new Set(trackingList.map(c => c.courierId));

  const ordersByName = new Map();
  for (const co of ordersByCourierList) {
    ordersByName.set(co.courierName.trim(), co.orders || []);
  }

  for (const tc of trackingList) {
    const id   = tc.courierId;
    const name = tc.courierName.trim();
    const all  = ordersByName.get(name) || [];

    const activeOrders    = all.filter(o => ['onGoing', 'accepted', 'dispatched'].includes(o.status));
    // Só conta entrega do turno atual — senão um entregador sem entrega hoje ainda
    // pega uma entrega antiga (de dias atrás) como referência e o timer de "descansando" explode.
    const deliveredOrders = all.filter(o =>
      o.status === 'delivered' && o.deliveryDate && new Date(o.deliveryDate).getTime() >= shiftStart
    );

    let finishedAt = null;
    let lastOrderNumber = null;
    if (activeOrders.length === 0 && deliveredOrders.length > 0) {
      const raw = Math.max(...deliveredOrders.map(o => new Date(o.deliveryDate).getTime()));
      finishedAt = Math.min(raw, now); // nunca usar timestamp futuro (possível offset de fuso)
      const last = deliveredOrders.reduce((a, b) =>
        new Date(a.deliveryDate).getTime() >= new Date(b.deliveryDate).getTime() ? a : b
      );
      lastOrderNumber = orderNumberOf(last);
    }

    if (!courierMap.has(id)) {
      // Reconectou (reapareceu no rastreamento) → congela o cronômetro de qualquer alerta
      // de desconexão aberto dele, pra o número mostrar o tempo TOTAL que ficou fora.
      for (const a of activeAlerts) {
        if ((a.type === 'dropped' || a.type === 'missing') && a.courierName === name && a.stageSince && !a.resolvedAt) a.resolvedAt = now;
      }
      const status = activeOrders.length > 0 ? 'delivering' : 'available';
      // Usa horário real de entrada do log (resiste a reinícios do servidor)
      const onlineAt = courierOnlineSince.get(name) || now;
      if (!courierOnlineSince.has(name)) {
        courierOnlineSince.set(name, now);
        appendLog({ type: 'courier_online', courierName: name, status });
        if (conectadosNaVirada.has(name)) {
          // Ficou conectado pela virada das 05:00 — não é conexão nova; sem alerta nem msg.
          conectadosNaVirada.delete(name);
        } else {
          // Histórico da tela: 1ª conexão do dia (sem push/som — só registro)
          addAlert('online', `${name} conectou (1ª vez hoje)`, name, {}, { push: false });
          maybeAutoMessage('online', name);
        }
      } else if (courierLastDrop.has(name)) {
        // Voltou depois de sair do mapa (só conta saída confirmada — flicker de 1 poll não entra)
        const foraMin = Math.max(1, Math.round((now - courierLastDrop.get(name)) / 60000));
        appendLog({ type: 'courier_reconnect', courierName: name, status, foraMin });
        addAlert('reconnect', `${name} reconectou (ficou fora ${foraMin}min)`, name, {}, { push: false });
        maybeAutoMessage('reconnect', name, { min: foraMin });
      }
      courierLastDrop.delete(name);
      courierMap.set(id, {
        id, name,
        vehicleType: tc.vehicleType,
        lastSeen: now,
        lat: tc.latitute, lng: tc.longitude,
        activeOrderCount: activeOrders.length,
        finishedAt,
        lastOrderNumber,
        status,
        statusSince: finishedAt || onlineAt,
        onlineAt,
        alerted: false,
        missCount: 0,
        heldOrders: activeOrders.map(o => ({ num: orderNumberOf(o), status: o.status })),
        stLat: tc.latitute ?? null, stLng: tc.longitude ?? null, stSince: now, stAlerted: false, stAlertId: null,
        lastGpsAt: (typeof tc.latitute === 'number') ? now : null,
        noGps: typeof tc.latitute !== 'number',
      });
      continue;
    }

    const cs = courierMap.get(id);
    const prev = cs.status;
    cs.lastSeen = now;
    // Só sobrescreve a posição se vier válida — preserva a ÚLTIMA localização boa
    // (senão um poll com GPS null apaga a posição e o "sumiu do mapa" fica sem coords).
    const hasGps = typeof tc.latitute === 'number' && typeof tc.longitude === 'number';
    if (hasGps) { cs.lat = tc.latitute; cs.lng = tc.longitude; cs.lastGpsAt = now; updateSpeed(id, cs, now); }
    cs.noGps = !hasGps; // presente no rastreamento mas sem mandar posição (celular parado/sinal fraco)
    cs.activeOrderCount = activeOrders.length;

    // Permanência no mesmo local: se ficar >10min sem sair >80m do ponto (e longe da loja), alerta.
    const clat = tc.latitute, clng = tc.longitude;
    if (typeof clat === 'number' && typeof clng === 'number') {
      if (cs.stLat == null || haversineM(clat, clng, cs.stLat, cs.stLng) > MOVE_THRESHOLD_M) {
        // andou → congela o cronômetro do alerta anterior (se havia) e reinicia a contagem
        if (cs.stAlerted && cs.stAlertId) {
          const al = activeAlerts.find(a => a.id === cs.stAlertId);
          if (al && !al.resolvedAt) al.resolvedAt = now;
        }
        cs.stLat = clat; cs.stLng = clng; cs.stSince = now; cs.stAlerted = false; cs.stAlertId = null;
      } else if (!cs.stAlerted && now - cs.stSince >= STATIONARY_MS) {
        const sc = storeCoords();
        const atStore = sc && haversineM(clat, clng, sc.lat, sc.lng) < STORE_RADIUS_M;
        // LIVRE (sem pedido na mão) + parado longe da loja = demorando pra retornar → alerta próprio.
        // COM pedido + parado = pode ser problema NA entrega → mantém o 'stationary'.
        const livre = (cs.activeOrderCount || 0) === 0;
        // No FIM do expediente ninguém precisa "retornar" — não nag quem está livre e parado.
        if (!atStore && !(livre && isShiftEnding())) {
          const tipo = livre ? 'idlefree' : 'stationary';
          const texto = livre
            ? `${cs.name} está LIVRE e parado há 10min — demorando pra retornar`
            : `${cs.name} parado no mesmo local há 10min`;
          const al = addAlert(tipo, texto, cs.name, { lat: clat, lng: clng, stageSince: cs.stSince });
          cs.stAlerted = true; cs.stAlertId = al.id;
          maybeAutoMessage(tipo, cs.name, { pedido: (cs.heldOrders || []).map(h => h.num).filter(n => n != null).join(',') });
        }
      }

      // Cercas virtuais: detecta ENTRAR / SAIR de cada zona (só se houver zona configurada)
      if ((config.zones || []).length) {
        const nowIn = new Set(zonesContaining(clat, clng));
        const wasIn = new Set(cs.zonesIn || []);
        for (const z of config.zones) {
          const key = z.id || z.name;
          if (nowIn.has(key) && !wasIn.has(key)) {
            addAlert('zone', `${cs.name} entrou em ${z.name}`, cs.name, { lat: clat, lng: clng });
            maybeAutoMessage('zone', cs.name, { zona: `entrada em ${z.name}` });
          } else if (!nowIn.has(key) && wasIn.has(key)) {
            addAlert('zone', `${cs.name} saiu de ${z.name}`,   cs.name, { lat: clat, lng: clng });
            maybeAutoMessage('zone', cs.name, { zona: `saída de ${z.name}` });
          }
        }
        cs.zonesIn = [...nowIn];
      }
    }
    cs.missCount = 0; // reapareceu → zera o contador de flicker
    // Guarda o que ele tem na mão AGORA (pra saber, se sumir, se largou pedido)
    cs.heldOrders = activeOrders.map(o => ({ num: orderNumberOf(o), status: o.status }));
    if (lastOrderNumber != null) cs.lastOrderNumber = lastOrderNumber;

    if (activeOrders.length > 0) {
      if (cs.status !== 'delivering') {
        cs.status     = 'delivering';
        cs.statusSince = now;
        cs.finishedAt  = null;
        cs.alerted    = false;
        if (activeOrders.length === 1) {
          addAlert('single', `${cs.name} está com apenas 1 pedido para entrega`, cs.name);
          maybeAutoMessage('single', cs.name, { pedido: orderNumberOf(activeOrders[0]) });
        }
      }
    } else {
      if (cs.status === 'delivering') {
        cs.finishedAt  = finishedAt || now;
        cs.statusSince = now;
        cs.alerted    = false;
      }
      if (cs.finishedAt) {
        const elapsed = (now - cs.finishedAt) / 60000;
        if (readyOrdersCount > 0) {
          if (elapsed >= config.alertMinutes) {
            cs.status = 'alert';
            if (!cs.alerted) {
              cs.alerted = true;
              const ord = cs.lastOrderNumber ? `o #${cs.lastOrderNumber} ` : '';
              addAlert('slow', `${cs.name} terminou ${ord}há ${Math.floor(elapsed)}min e tem pedido esperando!`, cs.name);
              maybeAutoMessage('slow', cs.name, { pedido: cs.lastOrderNumber });
            }
          } else if (elapsed >= config.alertMinutes * 0.65) {
            if (cs.status !== 'alert') cs.status = 'warning';
          } else {
            if (cs.status !== 'alert' && cs.status !== 'warning') cs.status = 'available';
          }
        } else {
          if (cs.status === 'alert' || cs.status === 'warning') cs.alerted = false;
          cs.status = 'available';
        }
      }
    }

    // Tempo de retorno: do fim da ÚLTIMA entrega (ficou livre) até entrar no raio de 2km da loja.
    // (pedido do John 15/11 — grava return_timing nos logs do dia, pro relatório.)
    if (activeOrders.length > 0) {
      cs.returnFrom = null; cs.returnLogged = false; cs.returnStoreLogged = false; // pegou pedido → zera o ciclo
    } else if (cs.finishedAt) {
      if (cs.returnFrom == null && !cs.returnLogged) cs.returnFrom = cs.finishedAt;
      if (cs.returnFrom != null && !cs.returnLogged && typeof cs.lat === 'number' && typeof cs.lng === 'number') {
        const scr = storeCoords();
        if (scr && haversineM(cs.lat, cs.lng, scr.lat, scr.lng) <= RETURN_RADIUS_M) {
          const ld = lastDeliverPos.get(cs.name);
          appendLog({ type: 'return_timing', courierName: cs.name, num: cs.lastOrderNumber, secs: Math.round((now - cs.returnFrom) / 1000),
            ...(ld ? { distM: Math.round(haversineM(ld.lat, ld.lng, scr.lat, scr.lng)) } : {}) }); // distância da última entrega até a loja
          cs.returnLogged = true;
        }
      }
      // ANÁLISE (22/12): retorno ATÉ A PORTA da loja (raio 150m), além do raio de 2km acima.
      // É o que o John quer medir: terminou a última entrega → chegou na pizzaria.
      if (cs.returnFrom != null && !cs.returnStoreLogged && typeof cs.lat === 'number' && typeof cs.lng === 'number') {
        const scr = storeCoords();
        if (scr && haversineM(cs.lat, cs.lng, scr.lat, scr.lng) <= STORE_RADIUS_M) {
          const ld = lastDeliverPos.get(cs.name);
          appendLog({ type: 'return_store', courierName: cs.name, num: cs.lastOrderNumber, secs: Math.round((now - cs.returnFrom) / 1000),
            ...(ld ? { distM: Math.round(haversineM(ld.lat, ld.lng, scr.lat, scr.lng)) } : {}) });
          cs.returnStoreLogged = true;
        }
      }
    }

    if (cs.status !== prev) {
      appendLog({ type: 'status_change', courierName: cs.name, from: prev, to: cs.status });
    }
  }

  // Detecta quem sumiu do mapa. Com DEBOUNCE: os entregadores desconectam e
  // reconectam rapidinho — só confirma o sumiço após 2 polls seguidos fora (~20s),
  // pra flicker rápido não virar card/alerta falso. Se reconectar antes, missCount zera.
  for (const [id, cs] of courierMap) {
    if (seenIds.has(id)) continue;
    cs.missCount = (cs.missCount || 0) + 1;
    if (cs.missCount < 2) continue; // ainda pode ser só um flicker — espera o próximo poll

    // Coords: última válida; se faltar, cai pra referência do "parado" (nunca sumir sem posição)
    const clat2 = (typeof cs.lat === 'number') ? cs.lat : (typeof cs.stLat === 'number' ? cs.stLat : null);
    const clng2 = (typeof cs.lng === 'number') ? cs.lng : (typeof cs.stLng === 'number' ? cs.stLng : null);
    const coords = (clat2 != null && clng2 != null) ? { lat: clat2, lng: clng2 } : {};
    const held   = cs.heldOrders || [];

    // Fato puro (sem adivinhar): mostra a última localização e, se o GPS NÃO estava vivo,
    // marca gpsNull. "GPS não vivo" = literalmente null, OU posição congelada (>=90s sem mudar).
    // O John lê e interpreta. Nada de "app dormindo"/"em movimento" na tela.
    const stillFor = cs.stSince ? (cs.lastSeen - cs.stSince) : 0;
    const gpsNull  = !!cs.noGps || stillFor >= 90000;
    const ctx = { lat: clat2, lng: clng2, gpsNull, hadOrder: held.length > 0, orders: held.map(h => h.num) };

    // Foi embora no FIM do expediente, sem pedido na mão → não é sumiço a cobrar. Fica quieto.
    const goingHome = held.length === 0 && isShiftEnding();
    if (held.length > 0) {
      const nums = held.map(h => `#${h.num}`).join(', ');
      appendLog({ type: 'status_change', courierName: cs.name, from: cs.status, to: 'dropped', ...ctx });
      // stageSince = última vez visto (quando caiu) → o card mostra o cronômetro "desconectado há X" ao vivo
      addAlert('dropped', `${cs.name} desconectou com ${held.length > 1 ? 'os pedidos' : 'o'} ${nums}`, cs.name, { ...coords, ...ctx, stageSince: cs.lastSeen });
    } else if (!goingHome) {
      appendLog({ type: 'status_change', courierName: cs.name, from: cs.status, to: 'missing', ...ctx });
      addAlert('missing', `${cs.name} sumiu do mapa!`, cs.name, { ...coords, ...ctx, stageSince: cs.lastSeen });
    } else {
      // fim de expediente: só registra que foi embora (sem alerta 🚨 nem mensagem)
      appendLog({ type: 'status_change', courierName: cs.name, from: cs.status, to: 'foi_embora', ...ctx });
    }

    // Auto-mensagem "App Desconectado" — só se ligada e NÃO for fim de expediente sem pedido.
    // Auto-mensagem "App Desconectado" — só se ligada, NÃO for fim de expediente, e NÃO madrugada.
    // Antes só suprimia quem saía SEM pedido (goingHome). Quem desconectava no fim do turno com um
    // pedido "preso"/fantasma (held>0) era avisado "App Desconectado" de madrugada (caso 00:22).
    const fimDeExpediente = isShiftEnding() || isLateNightBRT();
    if (!goingHome && !fimDeExpediente) maybeAutoMessage('missing', cs.name, { pedido: held.map(h => h.num).filter(n => n != null).join(',') });
    courierLastDrop.set(cs.name, cs.lastSeen || Date.now());
    courierMap.delete(id);
  }
}

// ── Auto-block (desconectar/forçar offline no app) ─────────────────────────────
// Foody usa um TOGGLE cego (connected ⇄ inactive). Pra bloquear com segurança: leio o
// status primeiro e só desligo quem está 'connected'. Reativo (toggle de volta) ao fim.
const blockedCouriers = new Map(); // foodyId -> { name, unblockAt }
const blockingNames   = new Set(); // trava anti-corrida (mesmo entregador, 2 pedidos)

function isBlockedName(name) {
  return [...blockedCouriers.values()].some(b => b.name === name);
}

async function blockCourier(name, minutes) {
  if (blockingNames.has(name) || isBlockedName(name)) return;
  blockingNames.add(name);
  try {
    const c = await findCourierConnection(name);
    if (!c || c.id == null) { console.error(`[BLOCK] "${name}" não achado em list-courier-connections`); return; }
    if (c.status !== 'connected') { console.log(`[BLOCK] ${name} já está ${c.status} — não bloqueio`); return; }
    await foodyPost(`https://app.foodydelivery.com/api/v2/courier/toggle/${c.id}`, {});
    blockedCouriers.set(c.id, { name: c.courierName, unblockAt: Date.now() + minutes * 60000 });
    appendLog({ type: 'auto_block', courierName: c.courierName, blockMin: minutes });
    addAlert('block', `${c.courierName} desconectado por ${minutes}min — segurou pedido sem aceitar`, c.courierName);
    maybeAutoMessage('block', c.courierName, { min: minutes });
    console.log(`[BLOCK] ${c.courierName} desconectado por ${minutes}min`);
  } catch (e) {
    console.error('[BLOCK]', e.message);
  } finally {
    blockingNames.delete(name);
  }
}

// Reativa quem já cumpriu o tempo de block (toggle de volta só se estiver 'inactive').
let unblockBusy = false; // mesma trava do auto-shift: 2 rodadas juntas = toggle cego em dobro
async function processBlockUnblocks() {
  if (unblockBusy) return;
  unblockBusy = true;
  try { await processBlockUnblocksInner(); } finally { unblockBusy = false; }
}
async function processBlockUnblocksInner() {
  const now = Date.now();
  const due = [...blockedCouriers].filter(([, b]) => now >= b.unblockAt);
  if (!due.length) return;
  let arr = [];
  try { arr = await listCourierConnections(); } catch (e) { console.error('[UNBLOCK]', e.message); return; }
  for (const [id, b] of due) {
    try {
      const c = arr.find(x => x.id === id);
      if (c && c.status === 'inactive') {
        await foodyPost(`https://app.foodydelivery.com/api/v2/courier/toggle/${id}`, {});
        appendLog({ type: 'auto_unblock', courierName: b.name });
        addAlert('unblock', `${b.name} reconectado — fim do block`, b.name);
        maybeAutoMessage('unblock', b.name);
        console.log(`[UNBLOCK] ${b.name} reconectado`);
      }
      blockedCouriers.delete(id);
    } catch (e) { console.error('[UNBLOCK]', e.message); }
  }
}

// ── Pedidos por entregador dinâmico (config de despacho) ───────────────────────
// Regra do John: maxOrdersPerCourier = ceil(prontos ÷ entregadores disponíveis), travado
// entre 1 e o teto (padrão 4). Trava: só grava quando o número muda (não martela a API).
// Reenvia o conjunto completo de config (capturado da Varanda's); muda só o max.
const AUTODESPATCH_DEFAULTS = {
  active: true,
  distributionMethod: 'courier_queue',
  maxOrdersPerCourier: 3,
  groupByTimeMinutes: 30,
  groupByKms: 2,
  groupCollectionsByKms: 2,
  activeGroupByGeometricRoute: true,
  geometricRouteWidthInMeters: 1000,
  bikeMaxDistanceKms: 1.5,
  eligibleDistanceToReceiveOrderKms: 1,
  timeToAccept: 0,
};
let lastMaxOrdersSet = null;

// Demanda pra efeito do cálculo do máx.: pedidos prontos EM ABERTO + pedidos DESPACHADOS que
// o entregador ainda NÃO aceitou (ele ainda não assumiu, então continuam "na fila"). NÃO conta
// os já aceitos / em rota (aí o entregador já assumiu). Sem delay — é a demanda real do momento.
let dispatchDemandCount = 0;
// Nomes dos entregadores com pedido ATIVO agora (onGoing/accepted/dispatched). Recontado a
// cada ciclo em recomputeReadyCount. Usado pra dividir o máx só pelos LIVRES.
let busyCourierNames = new Set();

// Reconta os pedidos PRONTOS sem entregador (readyOrdersCount — usado pelos ALERTAS, com o
// delay de READY_DELAY_MS) e a demanda pro despacho (dispatchDemandCount — abertos + despachados
// não-aceitos). Usado pelo poll principal E pelo loop rápido do máx (compartilham readyOrderSince).
function recomputeReadyCount(orders) {
  const nowReady  = Date.now();
  const readyList = (orders.pendingOrdersByCompany || []).filter(o => o.status === 'ready');
  const readyKeys = new Set(readyList.map(o => o.uid || o.id));
  for (const o of readyList) {
    const k = o.uid || o.id;
    if (!readyOrderSince.has(k)) readyOrderSince.set(k, nowReady);
  }
  for (const k of readyOrderSince.keys()) {
    if (!readyKeys.has(k)) readyOrderSince.delete(k); // saiu de "pronto" (despachado/cancelado)
  }
  readyOrdersCount = readyList.filter(o => nowReady - readyOrderSince.get(o.uid || o.id) >= READY_DELAY_MS).length;

  // Demanda pro máx.: abertos (ready) + despachados não-aceitos (dispatched). Sem delay.
  // Ao mesmo tempo, marca quem está OCUPADO (tem pedido ativo agora) — fresco a cada ciclo,
  // pro cálculo do máx dividir só pelos entregadores LIVRES.
  let dispatchedNotAccepted = 0;
  const busy = new Set();
  for (const co of (orders.ordersByCourier || [])) {
    let hasActive = false;
    for (const o of (co.orders || [])) {
      if (o.status === 'dispatched') dispatchedNotAccepted++;
      if (['onGoing', 'accepted', 'dispatched'].includes(o.status)) hasActive = true;
    }
    if (hasActive) busy.add((co.courierName || '').trim());
  }
  busyCourierNames = busy;
  dispatchDemandCount = readyList.length + dispatchedNotAccepted;
  return readyOrdersCount;
}

// O máximo de entregas por entregador que a regra recomenda AGORA: ceil(demanda ÷ online),
// travado entre 1 e o teto. Null se não tem ninguém online. Usado tanto pra aplicar (quando
// ligado) quanto pra mostrar no cantinho do monitor (sempre).
function desiredMaxOrders() {
  const ad = config.autoDispatch || {};
  const onlineNames = [...courierMap.values()].map(c => (c.name || '').trim()).filter(Boolean);
  if (!onlineNames.length) return null; // ninguém online
  const cap = Math.max(1, Math.min(4, parseInt(ad.max) || 4));
  // Divisor = entregadores LIVRES pra receber (online e SEM pedido ativo agora). Quem está em
  // rota não entra na conta — senão, com 2 prontos e 2 online (1 ocupado), dava ceil(2÷2)=1 e o
  // entregador livre levava só 1 em vez dos 2. Trava em no mínimo 1 (nunca divide por zero).
  const free = onlineNames.filter(n => !busyCourierNames.has(n)).length;
  const divisor = Math.max(1, free);
  return Math.max(1, Math.min(cap, Math.ceil(dispatchDemandCount / divisor)));
}

async function applyAutoDispatch() {
  const ad = config.autoDispatch || {};
  if (!ad.enabled) return;
  const desired = desiredMaxOrders();
  if (desired == null || desired === lastMaxOrdersSet) return; // só grava quando muda
  const payload = { ...AUTODESPATCH_DEFAULTS, ...(ad.template || {}), maxOrdersPerCourier: desired };
  try {
    await foodyPostForm('https://app.foodydelivery.com/api/company/autodespatch/config', payload);
    lastMaxOrdersSet = desired;
    const online = courierMap.size;
    const free = [...courierMap.values()].map(c => (c.name || '').trim()).filter(n => n && !busyCourierNames.has(n)).length;
    appendLog({ type: 'auto_dispatch', maxOrdersPerCourier: desired, online, free, ready: dispatchDemandCount });
    console.log(`[AUTO-DISPATCH] maxOrdersPerCourier = ${desired} (demanda ${dispatchDemandCount} ÷ ${Math.max(1, free)} livre(s); ${online} online)`);
  } catch (e) {
    console.error('[AUTO-DISPATCH]', e.message);
  }
}

// ── Auto-shift: desliga todo mundo no fim do expediente, reativa a lista no horário ──
// A LISTA É SAGRADA (o John frisou): guardo por id do Foody (não por nome), num arquivo
// persistente, e só reativo EXATAMENTE quem está nela e está inativo. Nunca mexe em quem
// não estava conectado no fim do turno. Reativação sempre honra a lista (mesmo se desligarem
// a função depois), pra nunca deixar ninguém preso offline.
const AUTOSHIFT_FILE = path.join(LOGS_DIR, 'autoshift.json');
// phase: 'idle' (nada pendente) | 'off' (desliguei todo mundo, aguardando reativar)
let autoShiftState = { phase: 'idle', list: [], reactivateTs: null, disconnectedOpDate: null };
let lastEnforceOffAt = 0;

function loadAutoShift() {
  try {
    const raw = JSON.parse(fs.readFileSync(AUTOSHIFT_FILE, 'utf8'));
    if (raw && typeof raw === 'object') autoShiftState = { phase: 'idle', list: [], reactivateTs: null, disconnectedOpDate: null, ...raw };
  } catch (e) {}
}
function saveAutoShift() {
  try { fs.writeFileSync(AUTOSHIFT_FILE, JSON.stringify(autoShiftState, null, 2)); }
  catch (e) { console.error('[WRITE-FAIL saveAutoShift]', AUTOSHIFT_FILE, e.message); }
}
loadAutoShift();

// Próximo instante (ms) em que dá o horário de reativar (HH:MM BRT). Se já passou hoje, amanhã.
function computeReactivateTs(reactivateAt) {
  const [hh, mm] = String(reactivateAt || '17:00').split(':').map(Number);
  const nowBRT = new Date(Date.now() - 3 * 3600 * 1000); // leio o relógio de parede BRT em UTC
  let ts = Date.UTC(nowBRT.getUTCFullYear(), nowBRT.getUTCMonth(), nowBRT.getUTCDate(), (hh || 0) + 3, mm || 0, 0, 0);
  if (ts <= Date.now()) ts += 24 * 3600 * 1000; // já passou hoje → próxima ocorrência amanhã
  return ts;
}

// Encerrou o expediente → desliga todos os que estão 'connected' e guarda a lista.
let autoShiftOffBusy = false; // reentrada: o await do list abria brecha pra 2 rodadas
async function autoShiftDisconnectAll() {
  if (autoShiftOffBusy) return;
  autoShiftOffBusy = true;
  try { await autoShiftDisconnectAllInner(); } finally { autoShiftOffBusy = false; }
}
async function autoShiftDisconnectAllInner() {
  if (autoShiftState.phase === 'off') return;                 // já desliguei neste turno
  if (autoShiftState.disconnectedOpDate === currentOpDate) return; // trava por turno
  let arr;
  try { arr = await listCourierConnections(); }
  catch (e) { console.error('[AUTO-SHIFT] list falhou, não desligo:', e.message); return; }
  const connected = arr.filter(c => c.status === 'connected' && c.id != null);
  // Grava a lista ANTES de desligar (se cair no meio, sei quem reativar).
  autoShiftState = {
    phase: 'off',
    list: connected.map(c => ({ id: c.id, name: c.courierName })),
    reactivateTs: computeReactivateTs((config.autoShift || {}).reactivateAt),
    disconnectedOpDate: currentOpDate,
  };
  saveAutoShift();
  let done = 0;
  for (const c of connected) {
    try { await toggleCourier(c.id); done++; }
    catch (e) { console.error(`[AUTO-SHIFT] falhou desligar ${c.courierName}:`, e.message); }
  }
  appendLog({ type: 'autoshift_off', count: connected.length, done, names: connected.map(c => c.courierName) });
  addAlert('autoshift', `Expediente encerrado — ${done}/${connected.length} entregadores desligados. Voltam às ${(config.autoShift || {}).reactivateAt || '17:00'}.`);
  console.log(`[AUTO-SHIFT] desligados ${done}/${connected.length}; reativa em ${new Date(autoShiftState.reactivateTs).toISOString()}`);
}

// Madrugada: quem reabriu o app antes da hora volta pro off (mantém todos desligados).
async function autoShiftEnforceOff() {
  if (Date.now() - lastEnforceOffAt < 120000) return; // no máx. a cada 2min (não martela a API)
  lastEnforceOffAt = Date.now();
  let arr;
  try { arr = await listCourierConnections(); } catch (e) { return; }
  for (const item of autoShiftState.list) {
    const c = arr.find(x => x.id === item.id);
    if (c && c.status === 'connected') {
      try { await toggleCourier(item.id); console.log(`[AUTO-SHIFT] ${item.name} reabriu antes da hora → desligado de novo`); }
      catch (e) { console.error('[AUTO-SHIFT enforce]', e.message); }
    }
  }
}

// Deu o horário → reativa SÓ a lista salva (e só quem está inativo). Remove da lista quem
// voltou; se sobrar (falha), tenta de novo no próximo ciclo. Zera quando a lista esvazia.
async function autoShiftReactivate() {
  let arr;
  try { arr = await listCourierConnections(); }
  catch (e) { console.error('[AUTO-SHIFT] list falhou, tento reativar depois:', e.message); return; }
  const remaining = [];
  let back = 0;
  for (const item of autoShiftState.list) {
    const c = arr.find(x => x.id === item.id);
    if (!c) { back++; continue; }                    // sumiu da lista do Foody → não insisto
    if (c.status === 'connected') { back++; continue; } // já está on → ok
    try { await toggleCourier(item.id); back++; }    // inactive → liga
    catch (e) { console.error(`[AUTO-SHIFT] falhou reativar ${item.name}:`, e.message); remaining.push(item); }
  }
  if (remaining.length === 0) {
    const names = autoShiftState.list.map(i => i.name);
    autoShiftState = { phase: 'idle', list: [], reactivateTs: null, disconnectedOpDate: null };
    saveAutoShift();
    appendLog({ type: 'autoshift_on', count: names.length, names });
    addAlert('autoshifton', `Entregadores reativados (${names.length}) — início do expediente.`);
    console.log(`[AUTO-SHIFT] reativados ${names.length}`);
  } else {
    autoShiftState.list = remaining; // guarda os que faltaram pra tentar de novo
    saveAutoShift();
    console.log(`[AUTO-SHIFT] reativados ${back}, faltam ${remaining.length} — tento no próximo ciclo`);
  }
}

// Roda a cada poll: mantém off na madrugada e reativa quando dá a hora. A reativação sempre
// honra a lista pendente; o enforce-off só age se a função estiver ligada.
// Trava de reentrada: o poll chama isto sem await a cada 1–10s; reativar 11 leva ~9s.
// Sem a trava, duas rodadas rodavam juntas e o toggle CEGO ligava e desligava o mesmo
// entregador (17/12: Luann e outros ficaram OFF depois das 17:00 sem conseguir entrar).
let autoShiftBusy = false;
async function processAutoShift() {
  if (autoShiftState.phase !== 'off' || autoShiftBusy) return;
  autoShiftBusy = true;
  try {
    if (Date.now() >= autoShiftState.reactivateTs) {
      await autoShiftReactivate();
    } else if ((config.autoShift || {}).enabled) {
      await autoShiftEnforceOff();
    }
  } finally { autoShiftBusy = false; }
}

// Quem deve receber a mensagem de fim de expediente = todo entregador que trabalhou neste
// turno. NÃO uso só o courierMap: no instante do encerramento a maioria já deslogou e foi
// removida do mapa (~20s após sair), então a lista viria vazia. courierOnlineSince guarda
// quem ficou online hoje (keyed por nome) e só zera na virada do turno (05h) — é a fonte certa.
function shiftEndRecipients() {
  return [...new Set([
    ...courierOnlineSince.keys(),
    ...[...courierMap.values()].map(c => c.name),
  ].filter(Boolean))];
}

// Avisa o app Entregas que o expediente encerrou → ele calcula e manda as DIÁRIAS de cada
// entregador (número do cadastro do Entregas). Espera DIARIAS_DELAY_MIN (padrão 30) pro
// relatório do Foody fechar com a última entrega. Quem decide se manda é o Entregas (toggle
// "Envio automático" lá); se estiver desligado ele só responde "nada ativo". Se o monitor
// reiniciar no meio da espera, o Entregas tem o horário-garantia (06h) e manda do mesmo jeito.
// Idempotente lá dos dois lados (1x por turno + Diaria.enviada por pessoa).
const DIARIAS_DELAY_MIN = Math.max(0, Number(process.env.DIARIAS_DELAY_MIN ?? 30) || 0);
let diariasAgendadasDate = null;
function agendarDiariasEntregas(opDate) {
  if (diariasAgendadasDate === opDate) return;
  diariasAgendadasDate = opDate;
  if (!ENTREGAS_TOKEN) { console.warn('[DIARIAS] ENTREGAS_TOKEN não configurado — Entregas manda pelo horário-garantia'); return; }
  console.log(`[DIARIAS] expediente encerrado (${opDate}) — aviso o Entregas em ${DIARIAS_DELAY_MIN} min`);
  setTimeout(() => {
    fetch(`${ENTREGAS_URL}/api/cron/fim-expediente`, { method: 'POST', headers: { 'x-cron-secret': ENTREGAS_TOKEN } })
      .then(r => r.json().catch(() => ({})).then(j => {
        console.log(`[DIARIAS] Entregas respondeu ${r.status}:`, JSON.stringify(j).slice(0, 300));
        appendLog({ type: 'diarias_fim_expediente', opDate, status: r.status, resposta: j });
      }))
      .catch(e => console.error('[DIARIAS]', e.message));
  }, DIARIAS_DELAY_MIN * 60 * 1000);
}

// ── WEBHOOK "Expediente encerrado" (John 16/12/2026) ──────────────────────────
// Ponto de referência pra OUTRAS aplicações (n8n etc.): no instante REAL do encerramento,
// faz POST JSON em cada URL cadastrada na tela ADM, com header x-webhook-secret pra validar.
// 1x por turno (mesmo gatilho do alerta). Cada envio vira log 'webhook_fim_expediente'.
function payloadFimExpediente(opDate, teste = false) {
  const agora = new Date();
  return {
    evento: 'expediente_encerrado',
    teste,
    dataTurno: opDate,
    horario: agora.toISOString(),
    horarioMaceio: agora.toLocaleString('pt-BR', { timeZone: 'America/Maceio' }),
    entregadoresDoTurno: shiftEndRecipients().map(n => String(n).trim()),
    origem: 'monitor.varandaspizzaria.com',
  };
}
async function enviarWebhooksFimExpediente(payload) {
  const urls = ((config.webhooks || {}).fimExpediente || []).filter(u => /^https?:\/\//i.test(u));
  const resultados = [];
  for (const url of urls) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetch(url, {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'x-webhook-secret': (config.webhooks || {}).secret || '' },
        body: JSON.stringify(payload),
      });
      resultados.push({ url, status: r.status, ok: r.ok });
    } catch (e) {
      resultados.push({ url, status: 0, ok: false, erro: e.name === 'AbortError' ? 'timeout 10s' : e.message });
    } finally { clearTimeout(t); }
  }
  appendLog({ type: 'webhook_fim_expediente', teste: !!payload.teste, dataTurno: payload.dataTurno, resultados });
  return resultados;
}
let webhookFimDate = null;
function dispararWebhooksFimExpediente(opDate) {
  if (webhookFimDate === opDate) return;
  webhookFimDate = opDate;
  if (!((config.webhooks || {}).fimExpediente || []).length) return;
  enviarWebhooksFimExpediente(payloadFimExpediente(opDate)).catch(e => console.error('[WEBHOOK]', e.message));
}

// Manda a mensagem única de "fim de expediente" pros entregadores do turno. 1x por turno no
// automático. force=true ignora o toggle (usado pelo botão "enviar agora / teste"). Dedup por nome.
// Zap de fim de expediente: vai pelo Entregas (/api/entregadores/notificar → WAHA sessão default,
// número da pizzaria). Toggle PRÓPRIO (shiftEndMessage.whatsapp), independente do master do espelho:
// não é cobrança, é 1 aviso por turno. Resolve {enviado, motivo}.
function zapFimExpediente(nome, texto, test = false) {
  if (!ENTREGAS_TOKEN) {
    appendLog({ type: 'wa_mirror', courierName: nome, msg: texto, alertType: 'shiftEnd', enviado: false, motivo: 'ENTREGAS_TOKEN não configurado no servidor', test });
    return Promise.resolve({ enviado: false, motivo: 'ENTREGAS_TOKEN não configurado' });
  }
  return fetch(`${ENTREGAS_URL}/api/entregadores/notificar`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-cron-secret': ENTREGAS_TOKEN },
    body: JSON.stringify({ nome, texto }),
    signal: AbortSignal.timeout(20000),
  })
    .then(r => r.json().catch(() => ({})))
    .then(j => {
      const out = { enviado: !!j.enviado, motivo: j.motivo || j.erro || null };
      appendLog({ type: 'wa_mirror', courierName: nome, msg: texto, alertType: 'shiftEnd', enviado: out.enviado, motivo: out.motivo, test });
      console.log(`[FIM-EXPEDIENTE zap] ${nome} → ${out.enviado ? 'enviado' : 'NÃO (' + (out.motivo || '?') + ')'}`);
      return out;
    })
    .catch(e => {
      appendLog({ type: 'wa_mirror', courierName: nome, msg: texto, alertType: 'shiftEnd', enviado: false, motivo: e.message, test });
      return { enviado: false, motivo: e.message };
    });
}

function sendShiftEndMessages(force = false, overrideText = null) {
  const cfg = config.shiftEndMessage || {};
  const viaFoody = force || !!cfg.enabled;
  const viaZap = !!cfg.whatsapp;
  if (!viaFoody && !viaZap) return { sent: 0, names: [] };
  const text = (overrideText && overrideText.trim())
    || (cfg.text && cfg.text.trim())
    || 'Expediente encerrado. Obrigado pelo trabalho de hoje! 🌙';
  const names = shiftEndRecipients();
  if (!names.length) {
    console.log('[FIM-EXPEDIENTE] ninguém pra avisar (nenhum entregador registrado no turno)');
    return { sent: 0, names: [] };
  }
  for (const name of names) {
    if (viaFoody) sendNudgeMessage(name, text)
      .then(r => { appendLog({ type: 'shiftend_msg', courierName: r.courierName, msg: text }); console.log(`[FIM-EXPEDIENTE] → ${r.courierName}`); })
      .catch(e => console.error('[FIM-EXPEDIENTE]', name, e.message));
  }
  // Zap em série (1 por vez, com folga) pra não disparar rajada no WAHA.
  if (viaZap) (async () => { for (const name of names) { await zapFimExpediente(name, text); await new Promise(r => setTimeout(r, 1500 + Math.random() * 1500)); } })();
  appendLog({ type: 'shiftend_broadcast', count: names.length, names, forced: !!force, foody: viaFoody, whatsapp: viaZap });
  console.log(`[FIM-EXPEDIENTE] enviando pra ${names.length}: ${names.join(', ')}`);
  return { sent: names.length, names };
}

// Versão do teste manual: AGUARDA cada envio e devolve o resultado por entregador (quem recebeu
// e quem falhou, com motivo). É um diagnóstico — pelo botão "Enviar agora (teste)".
async function sendShiftEndTestDetailed(overrideText = null, comZap = false) {
  const cfg = config.shiftEndMessage || {};
  const text = (overrideText && overrideText.trim())
    || (cfg.text && cfg.text.trim())
    || 'Expediente encerrado. Obrigado pelo trabalho de hoje! 🌙';
  const names = shiftEndRecipients();
  const results = [];
  for (const name of names) {
    try {
      const r = await sendNudgeMessage(name, text);
      appendLog({ type: 'shiftend_msg', courierName: r.courierName, msg: text, test: true });
      results.push({ name: r.courierName, ok: true });
      console.log(`[FIM-EXPEDIENTE teste] → ${r.courierName}`);
    } catch (e) {
      results.push({ name, ok: false, error: e.message });
      console.error(`[FIM-EXPEDIENTE teste] falhou ${name}: ${e.message}`);
    }
  }
  const zap = [];
  if (comZap) for (const name of names) {
    const z = await zapFimExpediente(name, text, true);
    zap.push({ name, ok: z.enviado, error: z.motivo });
    await new Promise(r => setTimeout(r, 1500 + Math.random() * 1500));
  }
  appendLog({ type: 'shiftend_broadcast', count: names.length, names, forced: true, test: true });
  const sent = results.filter(r => r.ok).map(r => r.name);
  const failed = results.filter(r => !r.ok);
  return { recipients: names, sent, failed, zap: comZap ? zap : null };
}

// ── Loop de polling ───────────────────────────────────────────────────────────

async function doPoll() {
  if (!config.cookie || pollRunning) return;
  pollRunning = true;
  try {
    // Reseta o estado ao virar o turno (às 06h)
    const today = operationalDate();
    if (today !== currentOpDate) {
      currentOpDate = today;
      // Quem ainda está conectado na virada não "conectou" agora — não gera alerta/msg de conexão.
      conectadosNaVirada.clear();
      for (const c of courierMap.values()) if (c && c.name) conectadosNaVirada.add(c.name);
      // Zera geral na virada do turno — sem carregar timer de ninguém pro dia seguinte.
      courierMap.clear();
      courierOnlineSince.clear();
      courierLastDrop.clear();
      activeAlerts  = [];
      hasLoggedStart = false;
      shiftIdle      = false;
      console.log('[INFO] Novo turno — estado resetado.');
    }

    const [tracking, orders] = await Promise.all([
      foodyFetch('https://app.foodydelivery.com/api/home-data/couriers-for-tracking'),
      foodyFetch('https://app.foodydelivery.com/api/order/listbycourier'),
    ]);

    if (!Array.isArray(tracking.couriers)) throw new Error('resposta inesperada');
    lastFoodyOrders = orders; // pro mapa de pedidos (reusa o que já veio, sem chamada extra)

    if (!hasLoggedStart) {
      hasLoggedStart = true;
      appendLog({ type: 'session_start' });
      console.log('[INFO] Monitoramento iniciado com sucesso.');
    }

    recomputeReadyCount(orders);

    trackOrderStages(orders.ordersByCourier || []);
    trackReassignments(orders.ordersByCourier || [], Date.now());
    trackAssignments(orders.ordersByCourier || [], Date.now());
    processTracking(tracking.couriers, orders.ordersByCourier || []);

    // Snapshot da operação (1x/min): série temporal pra detectar GARGALO no relatório —
    // pedido esperando (ready) enquanto tem entregador livre. Usa números já calculados.
    const nowSnap = Date.now();
    if (nowSnap - lastSnapshotAt >= 60000) {
      lastSnapshotAt = nowSnap;
      const online = courierMap.size;
      const busy   = busyCourierNames.size;
      appendLog({ type: 'snapshot',
        pending: (orders.pendingOrdersByCompany || []).length,
        ready: readyOrdersCount,
        online, busy, free: Math.max(0, online - busy),
        // lat/lng/d (distância da loja em m) → o Analisador separa "aguardando na pizzaria" de
        // "parado fora sem pedido" minuto a minuto (16/12/2026).
        couriers: [...courierMap.values()].map(c => {
          const temGps = typeof c.lat === 'number' && typeof c.lng === 'number' && !(c.lat === 0 && c.lng === 0);
          const sc = storeCoords();
          return { name: c.name, status: c.status, active: c.activeOrderCount || 0,
            ...(temGps ? { lat: +c.lat.toFixed(5), lng: +c.lng.toFixed(5), d: Math.round(haversineM(c.lat, c.lng, sc.lat, sc.lng)) } : {}) };
        }),
      });
    }

    // Motores de ação (só agem se ligados no ADM; senão retornam na hora):
    applyAutoDispatch().catch(e => console.error('[AUTO-DISPATCH]', e.message));
    if (blockedCouriers.size) processBlockUnblocks().catch(e => console.error('[UNBLOCK]', e.message));
    processAutoShift().catch(e => console.error('[AUTO-SHIFT]', e.message));
    refreshCourierQueue(); // não espera — só ordena os cards, nunca trava o poll

    await refreshMerchant();
    const storeOpen   = isStoreOpenNowBRT();
    // fecha = loja fechada de verdade; se não sei o horário, cai no fallback da madrugada
    const storeClosed = storeOpen === false || (storeOpen === null && isLateNightBRT());
    const noActiveOrders = ![...courierMap.values()].some(c => c.activeOrderCount > 0);
    // "Nada pra distribuir" = nenhum pedido PRONTO esperando na fila. Não uso o total de
    // pendentes porque pedido "open" abandonado (nunca finalizou) travaria o encerrando pra sempre.
    const nothingToDispatch = readyOrdersCount === 0;

    // Encerrando: loja fechada + nada mais pra distribuir na fila (pode ter gente
    // terminando os últimos). Se cair pedido novo pra distribuir, sai sozinho desse estado.
    shiftClosing = storeClosed && nothingToDispatch;
    // Encerrado: além do acima, ninguém mais com pedido ativo (todos já terminaram/saíram).
    const idleNow = shiftClosing && noActiveOrders;
    // Duas coisas no fim de expediente, cada uma com seu disparo único por turno:
    //  (1) ALERTA de tela + push pro John  → shiftEndAlertedDate
    //  (2) MENSAGEM pros entregadores        → shiftEndMsgSentDate (só se o toggle estiver ligado)
    // Flags SEPARADAS: se o toggle "Avisar entregadores" for ligado DEPOIS do encerramento, a msg
    // ainda sai na próxima volta (antes elas dividiam a mesma flag e a msg era perdida pro turno).
    // Só declara "expediente encerrado" se a FONTE (CardápioWeb) também estiver sem pedido pendente.
    const msgPending = ((config.shiftEndMessage || {}).enabled || (config.shiftEndMessage || {}).whatsapp) && shiftEndMsgSentDate !== currentOpDate;
    // Só encerra um turno que TEVE expediente (alguém conectou nele). Sem isso, na virada das 05:00
    // o turno NOVO (loja fechada, ninguém online) era dado como "encerrado" na hora — e o aviso
    // de verdade (madrugada seguinte) não saía mais, porque a flag do dia já estava marcada.
    // E precisa ter tido MOVIMENTO no turno (loja abriu, pedido pronto ou em rota): entregador que só
    // ficou conectado pela virada não conta (bug 11/12: aviso saiu às 05:00 por causa disso).
    if (storeOpen === true || !noActiveOrders || readyOrdersCount > 0) turnoMovimentoDate = currentOpDate;
    const turnoTeveExpediente = courierOnlineSince.size > 0 && turnoMovimentoDate === currentOpDate;
    if (idleNow && turnoTeveExpediente && (shiftEndAlertedDate !== currentOpDate || msgPending) && !(await temPedidoPendenteCW())) {
      if (shiftEndAlertedDate !== currentOpDate) {
        shiftEndAlertedDate = currentOpDate;
        // Push pro John só se ele deixou ligado (notifyOwner). O alerta na tela fica sempre.
        const semCfg = config.shiftEndMessage || {};
        addAlert('shiftEnd', 'Expediente encerrado — sem pedidos pendentes.', null, {}, { push: semCfg.notifyOwner !== false });
        agendarDiariasEntregas(currentOpDate);
        dispararWebhooksFimExpediente(currentOpDate);
      }
      // Mensagem de fim de expediente pros entregadores do turno (antes de qualquer desconexão do auto-shift).
      if (((config.shiftEndMessage || {}).enabled || (config.shiftEndMessage || {}).whatsapp) && shiftEndMsgSentDate !== currentOpDate) {
        shiftEndMsgSentDate = currentOpDate;
        sendShiftEndMessages();
      }
    }
    shiftIdle = idleNow;

    // Auto-shift: encerrou o turno → desliga todo mundo (guarda a lista pra reativar no horário).
    // ⚠️ GATE em isLateNightBRT() (00:00–05:00 BRT): o estado "loja fechada + sem pedido" também
    // vale na janela do DIA e das 17h–18h ANTES de abrir — sem o gate, a função reativava às 17h
    // e minutos depois (ainda fechado, pré-abertura) re-desligava todo mundo marcando a volta pra
    // o DIA SEGUINTE, ficando num loop que derrubava quem reconectava. Só parkear no fim REAL do
    // expediente (madrugada), nunca no pré-abertura. (fix 02/10/2026)
    if (idleNow && isLateNightBRT() && (config.autoShift || {}).enabled) {
      // FONTE DA VERDADE: antes de desligar, confere o CardápioWeb (OXE MENU). Se ainda tem
      // pedido pendente recente lá (em preparo/saiu p/ entrega) — que o Foody nem vê ainda —,
      // NÃO desliga, pra nunca largar um pedido sem entregador. (fix 03/10/2026)
      if (await temPedidoPendenteCW()) {
        console.log('[AUTO-SHIFT] CardapioWeb ainda tem pedido pendente — expediente NAO acabou, nao desliga.');
      } else {
        autoShiftDisconnectAll().catch(e => console.error('[AUTO-SHIFT]', e.message));
      }
    }

    lastUpdated = Date.now();
    sessionOk   = true;
    consecutiveFailures = 0;
    // Sessão respondeu de novo → limpa qualquer alerta de cookie/instabilidade que
    // tenha ficado preso na tela. Se o poll voltou, o cookie está vivo — o card some sozinho.
    if (activeAlerts.some(a => a.type === 'cookie')) {
      activeAlerts = activeAlerts.filter(a => a.type !== 'cookie');
    }
    saveState();
  } catch (e) {
    consecutiveFailures++;
    console.error('[POLL]', e.message, `(falha ${consecutiveFailures})`);

    // Blip isolado (timeout, 5xx momentâneo, JSON quebrado num ciclo) NÃO vira
    // "cookie expirou" — só derruba a sessão se for erro de auth de verdade OU
    // se falhar 6x seguidas (~60s), aí sim é queda persistente. (3x era gatilho fácil
    // demais: o Foody dá blip curto o tempo todo e o card ficava pipocando.)
    const authLikely = isAuthError(e);
    if (authLikely || consecutiveFailures >= 6) {
      const wasOk = sessionOk;
      sessionOk = false;
      const now = Date.now();
      if (wasOk || now - lastCookieAlertAt > 30 * 60 * 1000) {
        lastCookieAlertAt = now;
        addAlert('cookie', authLikely
          ? 'Cookie do Foody expirou ou sessão caiu — abra o monitor e atualize o cookie nas Configurações!'
          : 'Monitor sem resposta do Foody há alguns ciclos — pode ser instabilidade. Se persistir, atualize o cookie.');
      }
    }
  } finally {
    pollRunning = false;
    broadcastState();
  }
}

// Reagenda a cada ciclo lendo config.pollIntervalMs, pra dar pra mudar em tempo real pelo ADM MASTER
function schedulePoll() {
  setTimeout(async () => {
    await doPoll();
    schedulePoll();
  }, Math.max(200, config.pollIntervalMs || 10000));
}
schedulePoll();

// ── Loop RÁPIDO só do máx. de entregas por entregador ──────────────────────────
// Independente do poll principal (10s): só quando o auto-dispatch está LIGADO, busca a lista
// de pedidos (endpoint leve) num intervalo próprio editável (padrão 2s), reconta os prontos,
// reaplica o máx se mudou e atualiza o cantinho na hora. Reusa courierMap (online) do poll.
// ⚠️ Cada volta é 1 chamada ao Foody — quanto menor o intervalo, mais rápido reage, mas mais
// martela a API (risco de bloqueio/queda de sessão). Piso de 200ms.
let dispatchLoopRunning = false;
function scheduleDispatchLoop() {
  const ms = Math.max(200, parseInt((config.autoDispatch || {}).intervalMs) || 2000);
  setTimeout(async () => {
    if ((config.autoDispatch || {}).enabled && config.cookie && !dispatchLoopRunning && courierMap.size > 0) {
      dispatchLoopRunning = true;
      try {
        const orders = await foodyFetch('https://app.foodydelivery.com/api/order/listbycourier');
        recomputeReadyCount(orders);
        await applyAutoDispatch();
        broadcastState(); // atualiza o chip do máx na hora
      } catch (e) { /* blip do Foody — ignora, tenta na próxima volta */ }
      finally { dispatchLoopRunning = false; }
    }
    scheduleDispatchLoop();
  }, ms);
}
scheduleDispatchLoop();

// ── Rotas HTTP ────────────────────────────────────────────────────────────────

// Pedidos que o entregador está "segurando": recebeu e não aceitou (dispatched)
// ou aceitou e não saiu (accepted). Cada um vira um card com cronômetro ao vivo.
function buildHolding() {
  const out = [];
  for (const [uid, s] of orderStageSince) {
    if (s.status === 'dispatched' || s.status === 'accepted') {
      // Já saiu da loja com o pedido (recebido OU aceito)? Então está a caminho,
      // não "segurando" — mesmo que não tenha tocado aceitar/sair no app do Foody.
      if (courierDepartedStore(s.courier)) continue;
      out.push({ uid, courier: s.courier, num: s.num, stage: s.status, since: s.since });
    }
  }
  return out;
}

function buildStatePayload() {
  return {
    configured:       !!config.cookie,
    sessionOk,
    lastUpdated,
    readyOrdersCount,
    shiftIdle,
    shiftClosing,
    storeOpen: isStoreOpenNowBRT(),
    alertMinutes:     config.alertMinutes,
    // parkedAtStore: o PONTO em que ele está parado é na loja? Aí o selo vira "aguardando" (cinza)
    // em vez de "parado" (laranja) — parado na loja é entregador esperando pedido, não é problema.
    couriers:         [...courierMap.values()].map(c => ({ ...c, parkedAtStore: isAtStore(c.stLat, c.stLng) })),
    store:            storeCoords(),        // coord da loja — pro mapa privado plotar a pizzaria + raio
    returnRadiusM:    RETURN_RADIUS_M,      // raio "voltou" (2km) — desenhado no mapa
    courierQueue:     courierQueue.map(q => q.name), // ordem da "Fila de Entregadores" do Foody
    alerts:           activeAlerts,
    holding:          buildHolding(),
    autoNudgeMissing: !!(mergedAutoMessages().missing || {}).auto,
    // Máx. de entregas por entregador — mostrado sempre no cantinho do monitor
    maxOrders:        desiredMaxOrders(),
    maxOrdersAuto:    !!(config.autoDispatch || {}).enabled,
    maxOrdersApplied: lastMaxOrdersSet,
    // Textos padrão por tipo — pro modal "alertar entregador" pré-preencher com o que o ADM editou
    nudgeDefaults:    Object.fromEntries(Object.entries(mergedAutoMessages()).map(([k, v]) => [k, v.text])),
    quickMessages:    quickMessages(), // botões rápidos do modal (editáveis pelo ADM)
    zonesCount:       (config.zones || []).length,
    serverStartedAt:  SERVER_STARTED_AT,
    version:          BUILD_VERSION,
  };
}

const RESTRICTED_PAYLOAD = { restricted: true };

app.get('/api/state', (req, res) => {
  res.json(hasDataAccess(req) ? buildStatePayload() : RESTRICTED_PAYLOAD);
});

// ── Tempo real (Server-Sent Events) ──────────────────────────────────────────

const sseClients = new Set(); // { res, access }

function broadcastState() {
  const full       = `data: ${JSON.stringify(buildStatePayload())}\n\n`;
  const restricted = `data: ${JSON.stringify(RESTRICTED_PAYLOAD)}\n\n`;
  for (const client of sseClients) client.res.write(client.access ? full : restricted);
}

app.get('/api/stream', (req, res) => {
  res.set({
    'Content-Type':  'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection':    'keep-alive',
  });
  res.flushHeaders();
  const access = hasDataAccess(req);
  const client = { res, access };
  res.write(`data: ${JSON.stringify(access ? buildStatePayload() : RESTRICTED_PAYLOAD)}\n\n`);
  sseClients.add(client);
  req.on('close', () => sseClients.delete(client));
});

// Mantém as conexões SSE vivas atrás do proxy do EasyPanel
setInterval(() => {
  for (const client of sseClients) client.res.write(':keep-alive\n\n');
}, 20 * 1000);

app.post('/api/alerts/dismiss', (req, res) => {
  if (!hasDataAccess(req)) return res.status(401).json({ ok: false }); // antes não tinha trava nenhuma
  const { id } = req.body;
  activeAlerts = activeAlerts.filter(a => a.id !== id);
  res.json({ ok: true });
});

// Cutucar entregador: manda mensagem no chat interno do Foody (mesma sessão do monitor).
// Fluxo: acha o courierUid pelo nome → cria/pega a conversa → envia a mensagem.
// Manda mensagem pro entregador no chat do Foody (reutilizável: endpoint + auto-envio)
async function sendNudgeMessage(name, message) {
  if (!config.cookie) throw new Error('Sessão do Foody não configurada.');
  const norm = s => (s || '').trim().toLowerCase();
  const list = await foodyFetch('https://app.foodydelivery.com/api/v2/conversations/couriers-for-conversation');
  const couriers = list.couriers || [];
  const match = couriers.find(c => norm(c.courierName) === norm(name))
    || couriers.find(c => norm(c.courierName).startsWith(norm(name)) || norm(name).startsWith(norm(c.courierName)));
  if (!match) throw new Error(`Entregador "${name}" não encontrado no chat do Foody.`);
  const conv = await foodyPost('https://app.foodydelivery.com/api/v2/conversations/create-or-get-conversation', { courierUid: match.courierUid });
  if (!conv.conversationUid) throw new Error('Não consegui abrir a conversa.');
  const sent = await foodyPost(`https://app.foodydelivery.com/api/v2/conversations/${conv.conversationUid}/send-message`, { body: message });
  return { courierName: match.courierName, messageUid: sent.messageUid };
}

app.post('/api/nudge', async (req, res) => {
  // Mandar msg pro entregador = só ADM (antes qualquer um na internet conseguia; decisão do John 16/12)
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'só ADM' });
  const name    = (req.body.name    || '').trim();
  const message = (req.body.message || '').trim();
  if (!name || !message) return res.status(400).json({ ok: false, error: 'Nome e mensagem são obrigatórios.' });
  try {
    const r = await sendNudgeMessage(name, message);
    console.log(`[NUDGE] "${message}" → ${r.courierName}`);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('[NUDGE]', e.message);
    res.status(502).json({ ok: false, error: e.message });
  }
});

// Envia a mensagem de fim de expediente AGORA, na mão (teste). Ignora o toggle e manda pra
// todos que trabalharam no turno. ADM MASTER. Retorna quantos e quem.
app.post('/api/admin/shift-end/test', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'só ADM MASTER' });
  try {
    const override = (typeof req.body.text === 'string') ? req.body.text.slice(0, 300) : null;
    const r = await sendShiftEndTestDetailed(override, !!req.body.whatsapp);
    console.log(`[FIM-EXPEDIENTE] teste manual → ${r.sent.length} ok, ${r.failed.length} falha(s)`);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('[FIM-EXPEDIENTE teste]', e.message);
    res.status(502).json({ ok: false, error: e.message });
  }
});

// Liga/desliga da auto-mensagem "App Desconectado" pra quem some (compat com clientes antigos;
// hoje mora em autoMessages.missing.auto — ver /api/admin/messages)
app.post('/api/config/auto-nudge', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'só ADM MASTER' });
  const enabled = !!req.body.enabled;
  config.autoMessages = { ...(config.autoMessages || {}), missing: { ...(config.autoMessages?.missing || {}), auto: enabled } };
  config.autoNudgeMissing = enabled;
  saveConfig();
  console.log(`[CONFIG] autoMessages.missing.auto = ${enabled}`);
  res.json({ ok: true, autoNudgeMissing: enabled });
});

// Mensagens padrão editáveis + liga/desliga automático (só ADM MASTER)
app.get('/api/admin/messages', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  res.json({ messages: mergedAutoMessages(), quick: quickMessages() });
});

app.post('/api/admin/messages', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  const incoming = req.body && req.body.messages;
  if (incoming && typeof incoming === 'object') {
    const next = {};
    for (const type of Object.keys(DEFAULT_AUTO_MESSAGES)) {
      const m = incoming[type];
      if (!m) continue;
      next[type] = {
        text: (typeof m.text === 'string') ? m.text.trim().slice(0, 300) : '',
        auto: !!m.auto,
        whatsapp: !!m.whatsapp,
      };
    }
    config.autoMessages = next;
    config.autoNudgeMissing = !!(next.missing && next.missing.auto); // mantém o campo legado em sincronia
  }
  // Botões rápidos do modal (lista editável de { label, text })
  if (Array.isArray(req.body.quick)) {
    config.quickMessages = req.body.quick
      .map(q => ({
        label: String(q.label || '').trim().slice(0, 40),
        text:  String(q.text  || '').trim().slice(0, 300),
      }))
      .filter(q => q.label && q.text);
  }
  saveConfig();
  const on = Object.entries(mergedAutoMessages()).filter(([, v]) => v.auto).map(([k]) => k);
  console.log(`[CONFIG] mensagens automáticas ligadas: ${on.join(', ') || 'nenhuma'} | botões rápidos: ${quickMessages().length}`);
  res.json({ ok: true, messages: mergedAutoMessages(), quick: quickMessages() });
});

// Cercas virtuais (zonas): ler e salvar. Formato: [{ id, name, polygon: [[lat,lng],...] }]
app.get('/api/zones', (req, res) => {
  if (!hasDataAccess(req)) return res.status(401).json({ zones: [] });
  res.json({ zones: config.zones || [] });
});
app.post('/api/zones', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'só ADM MASTER' });
  if (!Array.isArray(req.body.zones)) return res.status(400).json({ ok: false, error: 'zones deve ser um array' });
  config.zones = req.body.zones;
  saveConfig();
  console.log(`[CONFIG] zonas = ${config.zones.length}`);
  res.json({ ok: true, zonesCount: config.zones.length });
});

// TEMP probe — ver o ciclo de status dos pedidos ao vivo (pra calibrar os alertas)
app.get('/api/orders-debug', async (req, res) => {
  if (!adminOuLinkPrivado(req)) return res.status(401).json({ error: 'sem acesso' });
  try {
    const orders = await foodyFetch('https://app.foodydelivery.com/api/order/listbycourier');
    const byCourier = (orders.ordersByCourier || []).flatMap(co =>
      (co.orders || []).map(o => ({ courier: co.courierName, id: o.id, uid: o.uid, status: o.status, date: o.date, due: o.deliveryDueDate })));
    const pending = (orders.pendingOrdersByCompany || []).map(o => ({ id: o.id, status: o.status, customer: o.customerName }));
    res.json({ byCourier, pending });
  } catch (e) { res.json({ error: e.message }); }
});

app.get('/config', (req, res) => {
  res.json({ configured: !!config.cookie, usingEnv: !!process.env.FOODY_COOKIE });
});

// TEMP probe — espiar a "fila de entregadores" (company-connections agrega os
// couriersForDespatching = disponíveis pra receber). Só pra descobrir os campos.
app.get('/api/fila-debug', async (req, res) => {
  if (!adminOuLinkPrivado(req)) return res.status(401).json({ error: 'sem acesso' });
  try {
    const cc = await foodyFetch('https://app.foodydelivery.com/api/home-data/company-connections');
    const trk = await foodyFetch('https://app.foodydelivery.com/api/home-data/couriers-for-tracking');
    res.json({
      company_connections_keys: Object.keys(cc || {}),
      couriersForDespatching: cc.couriersForDespatching || null,
      fila_interpretada: parseCourierQueue(cc), // o que o monitor entendeu da fila (pra conferir)
      companyCourierConnectionStatus: cc.companyCourierConnectionStatus || null,
      companyConnections: cc.companyConnections || null,
      couriersForTracking_sample: (trk.couriers || [])[0] || null,
      couriersForTracking_count: (trk.couriers || []).length,
    });
  } catch (e) { res.json({ error: e.message }); }
});

// ── Sessões de ADM (16/12/2026) ─────────────────────────────────────────────────
// Antes o navegador guardava a SENHA e mandava em toda chamada: pra tirar alguém só trocando
// a senha. Agora o login (senha) gera um TOKEN por aparelho; o navegador guarda só o token.
// "Derrubar os outros aparelhos" apaga os tokens (menos o seu) sem precisar trocar a senha.
const ADMIN_SESSIONS_FILE = path.join(LOGS_DIR, 'admin-sessions.json');
let adminSessions = {}; // token → { criado, ultimo, ip, ua }
try { adminSessions = JSON.parse(fs.readFileSync(ADMIN_SESSIONS_FILE, 'utf8')) || {}; } catch (e) {}
let _sessSaveTimer = null;
function saveAdminSessions(now = false) {
  const w = () => { try { fs.writeFileSync(ADMIN_SESSIONS_FILE, JSON.stringify(adminSessions)); } catch (e) { console.error('[WRITE-FAIL sessions]', e.message); } };
  if (now) { clearTimeout(_sessSaveTimer); _sessSaveTimer = null; return w(); }
  if (!_sessSaveTimer) _sessSaveTimer = setTimeout(() => { _sessSaveTimer = null; w(); }, 30000);
}
function adminTokenOf(req) {
  return String(req.headers['x-admin-token'] || req.query.adminToken || '');
}
function criarSessaoAdmin(req) {
  const token = require('crypto').randomBytes(24).toString('hex');
  const agora = Date.now();
  adminSessions[token] = { criado: agora, ultimo: agora, ip: (req.ip || '').replace('::ffff:', ''), ua: String(req.headers['user-agent'] || '').slice(0, 160) };
  saveAdminSessions(true);
  return token;
}
function isAdmin(req) {
  const t = adminTokenOf(req);
  const s = t && adminSessions[t];
  if (!s) return false;
  const agora = Date.now();
  if (agora - s.ultimo > 60000) { s.ultimo = agora; s.ip = (req.ip || '').replace('::ffff:', ''); saveAdminSessions(); }
  return true;
}
// Chave SÓ DE LEITURA do relatório diário (n8n "Relatório de Entregas", John 21/12/2026).
// Guarda só o hash; a chave fica no workflow do n8n. Libera APENAS GET /api/analisador e /api/log.
const REPORT_KEY_SHA256 = '82f45d9b4e33f94512c4f98af588373bed3a845927da0a137723c620492c5f45';
function chaveRelatorio(req) {
  const k = req.headers['x-report-key'];
  if (!k || req.method !== 'GET') return false;
  return require('crypto').createHash('sha256').update(String(k)).digest('hex') === REPORT_KEY_SHA256;
}
// Senha digitada na hora (só a página /relatorio.html usa; ela não guarda sessão).
function senhaAdminDigitada(req) {
  const pass = req.headers['x-admin-password'] || req.query.adminPassword;
  return !!config.adminPassword && !!pass && pass === config.adminPassword;
}
function derrubarSessoesAdmin(manterToken) {
  const antes = Object.keys(adminSessions).length;
  for (const t of Object.keys(adminSessions)) if (t !== manterToken) delete adminSessions[t];
  saveAdminSessions(true);
  for (const c of [...sseClients]) { try { c.res.end(); } catch (e) {} } // painéis reconectam já sem ADM
  return antes - Object.keys(adminSessions).length;
}

function ipAllowed(req) {
  const ip = (req.ip || '').replace('::ffff:', '');
  // Cada linha pode ter um nome depois do IP ("181.213.57.150 Caixa"): só o 1º pedaço conta.
  return (config.allowedIps || []).some(l => String(l).trim().split(/[\s#]+/)[0] === ip);
}

// Token do link PRIVADO do mapa (só leitura dos dados ao vivo). Vem na query ?k= ou no header.
function validMapToken(req) {
  const t = req.query.k || req.headers['x-map-token'];
  return !!config.mapToken && t === config.mapToken;
}

// Libera os dados do painel só pra IP liberado, ADM MASTER logado, ou quem tem o link privado do mapa.
// Todo mundo abre o site — o que muda é se os dados aparecem ou não.
// ACESSO (decisão do John 16/12/2026):
//   loja (IP liberado, sem senha) → SÓ o painel ao vivo (hasDataAccess)
//   ADM (senha, de qualquer lugar) e o link privado do mapa do John → todo o resto (adminOuLinkPrivado)
function adminOuLinkPrivado(req) {
  return isAdmin(req) || validMapToken(req);
}
// ── Aparelhos da LOJA (16/12/2026) ──────────────────────────────────────────────
// O ADM, logado no PC da loja, clica "Liberar este aparelho como loja": gera um token que
// fica SÓ naquele navegador. Depois ele sai do ADM e o PC continua vendo o painel ao vivo
// (nível loja, igual IP liberado — nada de ADM). Mais preso que o IP: outro aparelho na
// mesma rede não entra. Removível pela tela ADM.
if (!Array.isArray(config.lojaDevices)) config.lojaDevices = [];
let _lojaSaveTs = 0;
function lojaDeviceOk(req) {
  const t = String(req.headers['x-loja-token'] || req.query.lojaToken || '');
  if (!t) return false;
  const d = config.lojaDevices.find(x => x.token === t);
  if (!d) return false;
  d.ultimo = Date.now(); d.ip = (req.ip || '').replace('::ffff:', '');
  if (Date.now() - _lojaSaveTs > 5 * 60000) { _lojaSaveTs = Date.now(); saveConfig(); }
  return true;
}
app.post('/api/admin/loja-devices', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, erro: 'só ADM' });
  const nome = String((req.body || {}).nome || '').trim().slice(0, 40) || 'PC da loja';
  const c = require('crypto');
  const d = { id: c.randomBytes(4).toString('hex'), token: c.randomBytes(24).toString('hex'), nome,
    criado: Date.now(), ultimo: Date.now(), ip: (req.ip || '').replace('::ffff:', ''), ua: String(req.headers['user-agent'] || '').slice(0, 160) };
  config.lojaDevices.push(d); saveConfig();
  appendLog({ type: 'loja_device_add', nome, id: d.id });
  res.json({ ok: true, token: d.token, id: d.id, nome });
});
app.get('/api/admin/loja-devices', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false });
  const meu = String(req.headers['x-loja-token'] || '');
  res.json({ ok: true, aparelhos: config.lojaDevices.map(({ token, ...d }) => ({ ...d, esteAparelho: !!meu && token === meu })) });
});
app.post('/api/admin/loja-devices/remove', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, erro: 'só ADM' });
  const id = String((req.body || {}).id || '');
  const antes = config.lojaDevices.length;
  config.lojaDevices = config.lojaDevices.filter(d => d.id !== id);
  saveConfig();
  for (const c of [...sseClients]) { try { c.res.end(); } catch (e) {} }
  appendLog({ type: 'loja_device_remove', id });
  res.json({ ok: true, removido: antes - config.lojaDevices.length });
});

function hasDataAccess(req) {
  return ipAllowed(req) || lojaDeviceOk(req) || isAdmin(req) || validMapToken(req);
}

// Diagnóstico do espelho no WhatsApp (só booleanos, sem segredo): o que está ligado e últimos envios.
app.get('/api/wa-status', (req, res) => {
  if (!adminOuLinkPrivado(req)) return res.status(401).json({ error: 'sem acesso' });
  const msgs = mergedAutoMessages();
  const tipos = {};
  for (const [t, m] of Object.entries(msgs)) tipos[t] = { foody: !!m.auto, whatsapp: !!m.whatsapp };
  const wl = config.willLate || {};
  tipos.willlate = { foody: wl.enabled !== false && wl.foodyChat === true, whatsapp: !!wl.whatsapp };
  const se = config.shiftEndMessage || {};
  tipos.shiftEnd = { foody: !!se.enabled, whatsapp: !!se.whatsapp };
  res.json({
    master: !!(config.whatsappNotify || {}).enabled,
    dias: (config.whatsappNotify || {}).days || [],
    feriados: (config.whatsappNotify || {}).extraDates || [],
    valeHoje: waDiaLiberado(),
    maxPorTurno: (config.whatsappNotify || {}).maxPorTurno ?? 5,
    zapsNoTurno: Object.fromEntries(waTurnoAtual().porEntregador),
    tokenConfigurado: !!ENTREGAS_TOKEN,
    entregasUrl: ENTREGAS_URL,
    tipos,
  });
});

// Pedidos em andamento pro MAPA (pino no destino + entregador). Coordenada vem do CardápioWeb.
app.get('/api/map-orders', (req, res) => {
  if (!adminOuLinkPrivado(req)) return res.status(401).json({ orders: [] });
  refreshOrderGeo().catch(() => {}); // não espera — completa as coords em segundo plano
  refreshGami().catch(() => {});
  // nº do pedido -> corrida do Gami ativa (parada ainda não entregue)
  const gamiPorNum = new Map();
  for (const run of gamiState.runs) for (const p of run.paradas) if (p.num && !p.entregue) gamiPorNum.set(p.num, { run, p });
  const orders = foodyMapOrders().map(({ o, courier }) => {
    const num = String(orderNumberOf(o));
    const g0 = cwGeoForNum(num);
    const cliente = String(o.customerName || '').trim().split(/\s+/)[0] || '';
    // Trava: só usa a coordenada se o 1º nome do cliente bate entre Foody e CardápioWeb
    // (garante que o nº do pedido casou com o pedido certo). Sem nome dos dois lados → aceita.
    const bate = !g0 || !g0.cliente || !cliente || g0.cliente === cliente.toLowerCase();
    const g = bate ? g0 : null;
    const gm = gamiPorNum.get(num);
    // sem coord do CW → usa a do destino no Gami (o Gami recebeu o endereço do mesmo pedido)
    const lat = g && g.lat != null ? g.lat : (gm ? gm.p.lat : null);
    const lng = g && g.lng != null ? g.lng : (gm ? gm.p.lng : null);
    return {
      num, uid: o.uid || o.id, status: o.status || null, courier, cliente,
      nomeNaoBate: !bate || undefined,
      due: orderDueMs(o),
      lat, lng,
      bairro: g ? g.bairro : (gm ? gm.p.bairro : ''), endereco: g ? g.endereco : '',
      gami: gm ? { motoboy: gm.run.motoboy, statusTxt: gm.run.statusTxt } : undefined,
    };
  });
  res.json({
    orders,
    gami: { runs: gamiState.runs, err: gamiState.err, ts: gamiState.ts || null },
    geo: { coords: [...cwGeoById.values()].filter(g => !g.miss).length, falhas: [...cwGeoById.values()].filter(g => g.miss).length, erro: cwGeoLastErr },
  });
});

// Página do MAPA privado (só pra quem tem o link com o token certo). Serve o HTML dedicado.
app.get('/m/:token', (req, res) => {
  if (!config.mapToken || req.params.token !== config.mapToken) return res.status(404).send('não encontrado');
  res.sendFile(path.join(__dirname, 'public', 'mapa.html'));
});

app.post('/config', (req, res) => {
  if (config.adminPassword && !isAdmin(req)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  if (req.body.cookie) {
    config.cookie  = req.body.cookie.trim();
    hasLoggedStart = false;
    sessionOk      = false;
    doPoll();
  }
  if (req.body.alertMinutes) {
    config.alertMinutes = parseInt(req.body.alertMinutes) || 15;
  }
  saveConfig();
  res.json({ ok: true });
});

// ── ADM MASTER (John) ─────────────────────────────────────────────────────────

app.post('/api/admin/verify', (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ ok: false });
  if (!config.adminPassword) {
    // Primeira senha cadastrada vira a senha do ADM MASTER
    config.adminPassword = password;
    saveConfig();
    return res.json({ ok: true, created: true, token: criarSessaoAdmin(req) });
  }
  if (config.adminPassword !== password) return res.json({ ok: false });
  appendLog({ type: 'admin_login', ip: (req.ip || '').replace('::ffff:', '') });
  res.json({ ok: true, token: criarSessaoAdmin(req) });
});

// Confere se o token guardado no aparelho ainda vale (o painel chama ao abrir).
app.get('/api/admin/check', (req, res) => res.json({ ok: isAdmin(req) }));

// Sai só deste aparelho.
app.post('/api/admin/logout', (req, res) => {
  const t = adminTokenOf(req);
  if (t && adminSessions[t]) { delete adminSessions[t]; saveAdminSessions(true); }
  res.json({ ok: true });
});

// Lista os aparelhos logados como ADM e derruba todos menos o seu (sem trocar a senha).
app.get('/api/admin/sessions', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false });
  const meu = adminTokenOf(req);
  res.json({ ok: true, sessoes: Object.entries(adminSessions).map(([t, s]) => ({ ...s, esteAparelho: t === meu })) });
});
app.post('/api/admin/logout-others', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, erro: 'só ADM' });
  const n = derrubarSessoesAdmin(adminTokenOf(req));
  appendLog({ type: 'admin_logout_others', derrubados: n });
  res.json({ ok: true, derrubados: n });
});

// Troca a senha do ADM (precisa da senha atual). Como o login é a própria senha guardada no
// navegador, trocar = derrubar na hora todo aparelho logado com a senha antiga. (16/12/2026)
app.post('/api/admin/password', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, erro: 'não está logado como ADM' });
  if (String((req.body || {}).senhaAtual || '') !== config.adminPassword) return res.status(401).json({ ok: false, erro: 'senha atual errada' });
  const nova = String((req.body || {}).novaSenha || '');
  if (nova.length < 6) return res.status(400).json({ ok: false, erro: 'mínimo 6 caracteres' });
  config.adminPassword = nova;
  saveConfig();
  derrubarSessoesAdmin(adminTokenOf(req)); // troca de senha também derruba os outros aparelhos
  appendLog({ type: 'admin_password_changed' });
  console.log('[ADM] senha trocada — aparelhos com a senha antiga perderam o acesso.');
  res.json({ ok: true });
});

// Webhooks do "Expediente encerrado": salva a lista de URLs (1 por linha na tela) e testa.
app.post('/api/admin/webhooks', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, erro: 'só ADM' });
  const lista = Array.isArray((req.body || {}).fimExpediente) ? req.body.fimExpediente : [];
  const urls = [...new Set(lista.map(u => String(u || '').trim()).filter(u => /^https?:\/\/\S+$/i.test(u)))].slice(0, 20);
  config.webhooks = { ...(config.webhooks || {}), fimExpediente: urls };
  saveConfig();
  res.json({ ok: true, fimExpediente: urls });
});
app.post('/api/admin/webhooks/test', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, erro: 'só ADM' });
  const resultados = await enviarWebhooksFimExpediente(payloadFimExpediente(operationalDate(), true));
  res.json({ ok: true, resultados });
});

app.get('/api/admin/visits', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  res.json({ visits });
});

app.get('/api/admin/access', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  res.json({
    allowedIps:     config.allowedIps || [],
    pollIntervalMs: config.pollIntervalMs || 10000,
    autoBlock:      config.autoBlock || { enabled: false, thresholdMin: 15, blockMin: 30 },
    autoDispatch:   config.autoDispatch || { enabled: false, max: 4 },
    autoShift:      config.autoShift || { enabled: false, reactivateAt: '17:00' },
    shiftEndMessage: config.shiftEndMessage || { enabled: false, notifyOwner: true, text: '' },
    whatsappNotify: config.whatsappNotify || { enabled: false },
    willLate:       config.willLate || { enabled: true, whatsapp: false, notAcceptedMin: 5, slaLeftMin: 10, text: '' },
    mapLink:        config.mapToken ? ('/m/' + config.mapToken) : null,  // link PRIVADO do mapa (só John)
    webhooks:       { fimExpediente: (config.webhooks || {}).fimExpediente || [], secret: (config.webhooks || {}).secret || '' },
    autoShiftPending: {
      phase:        autoShiftState.phase,
      count:        (autoShiftState.list || []).length,
      names:        (autoShiftState.list || []).map(i => i.name),
      reactivateTs: autoShiftState.reactivateTs,
    },
  });
});

app.post('/api/admin/access', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  if (Array.isArray(req.body.allowedIps)) {
    config.allowedIps = req.body.allowedIps.map(s => String(s).trim()).filter(Boolean);
  }
  if (req.body.pollIntervalMs) {
    config.pollIntervalMs = Math.max(200, parseInt(req.body.pollIntervalMs) || 10000);
  }
  if (req.body.autoBlock && typeof req.body.autoBlock === 'object') {
    const b = req.body.autoBlock;
    config.autoBlock = {
      enabled:      !!b.enabled,
      thresholdMin: Math.max(1, Math.min(120, parseInt(b.thresholdMin) || 15)),
      blockMin:     Math.max(1, Math.min(240, parseInt(b.blockMin) || 30)),
    };
  }
  if (req.body.autoDispatch && typeof req.body.autoDispatch === 'object') {
    const d = req.body.autoDispatch;
    config.autoDispatch = {
      ...config.autoDispatch,
      enabled:    !!d.enabled,
      max:        Math.max(1, Math.min(4, parseInt(d.max) || 4)),
      intervalMs: Math.max(200, Math.min(60000, parseInt(d.intervalMs) || 2000)),
    };
    lastMaxOrdersSet = null; // força reavaliar o número na próxima volta do poll
  }
  if (req.body.autoShift && typeof req.body.autoShift === 'object') {
    const s = req.body.autoShift;
    const at = /^\d{1,2}:\d{2}$/.test(String(s.reactivateAt || '')) ? s.reactivateAt : (config.autoShift?.reactivateAt || '17:00');
    config.autoShift = { enabled: !!s.enabled, reactivateAt: at };
    // Se já há lista pendente, recalcula o horário de volta com o novo valor.
    if (autoShiftState.phase === 'off') {
      autoShiftState.reactivateTs = computeReactivateTs(at);
      saveAutoShift();
    }
  }
  if (req.body.shiftEndMessage && typeof req.body.shiftEndMessage === 'object') {
    const s = req.body.shiftEndMessage;
    config.shiftEndMessage = {
      enabled:     !!s.enabled,
      notifyOwner: s.notifyOwner !== false, // padrão ON — só desliga se mandar explicitamente false
      whatsapp:    !!s.whatsapp,             // também manda no zap (sessão default, via Entregas). Padrão OFF.
      text:        (typeof s.text === 'string' && s.text.trim()) ? s.text.trim().slice(0, 300) : (config.shiftEndMessage?.text || 'Expediente encerrado. Obrigado pelo trabalho de hoje! 🌙'),
    };
  }
  if (req.body.whatsappNotify && typeof req.body.whatsappNotify === 'object') {
    const d = req.body.whatsappNotify.days;
    config.whatsappNotify = {
      enabled: !!req.body.whatsappNotify.enabled,
      days: Array.isArray(d) ? [...new Set(d.map(Number).filter(n => n >= 0 && n <= 6))] : ((config.whatsappNotify || {}).days || []),
      maxPorTurno: req.body.whatsappNotify.maxPorTurno != null
        ? Math.max(0, Math.min(50, parseInt(req.body.whatsappNotify.maxPorTurno) || 0))
        : ((config.whatsappNotify || {}).maxPorTurno ?? 5),
      extraDates: Array.isArray(req.body.whatsappNotify.extraDates)
        ? [...new Set(req.body.whatsappNotify.extraDates.map(String).filter(s => /^\d{4}-\d{2}-\d{2}$/.test(s)))].sort().slice(0, 60)
        : ((config.whatsappNotify || {}).extraDates || []),
      migrouSexFeriados: true,
      migrouZapSoPrazo: true, // migrações 1x já feitas: salvar a tela não pode refazê-las
    };
  }
  if (req.body.willLate && typeof req.body.willLate === 'object') {
    const w = req.body.willLate;
    const cur = config.willLate || {};
    const num = (v, def) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : def; };
    config.willLate = {
      enabled:        w.enabled !== false, // padrão ON — só desliga se mandar explicitamente false
      foodyChat:      !!w.foodyChat,       // manda no chat do Foody (padrão OFF desde 28/12)
      whatsappText:   (typeof w.whatsappText === 'string' && w.whatsappText.trim()) ? w.whatsappText.trim().slice(0, 300) : (cur.whatsappText || ''), // texto do zap (vazio = padrão)
      whatsapp:       !!w.whatsapp,        // espelha no zap (padrão OFF)
      notAcceptedMin: num(w.notAcceptedMin, cur.notAcceptedMin || 5),
      slaLeftMin:     num(w.slaLeftMin, cur.slaLeftMin || 10),
      text:           (typeof w.text === 'string' && w.text.trim()) ? w.text.trim().slice(0, 300) : (cur.text || '⚠️ {PEDIDO} está perto do prazo de entrega'),
    };
  }
  saveConfig();
  res.json({ ok: true });
});

// Reativar AGORA a lista pendente do auto-shift (válvula de segurança manual do ADM).
app.post('/api/admin/autoshift/reactivate', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  if (autoShiftState.phase !== 'off' || !(autoShiftState.list || []).length) {
    return res.json({ ok: true, reactivated: 0, note: 'nada pendente' });
  }
  const total = autoShiftState.list.length;
  await autoShiftReactivate().catch(e => console.error('[AUTO-SHIFT manual]', e.message));
  const left = autoShiftState.phase === 'off' ? (autoShiftState.list || []).length : 0;
  res.json({ ok: true, reactivated: total - left, remaining: left });
});

app.post('/api/track', (req, res) => {
  const ua     = req.headers['user-agent'] || '';
  const parsed = parseUserAgent(ua);
  const extra  = req.body || {};
  visits.unshift({
    ip:         (req.ip || '').replace('::ffff:', ''),
    time:       new Date().toISOString(),
    os:         parsed.os,
    browser:    parsed.browser,
    deviceType: parsed.deviceType,
    model:      parsed.model,
    screen:     extra.screen   || null,
    lang:       extra.lang     || null,
    tz:         extra.tz       || null,
    platform:   extra.platform || null,
    ua,
  });
  if (visits.length > 500) visits.length = 500;
  saveVisits();
  res.json({ ok: true });
});

app.get('/api/log', (req, res) => {
  if (!adminOuLinkPrivado(req) && !chaveRelatorio(req)) return res.status(401).json({ date: null, logs: [] });
  const date = req.query.date || operationalDate();
  // "all" = junta TODOS os dias, em ordem cronológica (pra caçar reincidente no histórico)
  if (date === 'all') {
    try {
      const files = fs.readdirSync(LOGS_DIR)
        .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      let logs = [];
      for (const f of files) {
        try { logs = logs.concat(JSON.parse(fs.readFileSync(path.join(LOGS_DIR, f), 'utf8'))); } catch (e) {}
      }
      return res.json({ date: 'all', logs });
    } catch (e) { return res.json({ date: 'all', logs: [] }); }
  }
  const file = path.join(LOGS_DIR, `${date}.json`);
  try {
    res.json({ date, logs: JSON.parse(fs.readFileSync(file, 'utf8')) });
  } catch (e) {
    res.json({ date, logs: [] });
  }
});

app.get('/api/logs', (req, res) => {
  if (!adminOuLinkPrivado(req)) return res.status(401).json({ dates: [] });
  try {
    // Só os arquivos de log diário (YYYY-MM-DD.json) — ignora config/visits/state/push-subscriptions
    const dates = fs.readdirSync(LOGS_DIR)
      .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .map(f => f.replace('.json', ''))
      .sort().reverse();
    res.json({ dates });
  } catch (e) {
    res.json({ dates: [] });
  }
});

// Pontos de Permanência: agrega os registros de parada longa (idlefree = livre / stationary =
// com pedido) já gravados nos logs diários, agrupando por proximidade (~55m) pra destacar os
// locais RECORRENTES. Filtros: ?days= (período) &tipo=livre|pedido|todos &courier=<nome>.
app.get('/api/permanencia', (req, res) => {
  if (!adminOuLinkPrivado(req)) return res.status(401).json({ spots: [], couriers: [] });
  const days = Math.min(Math.max(parseInt(req.query.days) || 30, 1), 365);
  const tipo = req.query.tipo || 'todos';
  const courier = (req.query.courier || '').trim().toLowerCase();
  // Por padrão ESCONDE as paradas na pizzaria (parado na loja = esperando pedido, normal).
  // Era o que inflava o topo da lista (centenas de "paradas" que eram só a porta da loja).
  // ?incluirLoja=1 pra ver tudo, inclusive a loja.
  const incluirLoja = req.query.incluirLoja === '1';
  let files;
  try {
    files = fs.readdirSync(LOGS_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse().slice(0, days);
  } catch (e) { return res.json({ spots: [], couriers: [] }); }

  const GRID = 0.0005; // ~55m por célula de agrupamento
  const buckets = new Map();
  const couriersSet = new Set();
  for (const f of files) {
    let logs = [];
    try { logs = JSON.parse(fs.readFileSync(path.join(LOGS_DIR, f), 'utf8')); } catch (e) { continue; }
    for (const e of logs) {
      if (e.type !== 'alert' || (e.alertType !== 'idlefree' && e.alertType !== 'stationary')) continue;
      if (typeof e.lat !== 'number' || typeof e.lng !== 'number') continue;
      if (!incluirLoja && isAtStore(e.lat, e.lng)) continue; // parada na porta da loja = normal
      const nome = e.courierName || '—';
      couriersSet.add(nome);
      const livre = e.alertType === 'idlefree';
      if (tipo === 'livre' && !livre) continue;
      if (tipo === 'pedido' && livre) continue;
      if (courier && nome.toLowerCase() !== courier) continue;
      const key = Math.round(e.lat / GRID) + ',' + Math.round(e.lng / GRID);
      let b = buckets.get(key);
      if (!b) { b = { latSum: 0, lngSum: 0, count: 0, livre: 0, pedido: 0, porEntregador: {}, primeiro: e.timestamp, ultimo: e.timestamp }; buckets.set(key, b); }
      b.latSum += e.lat; b.lngSum += e.lng; b.count++;
      if (livre) b.livre++; else b.pedido++;
      b.porEntregador[nome] = (b.porEntregador[nome] || 0) + 1;
      if (e.timestamp < b.primeiro) b.primeiro = e.timestamp;
      if (e.timestamp > b.ultimo) b.ultimo = e.timestamp;
    }
  }
  const spots = [...buckets.values()].map(b => ({
    lat: +(b.latSum / b.count).toFixed(6),
    lng: +(b.lngSum / b.count).toFixed(6),
    count: b.count, livre: b.livre, pedido: b.pedido,
    entregadores: Object.entries(b.porEntregador).sort((a, c) => c[1] - a[1]).map(([n, q]) => ({ nome: n, vezes: q })),
    primeiro: b.primeiro, ultimo: b.ultimo,
  })).sort((a, b) => b.count - a.count);
  res.json({ spots, couriers: [...couriersSet].sort(), dias: days, tipo });
});

// ── Relatório de comportamento (SÓ ADM MASTER) ─────────────────────────────────
// Lê os logs diários já gravados e produz uma análise rigorosa: por entregador
// (demora pra retornar, parado, demora pra aceitar/sair, vai atrasar, sumiços, nudges,
// bloqueios, score) + gargalos da operação (pedido esperando com entregador livre).
// IGNORA paradas na pizzaria (isAtStore) — parado na porta é normal, não é problema.
function horaBRT(iso) { const d = new Date(iso); return (d.getUTCHours() + 24 - 3) % 24; }
// Formata segundos como m:ss (ou "–" se não houver amostra). Usado nos tempos do relatório.
function fmtSecs(s) {
  if (s == null || !isFinite(s)) return '–';
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return m + ':' + String(r).padStart(2, '0');
}
function avgSecs(arr) { return (arr && arr.length) ? arr.reduce((a, b) => a + b, 0) / arr.length : null; }
function maxSecs(arr) { return (arr && arr.length) ? Math.max(...arr) : null; }

function analisarComportamento(dateArg, days, courierFilter) {
  let files = [];
  try {
    const all = fs.readdirSync(LOGS_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    if (dateArg === 'all')      files = all;
    else if (days && days > 1)  files = all.slice(-days);
    else                        files = all.filter(f => f === `${dateArg}.json`);
  } catch (e) {}

  let eventos = [];
  for (const f of files) {
    try { eventos = eventos.concat(JSON.parse(fs.readFileSync(path.join(LOGS_DIR, f), 'utf8'))); } catch (e) {}
  }
  eventos.sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));

  const porEnt = new Map();
  const getEnt = (n) => {
    let x = porEnt.get(n);
    if (!x) { x = { nome: n, idlefree: 0, stationary: 0, demoraAceitar: 0, demoraSair: 0, willlate: 0, sumico: 0, reassign: 0, nudges: 0, blocks: 0, idasEntrega: 0, acceptSecs: [], departSecs: [], deliverSecs: [], returnSecs: [], timings: [] }; porEnt.set(n, x); }
    return x;
  };
  const totaisAlerta = {};
  const porHora = {};
  const serie = [];
  let picoPendentes = 0, picoPendentesHora = null;

  for (const e of eventos) {
    const nome = (e.courierName || '').trim() || '—';
    if (e.type === 'alert') {
      const at = e.alertType;
      const naLoja = (typeof e.lat === 'number' && typeof e.lng === 'number') ? isAtStore(e.lat, e.lng) : false;
      if ((at === 'idlefree' || at === 'stationary') && naLoja) continue;
      totaisAlerta[at] = (totaisAlerta[at] || 0) + 1;
      if (['idlefree', 'stationary', 'accept', 'slow', 'depart', 'willlate', 'missing', 'dropped'].includes(at)) {
        const h = horaBRT(e.timestamp); porHora[h] = (porHora[h] || 0) + 1;
      }
      const x = getEnt(nome);
      if (at === 'idlefree') x.idlefree++;
      else if (at === 'stationary') x.stationary++;
      else if (at === 'accept' || at === 'slow') x.demoraAceitar++;
      else if (at === 'depart') x.demoraSair++;
      else if (at === 'willlate') x.willlate++;
      else if (at === 'missing' || at === 'dropped') x.sumico++;
      else if (at === 'reassigned') x.reassign++;
    } else if (e.type === 'auto_nudge')   getEnt(nome).nudges++;
    else if (e.type === 'auto_block')      getEnt(nome).blocks++;
    else if (e.type === 'status_change' && e.to === 'delivering') getEnt(nome).idasEntrega++;
    else if (e.type === 'order_timing' && typeof e.secs === 'number') {
      const x = getEnt(nome);
      if (e.metric === 'accept')       x.acceptSecs.push(e.secs);
      else if (e.metric === 'depart')  x.departSecs.push(e.secs);
      else if (e.metric === 'deliver') x.deliverSecs.push(e.secs);
      x.timings.push({ metric: e.metric, num: e.num, secs: e.secs, t: e.timestamp });
    } else if (e.type === 'return_timing' && typeof e.secs === 'number') {
      const x = getEnt(nome);
      x.returnSecs.push(e.secs);
      x.timings.push({ metric: 'return', num: e.num, secs: e.secs, t: e.timestamp });
    }
    else if (e.type === 'snapshot' || e.type === 'auto_dispatch') {
      const ready = e.ready != null ? e.ready : 0;
      const free  = e.free != null ? e.free : (e.online != null && e.busy != null ? e.online - e.busy : null);
      const pending = e.pending != null ? e.pending : null;
      serie.push({ t: e.timestamp, ready, free, pending });
      const p = pending != null ? pending : ready;
      if (p > picoPendentes) { picoPendentes = p; picoPendentesHora = horaBRT(e.timestamp); }
    }
  }

  for (const x of porEnt.values()) {
    x.score = x.idlefree * 3 + x.stationary * 2 + x.demoraAceitar * 2 + x.demoraSair * 2 + x.willlate * 2 + x.sumico * 4 + x.blocks * 1;
    x.acceptAvg = avgSecs(x.acceptSecs);   x.acceptMax = maxSecs(x.acceptSecs);
    x.departAvg = avgSecs(x.departSecs);   x.departMax = maxSecs(x.departSecs);
    x.deliverAvg = avgSecs(x.deliverSecs); x.deliverMax = maxSecs(x.deliverSecs);
    x.returnAvg = avgSecs(x.returnSecs);   x.returnMax = maxSecs(x.returnSecs);
  }
  const ranking = [...porEnt.values()].filter(x => x.nome !== '—').sort((a, b) => b.score - a.score);

  const gargalos = [];
  let win = null;
  for (const s of serie) {
    const gargalo = s.ready >= 1 && s.free != null && s.free >= 1;
    const tms = new Date(s.t).getTime();
    if (gargalo) {
      if (win && tms - win.lastMs <= 3 * 60000) {
        win.end = s.t; win.lastMs = tms; win.maxReady = Math.max(win.maxReady, s.ready);
      } else {
        if (win) gargalos.push(win);
        win = { start: s.t, end: s.t, lastMs: tms, maxReady: s.ready };
      }
    }
  }
  if (win) gargalos.push(win);
  for (const g of gargalos) {
    const a = new Date(g.start).getTime(), b = new Date(g.end).getTime();
    const paradosSet = new Set();
    for (const e of eventos) {
      if (e.type !== 'alert' || (e.alertType !== 'idlefree' && e.alertType !== 'stationary')) continue;
      if (typeof e.lat === 'number' && typeof e.lng === 'number' && isAtStore(e.lat, e.lng)) continue;
      const t = new Date(e.timestamp).getTime();
      if (t >= a - 60000 && t <= b + 60000) paradosSet.add((e.courierName || '').trim() || '—');
    }
    g.parados = [...paradosSet];
    g.durMin = Math.max(1, Math.round((b - a) / 60000));
    g.inicioBRT = String(horaBRT(g.start)).padStart(2, '0') + ':' + String(new Date(g.start).getUTCMinutes()).padStart(2, '0');
    g.fimBRT    = String(horaBRT(g.end)).padStart(2, '0') + ':' + String(new Date(g.end).getUTCMinutes()).padStart(2, '0');
  }
  gargalos.sort((a, b) => b.durMin - a.durMin);

  const horaCritica = Object.entries(porHora).sort((a, b) => b[1] - a[1])[0] || null;
  const periodo = files.length ? files[0].replace('.json', '') + (files.length > 1 ? ' → ' + files[files.length - 1].replace('.json', '') : '') : '(sem dados)';

  const json = { periodo, dias: files.length, ranking, totaisAlerta, gargalos, picoPendentes, picoPendentesHora, horaCritica: horaCritica ? { hora: +horaCritica[0], alertas: horaCritica[1] } : null, temSerie: serie.length > 0 };

  const L = [];
  L.push('## 📊 Relatório de Comportamento — Entregadores · ' + periodo);
  L.push('*Varanda\'s Pizzaria · Monitor Foody · acesso admin master*');
  L.push('');
  L.push('### 🚦 Gargalos (pedido esperando + entregador livre)');
  if (!serie.length) {
    L.push('_Sem série temporal nesse período (o snapshot de 1min começa a acumular a partir do deploy; dias antigos só têm gargalo se o auto-despacho estava ligado)._');
  } else if (!gargalos.length) {
    L.push('✅ Nenhum gargalo detectado — não houve pedido parado esperando com entregador livre.');
  } else {
    L.push('| Janela | Duração | Máx. pedidos presos | Quem estava parado |');
    L.push('|---|---|---|---|');
    for (const g of gargalos.slice(0, 15)) {
      L.push('| ' + g.inicioBRT + '–' + g.fimBRT + ' | ' + g.durMin + ' min | ' + g.maxReady + ' | ' + (g.parados.join(', ') || '—') + ' |');
    }
  }
  L.push('');
  if (picoPendentes) L.push('**Pico de pedidos esperando:** ' + picoPendentes + (picoPendentesHora != null ? ' (~' + String(picoPendentesHora).padStart(2, '0') + 'h)' : ''));
  if (horaCritica) L.push('**Horário mais crítico:** ' + String(horaCritica[0]).padStart(2, '0') + 'h (' + horaCritica[1] + ' alertas)');
  L.push('');
  L.push('### 👤 Por entregador');
  if (!ranking.length) {
    L.push('_Sem eventos de comportamento no período._');
  } else {
    L.push('| Entregador | Idas entrega | Demora retorno | Parado | Demora aceitar/sair | Vai atrasar | Sumiços | Nudges | Bloq. | Score |');
    L.push('|---|---|---|---|---|---|---|---|---|---|');
    for (const x of ranking) {
      const flag = x.score >= 20 ? '🔴 ' : x.score >= 8 ? '🟡 ' : '🟢 ';
      L.push('| ' + x.nome + ' | ' + x.idasEntrega + ' | ' + x.idlefree + ' | ' + x.stationary + ' | ' + (x.demoraAceitar + x.demoraSair) + ' | ' + x.willlate + ' | ' + x.sumico + ' | ' + x.nudges + ' | ' + x.blocks + ' | ' + flag + x.score + ' |');
    }
  }
  L.push('');
  L.push('### ⏱️ Tempos medidos (média · pior · nº de medições)');
  const comTempo = ranking.filter(x => x.acceptSecs.length || x.departSecs.length || x.deliverSecs.length || x.returnSecs.length);
  if (!comTempo.length) {
    L.push('_Sem tempos medidos no período (a medição começa a acumular a partir do deploy desta versão)._');
  } else {
    L.push('| Entregador | Pra aceite | Aceite→saída | Entrega | Retorno (2km) |');
    L.push('|---|---|---|---|---|');
    for (const x of comTempo) {
      L.push('| ' + x.nome +
        ' | ' + fmtSecs(x.acceptAvg) + ' / ' + fmtSecs(x.acceptMax) + ' · ' + x.acceptSecs.length + 'x' +
        ' | ' + fmtSecs(x.departAvg) + ' / ' + fmtSecs(x.departMax) + ' · ' + x.departSecs.length + 'x' +
        ' | ' + fmtSecs(x.deliverAvg) + ' / ' + fmtSecs(x.deliverMax) + ' · ' + x.deliverSecs.length + 'x' +
        ' | ' + fmtSecs(x.returnAvg) + ' / ' + fmtSecs(x.returnMax) + ' · ' + x.returnSecs.length + 'x |');
    }
    L.push('');
    L.push('_Em m:ss (média / pior · nº). **Pra aceite** = recebeu→aceitou · **Aceite→saída** = aceitou→saiu da loja · **Entrega** = saiu da loja→marcou entregue · **Retorno** = fim da última entrega→entrar no raio de 2km da loja._');
  }

  if (courierFilter) {
    const alvo = [...porEnt.values()].find(x => x.nome.toLowerCase() === courierFilter.toLowerCase());
    L.push('');
    L.push('### 🔍 Caso isolado — ' + courierFilter);
    if (!alvo || !alvo.timings.length) {
      L.push('_Sem medições de tempo pra "' + courierFilter + '" no período._');
    } else {
      const label = { accept: 'pra aceite', depart: 'aceite→saída', deliver: 'entrega', return: 'retorno 2km' };
      L.push('| Hora | Pedido | Medição | Tempo |');
      L.push('|---|---|---|---|');
      for (const tm of alvo.timings.slice().sort((a, b) => (a.t || '').localeCompare(b.t || ''))) {
        const hh = tm.t ? String(horaBRT(tm.t)).padStart(2, '0') + ':' + String(new Date(tm.t).getUTCMinutes()).padStart(2, '0') : '–';
        L.push('| ' + hh + ' | ' + (tm.num != null ? '#' + tm.num : '–') + ' | ' + (label[tm.metric] || tm.metric) + ' | ' + fmtSecs(tm.secs) + ' |');
      }
    }
  }

  L.push('');
  L.push('### 📈 Totais do período');
  const tt = Object.entries(totaisAlerta).map(([k, v]) => k + ' ' + v).join(' · ');
  L.push('`' + (tt || 'sem alertas') + '`');
  L.push('');
  L.push('_Obs.: paradas na pizzaria (esperando pedido) não contam. "Idas entrega" = transições pra "em entrega" (aprox.)._');

  json.markdown = L.join('\n');
  return json;
}

app.get('/api/relatorio', (req, res) => {
  if (!isAdmin(req) && !senhaAdminDigitada(req)) return res.status(401).json({ ok: false, erro: 'só admin master' });
  const date = req.query.date || operationalDate();
  const days = req.query.days ? Math.min(Math.max(parseInt(req.query.days) || 1, 1), 365) : 1;
  const courier = (req.query.courier || '').trim() || null;
  try {
    const r = analisarComportamento(date, days, courier);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('[RELATORIO]', e.message);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// ── Analisador de tempo de entrega (aba ⏱️, pedido do John 16/12/2026) ─────────
// Lê os logs diários e devolve, por ENTREGADOR e por PEDIDO, todos os tempos:
//   aceite (recebeu→aceitou), saída (aceitou→saiu), entrega (saiu→entregue), total (soma),
//   retorno (fim da última entrega→entrou no raio de 2km).
// E, pelos snapshots de 1/min (com GPS a partir de 16/12), o tempo SEM pedido dividido em:
//   aguardando na pizzaria (normal) · parado fora (anormal) · andando fora (voltando) · sem GPS.
// Aceite/saída acima de 5min (ACCEPT_DELAY_MS) = fora do normal.
function datasDoPeriodo(ate, dias) {
  const out = [];
  const base = new Date(ate + 'T12:00:00Z');
  for (let i = 0; i < dias; i++) out.push(new Date(base.getTime() - i * 86400000).toISOString().slice(0, 10));
  return out;
}
function analisarTempos(ate, dias, courierFilter) {
  const LIM = Math.round(ACCEPT_DELAY_MS / 1000);
  const filtro = courierFilter ? courierFilter.trim().toLowerCase() : null;
  const pedidos = new Map();   // data|nome|num → linha
  const ents = new Map();      // nome → acumulado
  const nomes = new Set();
  let temPosicao = false;
  const ent = nome => {
    let e = ents.get(nome);
    if (!e) {
      e = { nome, aceite: [], saida: [], entrega: [], retorno: [], total: [],
        aceiteExcesso: 0, saidaExcesso: 0, aceitesForaDoNormal: 0, saidasForaDoNormal: 0,
        tempo: { online: 0, comPedido: 0, aguardandoLoja: 0, paradoFora: 0, andandoFora: 0, semGps: 0 } };
      ents.set(nome, e);
    }
    return e;
  };
  for (const data of datasDoPeriodo(ate, dias).reverse()) {
    let logs;
    try { logs = JSON.parse(fs.readFileSync(path.join(LOGS_DIR, `${data}.json`), 'utf8')); } catch (e) { continue; }
    const ultimoPos = new Map(); // nome → {lat,lng} do snapshot anterior
    const snaps = logs.filter(e => e.type === 'snapshot');
    for (let i = 0; i < snaps.length; i++) {
      const s = snaps[i];
      const prox = snaps[i + 1];
      // dura até o próximo snapshot (máx 3min, pra buraco de servidor fora não virar hora parada)
      const dt = prox ? Math.min(180, Math.max(0, (new Date(prox.timestamp) - new Date(s.timestamp)) / 1000)) : 60;
      for (const c of s.couriers || []) {
        const nome = (c.name || '').trim();
        if (!nome) continue;
        nomes.add(nome);
        if (filtro && nome.toLowerCase() !== filtro) continue;
        const t = ent(nome).tempo;
        t.online += dt;
        const temGps = typeof c.lat === 'number' && typeof c.lng === 'number';
        if (temGps) temPosicao = true;
        if ((c.active || 0) > 0) t.comPedido += dt;
        else if (!temGps) t.semGps += dt;
        else if (typeof c.d === 'number' && c.d <= STORE_RADIUS_M) t.aguardandoLoja += dt;
        else {
          const p = ultimoPos.get(nome);
          const andou = p ? haversineM(p.lat, p.lng, c.lat, c.lng) > MOVE_THRESHOLD_M : true;
          if (andou) t.andandoFora += dt; else t.paradoFora += dt;
        }
        if (temGps) ultimoPos.set(nome, { lat: c.lat, lng: c.lng });
      }
    }
    for (const e of logs) {
      if (e.type !== 'order_timing' && e.type !== 'return_timing') continue;
      const nome = (e.courierName || '').trim();
      if (!nome) continue;
      nomes.add(nome);
      if (filtro && nome.toLowerCase() !== filtro) continue;
      const num = e.num == null ? '?' : String(e.num);
      const k = `${data}|${nome}|${num}`;
      let p = pedidos.get(k);
      if (!p) { p = { data, nome, num, inicio: null, aceite: null, saida: null, entrega: null, retorno: null }; pedidos.set(k, p); }
      const ts = new Date(e.timestamp).getTime();
      if (e.type === 'return_timing') p.retorno = e.secs;
      else if (e.metric === 'accept') { p.aceite = e.secs; p.inicio = ts - e.secs * 1000; }
      else if (e.metric === 'depart') { p.saida = e.secs; if (p.inicio == null) p.inicio = ts - e.secs * 1000; }
      else if (e.metric === 'deliver') { p.entrega = e.secs; if (p.inicio == null) p.inicio = ts - e.secs * 1000; }
    }
  }
  const linhas = [...pedidos.values()].map(p => {
    const total = (p.entrega != null) ? (p.aceite || 0) + (p.saida || 0) + p.entrega : null;
    return { ...p, total,
      aceiteForaDoNormal: p.aceite != null && p.aceite > LIM,
      saidaForaDoNormal:  p.saida  != null && p.saida  > LIM,
      inicio: p.inicio ? new Date(p.inicio).toISOString() : null };
  });
  for (const p of linhas) {
    const e = ent(p.nome);
    if (p.aceite != null) { e.aceite.push(p.aceite); if (p.aceite > LIM) { e.aceitesForaDoNormal++; e.aceiteExcesso += p.aceite - LIM; } }
    if (p.saida  != null) { e.saida.push(p.saida);   if (p.saida  > LIM) { e.saidasForaDoNormal++;  e.saidaExcesso  += p.saida  - LIM; } }
    if (p.entrega != null) e.entrega.push(p.entrega);
    if (p.retorno != null) e.retorno.push(p.retorno);
    if (p.total != null) e.total.push(p.total);
  }
  const resumo = arr => ({ media: avgSecs(arr) == null ? null : Math.round(avgSecs(arr)), pior: maxSecs(arr), n: arr.length });
  const entregadores = [...ents.values()].map(e => ({
    nome: e.nome,
    pedidos: Math.max(e.aceite.length, e.saida.length, e.entrega.length),
    aceite: resumo(e.aceite), saida: resumo(e.saida), entrega: resumo(e.entrega),
    retorno: resumo(e.retorno), total: resumo(e.total),
    aceitesForaDoNormal: e.aceitesForaDoNormal, saidasForaDoNormal: e.saidasForaDoNormal,
    aceiteExcesso: e.aceiteExcesso, saidaExcesso: e.saidaExcesso,
    tempo: Object.fromEntries(Object.entries(e.tempo).map(([k, v]) => [k, Math.round(v)])),
  })).sort((a, b) => b.pedidos - a.pedidos || a.nome.localeCompare(b.nome));
  linhas.sort((a, b) => (b.inicio || '').localeCompare(a.inicio || ''));
  return { periodo: { ate, dias }, limiteSegs: LIM, temPosicao, entregadores,
    pedidos: linhas.slice(0, 3000), couriers: [...nomes].sort() };
}

app.get('/api/analisador', (req, res) => {
  if (!isAdmin(req) && !chaveRelatorio(req)) return res.status(401).json({ ok: false, erro: 'só ADM' }); // restrito ao ADM (John, 16/12) + chave do relatório diário
  const ate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : operationalDate();
  const dias = Math.min(Math.max(parseInt(req.query.days) || 1, 1), 90);
  try {
    res.json({ ok: true, ...analisarTempos(ate, dias, (req.query.courier || '').trim() || null) });
  } catch (e) {
    console.error('[ANALISADOR]', e.message);
    res.status(500).json({ ok: false, erro: e.message });
  }
});

// Quem fez / está com um pedido específico (SÓ ADM). Busca o número na lista de pedidos por
// entregador do Foody (inclui os entregues do período).
app.get('/api/quem-fez', async (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, erro: 'só admin' });
  const alvo = String(req.query.pedido || '').replace(/\D/g, '');
  if (!alvo) return res.json({ ok: false, erro: 'informe o número do pedido' });
  let data;
  try { data = await foodyFetch('https://app.foodydelivery.com/api/order/listbycourier'); }
  catch (e) { return res.status(502).json({ ok: false, erro: 'Foody indisponível' }); }
  for (const co of (data.ordersByCourier || [])) {
    for (const o of (co.orders || [])) {
      if (String(orderNumberOf(o)) === alvo) {
        return res.json({ ok: true, pedido: alvo, entregador: (co.courierName || '').trim(), status: o.status });
      }
    }
  }
  // Fallback: o Foody só devolve em listbycourier os pedidos recentes/ativos — os mais
  // antigos do turno somem de lá. Mas o monitor registra cada atribuição (e alertas) com
  // o nº do pedido no log do dia. Procura lá e devolve o ÚLTIMO entregador visto com ele.
  const hist = acharPedidoNoHistorico(alvo);
  if (hist) return res.json({ ok: true, pedido: alvo, entregador: hist.entregador, status: 'do histórico' });
  res.json({ ok: false, pedido: alvo, erro: 'não encontrado (nem ao vivo nem no histórico dos últimos dias)' });
});

// Procura um nº de pedido no HISTÓRICO (logs diários) — varre os últimos 3 dias operacionais
// e devolve o ÚLTIMO entregador registrado com aquele pedido (cobre reatribuição). Casa pelo
// id da atribuição, pelo campo num dos alertas, ou pelo "#NNN" no texto da mensagem.
function acharPedidoNoHistorico(alvo) {
  const base = new Date(operationalDate() + 'T12:00:00Z');
  for (let i = 0; i < 3; i++) {
    const date = base.toISOString().slice(0, 10);
    base.setUTCDate(base.getUTCDate() - 1);
    let logs;
    try { logs = JSON.parse(fs.readFileSync(path.join(LOGS_DIR, `${date}.json`), 'utf8')); }
    catch (e) { continue; }
    let achado = null;
    for (const e of logs) {
      const bate =
        (e.id  != null && String(e.id).replace(/\D/g, '')  === alvo) ||
        (e.num != null && String(e.num).replace(/\D/g, '') === alvo) ||
        (typeof e.msg === 'string' && new RegExp(`#${alvo}(\\D|$)`).test(e.msg));
      if (bate && e.courierName) achado = { entregador: String(e.courierName).trim(), quando: e.timestamp, date };
    }
    if (achado) return achado;
  }
  return null;
}

// Diagnóstico do armazenamento — por que o histórico não persiste?
// Testa escrita real em logs/, lista os arquivos e mostra espaço em disco.
app.get('/api/diag', (req, res) => {
  if (!adminOuLinkPrivado(req)) return res.status(401).json({ error: 'sem acesso' });
  const out = { logsDir: LOGS_DIR };
  try { out.exists = fs.existsSync(LOGS_DIR); out.isDir = out.exists && fs.statSync(LOGS_DIR).isDirectory(); }
  catch (e) { out.statErr = e.message; }

  // Teste de escrita: grava e apaga um arquivo-sonda
  const probe = path.join(LOGS_DIR, '.write-probe');
  try { fs.writeFileSync(probe, String(SERVER_STARTED_AT)); fs.unlinkSync(probe); out.writable = true; }
  catch (e) { out.writable = false; out.writeErr = e.message; }

  try {
    const all = fs.readdirSync(LOGS_DIR);
    out.dailyFiles = all.filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    out.allFiles   = all;
  } catch (e) { out.readdirErr = e.message; }

  try { const s = fs.statfsSync(LOGS_DIR); out.diskFreeMB = Math.round(s.bavail * s.bsize / 1048576); out.diskTotalMB = Math.round(s.blocks * s.bsize / 1048576); }
  catch (e) { out.statfsErr = e.message; }

  out.lastWriteError = lastWriteError;
  out.sessionOk = sessionOk;
  out.consecutiveFailures = consecutiveFailures;
  out.lastUpdated = lastUpdated;
  out.uptimeMin = Math.floor((Date.now() - SERVER_STARTED_AT) / 60000);
  out.operationalDate = operationalDate();
  res.json(out);
});

// ── Push routes ───────────────────────────────────────────────────────────────

app.get('/api/push/vapid-key', (req, res) => {
  res.json({ publicKey: config.vapidKeys.publicKey });
});

app.post('/api/push/subscribe', (req, res) => {
  const sub = req.body;
  if (!sub?.endpoint) return res.status(400).json({ error: 'invalid' });
  if (!pushSubscriptions.find(s => s.endpoint === sub.endpoint)) {
    pushSubscriptions.push(sub);
    saveSubscriptions();
  }
  res.json({ ok: true });
});

app.delete('/api/push/subscribe', (req, res) => {
  const { endpoint } = req.body || {};
  pushSubscriptions = pushSubscriptions.filter(s => s.endpoint !== endpoint);
  saveSubscriptions();
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log('\n========================================');
  console.log('   Foody Monitor - Varandas Pizzaria');
  console.log('========================================');
  console.log(`\n  Acesse: http://localhost:${PORT}`);
  console.log(`  Cookie: ${config.cookie ? 'configurado ✓' : 'NÃO configurado ✗'}`);
  console.log('  Monitoramento 24/7: ATIVO\n');
});
