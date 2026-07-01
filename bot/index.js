import express from "express";
import OpenAI from "openai";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

const {
  EVO_BASE_URL = "http://api:8080",
  EVO_API_KEY = "",
  INSTANCE_NAME = "atendente",
  OWNER_PHONE = "5511999990000",
  LLM_BASE_URL = "https://api.z.ai/api/paas/v4",
  LLM_KEY = "",
  LLM_MODEL = "glm-4.5",
  BOT_PORT = "13001",
} = process.env;

const CONHECIMENTO = readFileSync(join(__dirname, "conhecimento.md"), "utf8");

const llm = new OpenAI({ baseURL: LLM_BASE_URL, apiKey: LLM_KEY });

const processedIds = new Set();
const MAX_CACHE = 200;

const lidMap = new Map();

const conversas = new Map();

let botGlobalAtivo = true;

function getConversa(jid) {
  if (!conversas.has(jid)) {
    conversas.set(jid, {
      jid,
      nome: "",
      telefone: null,
      lid: null,
      botAtivo: true,
      mensagens: [],
      ultimaMensagem: "",
      ultimoTimestamp: 0,
      naoLidas: 0,
    });
  }
  return conversas.get(jid);
}

function resolveNumero(remoteJid) {
  if (!remoteJid) return null;

  if (remoteJid.includes("@s.whatsapp.net")) {
    return remoteJid.replace("@s.whatsapp.net", "");
  }

  if (remoteJid.includes("@lid")) {
    const mapped = lidMap.get(remoteJid);
    if (mapped) return mapped;
    const ownerLid = lidMap.get("owner");
    if (ownerLid === remoteJid) return OWNER_PHONE;
    return null;
  }

  if (remoteJid.includes("@g.us")) return null;

  const digits = remoteJid.replace(/@.*/, "");
  if (/^\d{10,15}$/.test(digits)) return digits;

  return null;
}

function extractText(msg) {
  if (!msg) return "";
  if (msg.conversation) return msg.conversation;
  if (msg.extendedTextMessage?.text) return msg.extendedTextMessage.text;
  if (msg.imageMessage?.caption) return msg.imageMessage.caption;
  if (msg.videoMessage?.caption) return msg.videoMessage.caption;
  return "";
}

const KEYWORDS = /\b(humano|atendente|pessoa|falar\s+com)\b/i;

async function decide(texto, remetente) {
  if (KEYWORDS.test(texto)) {
    return {
      acao: "ESCALAR",
      motivo: "Cliente pediu explicitamente para falar com humano",
      resumo_cliente: texto,
      resposta: null,
    };
  }

  const conv = conversas.get(remetente);
  const historico = conv?.mensagens || [];
  const ultimas = historico.slice(-4).map(h => `${h.role === "user" ? "Cliente" : "Bot"}: ${h.content}`).join("\n");

  const system = `${CONHECIMENTO}

Voce e o atendente virtual da Pizzaria Bella. Responda com base APENAS no conhecimento acima.

Regra de acao:
- Se a pergunta pode ser respondida com o conhecimento da pizzaria: acao = "RESPONDER", coloque a resposta em "resposta".
- Se NAO pode responder (fora do cardapio, reclamacao complexa, duvida que nao consta): acao = "ESCALAR", explique em "motivo" e resuma o que o cliente quer em "resumo_cliente".

Responda APENAS com JSON valido, sem markdown, sem cercas de codigo:
{"acao":"RESPONDER"|"ESCALAR","resposta":"...","motivo":"...","resumo_cliente":"..."}`;

  try {
    const resp = await llm.chat.completions.create({
      model: LLM_MODEL,
      messages: [
        { role: "system", content: system },
        { role: "user", content: `${ultimas ? "Contexto recente:\n" + ultimas + "\n\n" : ""}Cliente diz: "${texto}"` },
      ],
      temperature: 0.3,
      max_tokens: 500,
    });

    let raw = resp.choices?.[0]?.message?.content?.trim() || "";
    raw = raw.replace(/```json\s*/gi, "").replace(/```\s*/g, "").trim();
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      const parsed = JSON.parse(match[0]);
      if (parsed.acao === "ESCALAR" || parsed.acao === "RESPONDER") return parsed;
    }
  } catch (e) {
    console.error("LLM erro:", e.message);
  }

  return {
    acao: "ESCALAR",
    motivo: "Erro ao processar com LLM — escalando por seguranca",
    resumo_cliente: texto,
    resposta: null,
  };
}

