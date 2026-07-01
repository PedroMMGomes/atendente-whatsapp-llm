<p align="center">
  <img src="readme-hero.png" alt="atendente-whatsapp-llm — bot com escalonamento humano" width="100%">
</p>

<h1 align="center">🤖 Atendente de WhatsApp com LLM + Escalonamento Humano</h1>
<p align="center"><strong>Bot que responde automaticamente via LLM e escala para um humano quando não sabe — levando o contexto da conversa.</strong></p>

<p align="center">
  <img alt="status" src="https://img.shields.io/badge/status-produção-22D3EE?style=flat-square">
  <img alt="runtime" src="https://img.shields.io/badge/runtime-Node.js-339933?logo=node.js&logoColor=white&style=flat-square">
  <img alt="gateway" src="https://img.shields.io/badge/gateway-Evolution%20API-0E7490?style=flat-square">
  <img alt="LLM" src="https://img.shields.io/badge/LLM-GLM%204.5%20%2F%20OpenAI-412991?style=flat-square">
  <img alt="testes" src="https://img.shields.io/badge/testes-20%2F20-brightgreen?style=flat-square">
  <img alt="docker" src="https://img.shields.io/badge/docker-5%20serviços-2496ED?logo=docker&logoColor=white&style=flat-square">
</p>

---

# 🤖 Atendente de WhatsApp com Evolution API + LLM + Escalonamento Humano

Bot de WhatsApp que responde automaticamente usando um LLM (base de conhecimento) e escala para um humano quando não sabe responder — levando o contexto da conversa.

## ⚡ Quick start

```bash
# 1. Copie e edite o .env
cp .env.example .env
# Edite .env: coloque suas chaves de API (LLM), número do dono, etc.

# 2. Suba tudo
docker compose up -d

# 3. Verifique se a API está no ar
curl http://localhost:18080

# 4. Crie a instância WhatsApp
curl -X POST http://localhost:18080/instance/create \
  -H "Content-Type: application/json" \
  -H "apikey: $AUTHENTICATION_API_KEY" \
  -d '{"instanceName":"atendente","qrcode":true}'

# 5. Conecte (pegue o QR code)
curl http://localhost:18080/instance/connect/atendente \
  -H "apikey: $AUTHENTICATION_API_KEY"

# 6. Configure o webhook → bot
curl -X POST http://localhost:18080/webhook/set/atendente \
  -H "Content-Type: application/json" \
  -H "apikey: $EVO_API_KEY" \
  -d '{"webhook":{"url":"http://bot:13001/webhook","webhookEvents":["MESSAGES_UPSERT","CONNECTION_UPDATE","QRCODE_UPDATED"],"webhookBase64":true}}'

# 7. Leia o QR code no Evolution Manager UI
#    Abra http://localhost:13000 no navegador

# 8. Escaneie o QR com o WhatsApp do número secundário
```

## 🏗️ Arquitetura

```
WhatsApp ←→ Evolution API (Baileys) ←→ Bot (Node) ←→ LLM
                                           ↓
                                   RESPONDER → cliente
                                   ESCALAR  → cliente (hold) + dono (contexto)
```

| Serviço | Porta host | Porta container | Função |
|---------|-----------|-----------------|--------|
| Evolution API | 18080 | 8080 | Gateway WhatsApp |
| Manager UI | 13000 | 80 | Interface admin + QR |
| Bot | 13001 | 13001 | Webhook → LLM → resposta/escala |
| Postgres | 15432 | 5432 | Persistência |
| Redis | 16379 | 6379 | Cache |

## 🧠 Como o bot decide

1. **Fast-path palavra-chave:** se a mensagem contém `humano`, `atendente`, `pessoa`, `falar com` → **ESCALAR** direto.
2. **LLM decide:** envia a mensagem + base de conhecimento ao LLM, que retorna JSON:
   ```json
   {"acao":"RESPONDER","resposta":"..."}
   ```
   ou
   ```json
   {"acao":"ESCALAR","motivo":"...","resumo_cliente":"..."}
   ```
3. **RESPONDER:** envia a resposta ao cliente.
4. **ESCALAR:** (a) avisa o cliente ("🙏 Vou te passar com um atendente"), (b) notifica o dono com nº do cliente, motivo, resumo e últimas mensagens.

## ⚠️ Risco de banimento

Evolution API usa **Baileys** (API não-oficial do WhatsApp). Use **número secundário** e mantenha ritmo humano (com `delay` nas mensagens). Não faça broadcast frio.

## 🧪 Testes

```bash
cd bot && npm test
```

## 📁 Estrutura

```
projeto/
├─ docker-compose.yml    # 5 serviços (api, manager, postgres, redis, bot)
├─ .env.example          # template de configuração
└─ bot/
   ├─ index.js           # servidor webhook + lógica decide/escalar
   ├─ conhecimento.md    # base de conhecimento (Pizzaria Bella demo)
   ├─ Dockerfile
   ├─ package.json
   └─ test/
      └─ escalar.test.js # testes do fluxo ESCALAR/RESPONDER
```

---

<sub>Capa: OpenAI gpt-image-2.</sub>