async function sendText(numero, texto) {
  if (_overrides.sendText) return _overrides.sendText(numero, texto);
  const url = `${EVO_BASE_URL}/message/sendText/${INSTANCE_NAME}`;
  const body = { number: numero, text: texto, delay: 1200 };
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 10000);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: EVO_API_KEY },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    clearTimeout(to);
    return { status: resp.status, ok: resp.ok, payload: body };
  } catch (e) {
    clearTimeout(to);
    console.error(`sendText erro (${numero}): ${e.message}`);
    return { status: 0, ok: false, payload: body, error: e.message };
  }
}

function buildOwnerMessage(remetente, decisao, mensagens) {
  const ultimas = (mensagens || []).slice(-4).map(h => `${h.role === "user" ? "Cliente" : "Bot"}: ${h.content}`).join("\n");
  const cliente = remetente.replace(/@.*/, "");
  return `🚨 Atendimento humano solicitado
Cliente: ${cliente}
Pediu: ${decisao.resumo_cliente || ""}
Motivo: ${decisao.motivo || ""}
Resumo da conversa:
${ultimas || "(sem historico)"}`;
}

async function processarMensagem(event, data) {
  if (event !== "MESSAGES_UPSERT") return null;

  const remoteJid = data?.key?.remoteJid;
  const fromMe = data?.key?.fromMe;
  const msgId = data?.key?.id;
  const texto = extractText(data?.message);

  if (!remoteJid || fromMe || !texto) return null;
  if (processedIds.has(msgId)) return null;
  processedIds.add(msgId);
  if (processedIds.size > MAX_CACHE) {
    const first = processedIds.values().next().value;
    processedIds.delete(first);
  }

  const conv = getConversa(remoteJid);
  const telefone = resolveNumero(remoteJid);

  if (data?.pushName && !conv.nome) conv.nome = data.pushName;
  if (telefone && !conv.telefone) conv.telefone = telefone;
  if (remoteJid.includes("@lid") && !conv.lid) conv.lid = remoteJid;

  if (remoteJid.includes("@lid") && telefone === OWNER_PHONE) {
    lidMap.set("owner", remoteJid);
  }

  conv.mensagens.push({ role: "user", content: texto, timestamp: Date.now() });
  conv.ultimaMensagem = texto;
  conv.ultimoTimestamp = Date.now();
  conv.naoLidas++;

  if (!conv.nome) conv.nome = telefone || remoteJid.replace(/@.*/, "");

  const botAtivo = botGlobalAtivo && conv.botAtivo;
  console.log(`[${remoteJid}] mensagem: "${texto}"${botAtivo ? "" : " [BOT OFF]"} telefone=${telefone}`);

  if (!telefone) {
    console.log(`[${remoteJid}] AVISO: nao foi possivel resolver LID → telefone`);
  }

  if (!botAtivo) {
    const dest = telefone || remoteJid;
    if (telefone) {
      const holdMsg = "🙏 Um atendente humano vai responder em instantes.";
      await sendText(telefone, holdMsg);
      conv.mensagens.push({ role: "assistant", content: holdMsg, timestamp: Date.now() });
    }
    const ownerText = buildOwnerMessage(remoteJid, { motivo: "Bot desativado nesta conversa", resumo_cliente: texto }, conv.mensagens);
    const ownerResult = await sendText(OWNER_PHONE, ownerText);
    console.log(`[${remoteJid}] ESCALAR (bot off) → dono status ${ownerResult.status}`);
    return { acao: "ESCALAR", motivo: "Bot desativado", ownerStatus: ownerResult.status };
  }

  const decideFn = _overrides.decide || decide;
  const decisao = await decideFn(texto, remoteJid);

  if (decisao.acao === "RESPONDER" && decisao.resposta) {
    const dest = telefone || remoteJid;
    const result = await sendText(dest, decisao.resposta);
    console.log(`[${remoteJid}] RESPONDER → ${dest} status ${result.status}`);
    conv.mensagens.push({ role: "assistant", content: decisao.resposta, timestamp: Date.now() });
    conv.ultimaMensagem = decisao.resposta;
    conv.ultimoTimestamp = Date.now();
    return { acao: "RESPONDER", resposta: decisao.resposta, sendResult: result };
  }

  const holdMsg = "🙏 Vou te passar com um atendente humano ja ja.";
  if (telefone) await sendText(remoteJid, holdMsg);

  const ownerText = buildOwnerMessage(remoteJid, decisao, conv.mensagens);
  const ownerResult = await sendText(OWNER_PHONE, ownerText);
  console.log(`[${remoteJid}] ESCALAR → dono (${OWNER_PHONE}) status ${ownerResult.status}`);

  conv.mensagens.push({ role: "assistant", content: holdMsg, timestamp: Date.now() });
  conv.ultimaMensagem = holdMsg;
  conv.ultimoTimestamp = Date.now();

  return {
    acao: "ESCALAR",
    motivo: decisao.motivo,
    resumo_cliente: decisao.resumo_cliente,
    ownerStatus: ownerResult.status,
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: "5mb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", instance: INSTANCE_NAME });
  });

  app.get("/", (_req, res) => {
    res.type("html").send(CHAT_HTML);
  });

  app.get("/api/status", (_req, res) => {
    res.json({ botGlobalAtivo });
  });

  app.post("/api/toggle", (_req, res) => {
    botGlobalAtivo = !botGlobalAtivo;
    console.log(`[TOGGLE GLOBAL] Bot ${botGlobalAtivo ? "ATIVADO" : "PAUSADO"}`);
    res.json({ botGlobalAtivo });
  });

  app.get("/api/conversations", (_req, res) => {
    const lista = Array.from(conversas.values())
      .sort((a, b) => b.ultimoTimestamp - a.ultimoTimestamp)
      .map(c => ({
        jid: c.jid,
        nome: c.nome,
        telefone: c.telefone,
        lid: c.lid,
        botAtivo: c.botAtivo,
        ultimaMensagem: c.ultimaMensagem,
        ultimoTimestamp: c.ultimoTimestamp,
        naoLidas: c.naoLidas,
        totalMensagens: c.mensagens.length,
      }));
    res.json({ conversas: lista, botGlobalAtivo });
  });

  app.get("/api/conversations/:jid", (req, res) => {
    const jid = decodeURIComponent(req.params.jid);
    const conv = conversas.get(jid);
    if (!conv) return res.status(404).json({ error: "Conversa nao encontrada" });
    conv.naoLidas = 0;
    res.json(conv);
  });

  app.post("/api/conversations/:jid/toggle", (req, res) => {
    const jid = decodeURIComponent(req.params.jid);
    const conv = conversas.get(jid);
    if (!conv) return res.status(404).json({ error: "Conversa nao encontrada" });
    conv.botAtivo = !conv.botAtivo;
    console.log(`[TOGGLE CONV] ${conv.nome || jid} → bot ${conv.botAtivo ? "ON" : "OFF"}`);
    res.json({ botAtivo: conv.botAtivo });
  });

  app.post("/api/conversations/:jid/send", async (req, res) => {
    const jid = decodeURIComponent(req.params.jid);
    const conv = conversas.get(jid);
    if (!conv) return res.status(404).json({ error: "Conversa nao encontrada" });
    const { texto } = req.body;
    if (!texto || !conv.telefone) return res.status(400).json({ error: "Texto ou telefone ausente" });

    const result = await sendText(conv.telefone, texto);
    conv.mensagens.push({ role: "assistant", content: texto, timestamp: Date.now() });
    conv.ultimaMensagem = texto;
    conv.ultimoTimestamp = Date.now();

    res.json({ status: result.status, ok: result.ok });
  });

  app.post("/api/resolve-lid", (req, res) => {
    const { lid, telefone } = req.body;
    if (lid && telefone) {
      lidMap.set(lid, telefone);
      const conv = conversas.get(lid);
      if (conv) conv.telefone = telefone;
      console.log(`[LID MAP] ${lid} → ${telefone}`);
      res.json({ ok: true });
    } else {
      res.status(400).json({ error: "lid e telefone obrigatorios" });
    }
  });

  app.post("/webhook", async (req, res) => {
    const body = req.body || {};
    const event = body.event;
    const data = body.data;
    if (event && event.includes("messages")) {
      console.log("[FULL WEBHOOK]", JSON.stringify(body, null, 2).substring(0, 2000));
    }
    if (!event || !data) {
      return res.status(200).json({ ok: true, ignored: true });
    }
    try {
      const normalizedEvent = (event || "").toUpperCase().replace(/\./g, "_");
      const result = await processarMensagem(normalizedEvent, data);
      res.status(200).json({ ok: true, result });
    } catch (e) {
      console.error("Webhook erro:", e.message);
      res.status(200).json({ ok: true, error: e.message });
    }
  });

  return app;
}

const CHAT_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Atendente IA — Painel</title>
<style>
* { margin:0; padding:0; box-sizing:border-box; font-family:-apple-system,system-ui,'Segoe UI',sans-serif; }
:root { --bg:#0b141a; --panel:#111b21; --panel2:#202c33; --panel3:#2a3942; --accent:#00a884; --accent-d:#008f72; --bubble-out:#005c4b; --bubble-in:#202c33; --text:#e9edef; --text2:#8696a0; --text3:#667781; --red:#f15c6d; --radius:8px; }
html,body { height:100%; overflow:hidden; background:var(--bg); color:var(--text); }

.app { display:flex; height:100vh; }

/* SIDEBAR */
.sidebar { width:30%; min-width:320px; max-width:420px; background:var(--panel); border-right:1px solid rgba(255,255,255,0.05); display:flex; flex-direction:column; }
.sidebar-header { padding:10px 16px; background:var(--panel2); display:flex; align-items:center; justify-content:space-between; border-bottom:1px solid rgba(0,0,0,0.2); }
.sidebar-header h1 { font-size:.9rem; color:var(--text2); font-weight:500; }
.global-toggle { display:flex; align-items:center; gap:6px; cursor:pointer; }
.global-toggle .dot { width:10px; height:10px; border-radius:50%; background:var(--accent); transition:.2s; }
.global-toggle.off .dot { background:var(--red); }
.global-toggle span { font-size:.75rem; color:var(--text2); }

.conv-list { flex:1; overflow-y:auto; }
.conv-item { padding:12px 16px; display:flex; gap:12px; cursor:pointer; border-bottom:1px solid rgba(255,255,255,0.03); transition:background .15s; }
.conv-item:hover { background:var(--panel2); }
.conv-item.active { background:var(--panel2); }
.avatar { width:44px; height:44px; border-radius:50%; background:var(--panel3); display:flex; align-items:center; justify-content:center; font-size:1.1rem; flex-shrink:0; }
.avatar.on { background:var(--accent); color:#fff; }
.avatar.off { background:var(--red); color:#fff; }
.conv-info { flex:1; min-width:0; }
.conv-top { display:flex; justify-content:space-between; align-items:baseline; }
.conv-name { font-size:.9rem; font-weight:500; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.conv-time { font-size:.7rem; color:var(--text3); flex-shrink:0; margin-left:8px; }
.conv-msg { font-size:.8rem; color:var(--text2); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin-top:2px; }
.conv-badge { display:inline-block; min-width:20px; height:20px; background:var(--accent); color:#fff; font-size:.7rem; border-radius:10px; text-align:center; line-height:20px; padding:0 6px; }

/* CHAT PANEL */
.chat-panel { flex:1; display:flex; flex-direction:column; background:var(--bg); }
.chat-empty { flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; color:var(--text3); gap:8px; }
.chat-empty .icon { font-size:3rem; opacity:.3; }

.chat-header { padding:10px 16px; background:var(--panel2); display:flex; align-items:center; gap:12px; border-bottom:1px solid rgba(0,0,0,0.2); }
.chat-header .avatar { width:40px; height:40px; font-size:1rem; }
.chat-header-info { flex:1; }
.chat-header-name { font-size:.9rem; font-weight:500; }
.chat-header-sub { font-size:.72rem; color:var(--text2); }
.chat-toggle-btn { padding:6px 14px; border:none; border-radius:20px; font-size:.75rem; font-weight:600; cursor:pointer; transition:.2s; }
.chat-toggle-btn.on { background:var(--accent); color:#fff; }
.chat-toggle-btn.on:hover { background:var(--accent-d); }
.chat-toggle-btn.off { background:var(--red); color:#fff; }

.chat-messages { flex:1; overflow-y:auto; padding:16px 8%; display:flex; flex-direction:column; gap:4px; background-image:linear-gradient(rgba(11,20,26,0.95),rgba(11,20,26,0.95)); }
.bubble { max-width:65%; padding:8px 12px; border-radius:8px; font-size:.85rem; line-height:1.4; word-break:break-word; position:relative; }
.bubble.user { background:var(--bubble-in); align-self:flex-start; border-top-left-radius:0; }
.bubble.bot { background:var(--bubble-out); align-self:flex-end; border-top-right-radius:0; }
.bubble-time { font-size:.65rem; color:rgba(255,255,255,0.45); text-align:right; margin-top:2px; }
.msg-date { text-align:center; font-size:.7rem; color:var(--text3); margin:8px 0; }

.chat-input { padding:10px 16px; background:var(--panel2); display:flex; gap:8px; align-items:center; }
.chat-input input { flex:1; background:var(--panel3); border:none; border-radius:8px; padding:10px 14px; color:var(--text); font-size:.85rem; outline:none; }
.chat-input input::placeholder { color:var(--text3); }
.chat-input button { background:var(--accent); color:#fff; border:none; border-radius:50%; width:40px; height:40px; font-size:1.1rem; cursor:pointer; display:flex; align-items:center; justify-content:center; transition:.2s; }
.chat-input button:hover { background:var(--accent-d); }
.chat-input button:disabled { background:var(--panel3); color:var(--text3); cursor:not-allowed; }

.unresolved-lid { background:rgba(241,92,109,0.15); border:1px solid var(--red); border-radius:8px; padding:10px 14px; margin:8px 8%; font-size:.8rem; color:var(--red); display:flex; gap:8px; align-items:center; }
.unresolved-lid input { flex:1; background:var(--panel); border:1px solid var(--red); border-radius:4px; padding:4px 8px; color:var(--text); font-size:.8rem; }
.unresolved-lid button { background:var(--red); color:#fff; border:none; border-radius:4px; padding:4px 10px; font-size:.75rem; cursor:pointer; }

::-webkit-scrollbar { width:6px; }
::-webkit-scrollbar-track { background:transparent; }
::-webkit-scrollbar-thumb { background:rgba(255,255,255,0.1); border-radius:3px; }

@media (max-width:768px) {
  .sidebar { width:100%; max-width:none; }
  .sidebar.hide-mobile { display:none; }
  .chat-panel.hide-mobile { display:none; }
}
</style>
</head>
<body>
<div class="app">
  <div class="sidebar" id="sidebar">
    <div class="sidebar-header">
      <h1>💬 Atendente IA</h1>
      <div class="global-toggle" id="globalToggle" onclick="toggleGlobal()">
        <span id="globalText">BOT ON</span>
        <div class="dot"></div>
      </div>
    </div>
    <div class="conv-list" id="convList"></div>
  </div>

  <div class="chat-panel" id="chatPanel">
    <div class="chat-empty" id="chatEmpty">
      <div class="icon">💬</div>
      <p>Selecione uma conversa</p>
    </div>
    <div id="chatContent" style="display:none;flex-direction:column;height:100%;">
      <div class="chat-header" id="chatHeader"></div>
      <div class="chat-messages" id="chatMessages"></div>
      <div id="lidWarning"></div>
      <div class="chat-input">
        <input type="text" id="msgInput" placeholder="Digite uma mensagem..." onkeydown="if(event.key==='Enter')sendManual()">
        <button onclick="sendManual()">➤</button>
      </div>
    </div>
  </div>
</div>
<script>
let currentJid = null;
let pollTimer = null;

async function api(path, opts={}) {
  const r = await fetch(path, {headers:{'Content-Type':'application/json'}, ...opts});
  return r.json();
}

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) {
    return d.toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'});
  }
  return d.toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit'});
}

async function loadConversations() {
  const data = await api('/api/conversations');
  const list = document.getElementById('convList');
  const gt = document.getElementById('globalToggle');
  const gtText = document.getElementById('globalText');

  if (data.botGlobalAtivo) { gt.classList.remove('off'); gtText.textContent='BOT ON'; }
  else { gt.classList.add('off'); gtText.textContent='BOT OFF'; }

  if (!data.conversas || data.conversas.length === 0) {
    list.innerHTML = '<div style="padding:40px;text-align:center;color:var(--text3);font-size:.8rem;">Nenhuma conversa ainda.<br>Envie uma mensagem no WhatsApp.</div>';
    return;
  }

  list.innerHTML = data.conversas.map(c => {
    const initials = (c.nome||'?')[0].toUpperCase();
    const cls = c.botAtivo && data.botGlobalAtivo ? 'on' : 'off';
    const badge = c.naoLidas > 0 ? '<span class="conv-badge">'+c.naoLidas+'</span>' : '';
    return '<div class="conv-item'+(c.jid===currentJid?' active':'')+'" onclick="selectConv(\\''+encodeURIComponent(c.jid)+'\\')">'
      + '<div class="avatar '+cls+'">'+initials+'</div>'
      + '<div class="conv-info">'
      + '<div class="conv-top"><span class="conv-name">'+escHtml(c.nome)+'</span><span class="conv-time">'+fmtTime(c.ultimoTimestamp)+'</span></div>'
      + '<div class="conv-msg">'+escHtml(c.ultimaMensagem||'(sem mensagens)')+'</div>'
      + '</div>'+badge+'</div>';
  }).join('');
}

async function selectConv(jidEnc) {
  currentJid = decodeURIComponent(jidEnc);
  const conv = await api('/api/conversations/'+jidEnc);

  document.getElementById('chatEmpty').style.display='none';
  document.getElementById('chatContent').style.display='flex';

  const isOn = conv.botAtivo;
  const hdr = document.getElementById('chatHeader');
  const initials = (conv.nome||'?')[0].toUpperCase();
  const cls = isOn ? 'on' : 'off';
  hdr.innerHTML = '<div class="avatar '+cls+'">'+initials+'</div>'
    + '<div class="chat-header-info">'
    + '<div class="chat-header-name">'+escHtml(conv.nome)+'</div>'
    + '<div class="chat-header-sub">'+(conv.telefone||conv.lid||'sem telefone')+'</div>'
    + '</div>'
    + '<button class="chat-toggle-btn '+(isOn?'on':'off')+'" onclick="toggleConv(\\''+jidEnc+'\\')">'
    + (isOn ? '🤖 BOT ON' : '⏸️ BOT OFF')
    + '</button>';

  const msgs = document.getElementById('chatMessages');
  let html = '';
  let lastDate = '';
  for (const m of conv.mensagens) {
    const d = new Date(m.timestamp);
    const dateStr = d.toLocaleDateString('pt-BR',{day:'2-digit',month:'long'});
    if (dateStr !== lastDate) { html += '<div class="msg-date">'+dateStr+'</div>'; lastDate = dateStr; }
    html += '<div class="bubble '+(m.role==='user'?'user':'bot')+'">'
      + escHtml(m.content)
      + '<div class="bubble-time">'+fmtTime(m.timestamp)+'</div></div>';
  }
  msgs.innerHTML = html;
  msgs.scrollTop = msgs.scrollHeight;

  const lw = document.getElementById('lidWarning');
  if (conv.lid && !conv.telefone) {
    lw.innerHTML = '<div class="unresolved-lid">⚠️ LID sem telefone: '+escHtml(conv.lid)+'<input type="text" id="lidPhone" placeholder="5511..."><button onclick="resolveLid(\\''+jidEnc+'\\')">Salvar</button></div>';
  } else {
    lw.innerHTML = '';
  }

  loadConversations();
}

async function toggleConv(jidEnc) {
  await api('/api/conversations/'+jidEnc+'/toggle', {method:'POST'});
  selectConv(jidEnc);
}

async function toggleGlobal() {
  await api('/api/toggle', {method:'POST'});
  loadConversations();
  if (currentJid) selectConv(encodeURIComponent(currentJid));
}

async function sendManual() {
  const input = document.getElementById('msgInput');
  const texto = input.value.trim();
  if (!texto || !currentJid) return;
  input.value = '';
  await api('/api/conversations/'+encodeURIComponent(currentJid)+'/send', {
    method:'POST', body: JSON.stringify({texto})
  });
  selectConv(encodeURIComponent(currentJid));
}

async function resolveLid(jidEnc) {
  const phone = document.getElementById('lidPhone').value.trim();
  if (!phone) return;
  await api('/api/resolve-lid', {method:'POST', body:JSON.stringify({lid:decodeURIComponent(jidEnc), telefone:phone})});
  selectConv(jidEnc);
}

function escHtml(s) {
  if (!s) return '';
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function startPolling() {
  loadConversations();
  pollTimer = setInterval(() => {
    loadConversations();
    if (currentJid) {
      const jidEnc = encodeURIComponent(currentJid);
      selectConv(jidEnc);
    }
  }, 3000);
}

startPolling();
</script>
</body>
</html>`;

const _overrides = {};
export function _setOverride(key, fn) { _overrides[key] = fn; }
export function _clearOverrides() { for (const k in _overrides) delete _overrides[k]; }

export { decide, extractText, sendText, buildOwnerMessage, processarMensagem, createApp, KEYWORDS, CONHECIMENTO };

if (process.argv[1] && process.argv[1].endsWith("index.js")) {
  const app = createApp();
  app.listen(parseInt(BOT_PORT), () => {
    console.log(`Bot rodando na porta ${BOT_PORT}`);
    console.log(`  Instancia: ${INSTANCE_NAME} | Dono: ${OWNER_PHONE}`);
    console.log(`  LLM: ${LLM_MODEL} @ ${LLM_BASE_URL}`);
    console.log(`  Webhook: POST http://bot:${BOT_PORT}/webhook`);
    console.log(`  Painel: http://localhost:${BOT_PORT}`);
  });
}
