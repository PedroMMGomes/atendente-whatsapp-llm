import { test, describe, beforeEach } from "node:test";
import assert from "node:assert";
import { extractText, buildOwnerMessage, KEYWORDS, processarMensagem, _setOverride, _clearOverrides } from "../index.js";

describe("extractText", () => {
  test("extrai texto de conversation", () => {
    assert.equal(extractText({ conversation: "Olá!" }), "Olá!");
  });

  test("extrai texto de extendedTextMessage", () => {
    assert.equal(extractText({ extendedTextMessage: { text: "Link aqui" } }), "Link aqui");
  });

  test("extrai caption de imageMessage", () => {
    assert.equal(extractText({ imageMessage: { caption: "Foto" } }), "Foto");
  });

  test("retorna vazio para null", () => {
    assert.equal(extractText(null), "");
  });

  test("retorna vazio para mensagem sem texto", () => {
    assert.equal(extractText({ audioMessage: {} }), "");
  });
});

describe("KEYWORDS — fast-path de escalonamento", () => {
  test("detecta 'humano'", () => {
    assert.ok(KEYWORDS.test("quero falar com humano"));
  });

  test("detecta 'atendente'", () => {
    assert.ok(KEYWORDS.test("pode me passar com o atendente?"));
  });

  test("detecta 'falar com'", () => {
    assert.ok(KEYWORDS.test("falar com alguém"));
  });

  test("detecta 'pessoa'", () => {
    assert.ok(KEYWORDS.test("quero uma pessoa real"));
  });

  test("não detecta pergunta normal", () => {
    assert.equal(KEYWORDS.test("qual o horário?"), false);
  });

  test("não detecta 'gostaria de uma pizza'", () => {
    assert.equal(KEYWORDS.test("gostaria de uma pizza"), false);
  });
});

describe("buildOwnerMessage", () => {
  const decisao = {
    acao: "ESCALAR",
    motivo: "Cliente perguntou sobre pizza sem glúten — não trabalhamos com isso",
    resumo_cliente: "Tem pizza sem glúten?",
  };
  const historico = [
    { role: "user", content: "Oi" },
    { role: "assistant", content: "Olá! Como posso ajudar?" },
    { role: "user", content: "Tem pizza sem glúten?" },
  ];

  const msg = buildOwnerMessage("551188887777@s.whatsapp.net", decisao, historico);

  test("inclui número do cliente limpo", () => {
    assert.ok(msg.includes("551188887777"));
    assert.equal(msg.includes("@s.whatsapp.net"), false);
  });

  test("inclui resumo_cliente", () => {
    assert.ok(msg.includes("Tem pizza sem glúten?"));
  });

  test("inclui motivo", () => {
    assert.ok(msg.includes("sem glúten"));
  });

  test("inclui histórico recente", () => {
    assert.ok(msg.includes("Olá! Como posso ajudar?"));
  });

  test("tem emoji de alerta", () => {
    assert.ok(msg.includes("🚨"));
  });
});

describe("processarMensagem — fluxo ESCALAR (fora do conhecimento)", () => {
  const sendTextCalls = [];

  beforeEach(() => {
    sendTextCalls.length = 0;
    _clearOverrides();
    _setOverride("decide", async () => ({
      acao: "ESCALAR",
      motivo: "Pizza sem glúten não disponível",
      resumo_cliente: "Tem pizza sem glúten?",
      resposta: null,
    }));
    _setOverride("sendText", async (numero, texto) => {
      sendTextCalls.push({ numero, texto });
      return { status: 200, ok: true, payload: { number: numero, text: texto } };
    });
  });

  test("ESCALAR: chama sendText para cliente (hold) + dono (contexto)", async () => {
    const fakeWebhook = {
      event: "MESSAGES_UPSERT",
      data: {
        key: { remoteJid: "551188887777@s.whatsapp.net", fromMe: false, id: "msg-test-001" },
        message: { conversation: "Tem pizza sem glúten?" },
      },
    };

    const result = await processarMensagem(fakeWebhook.event, fakeWebhook.data);

    assert.equal(result.acao, "ESCALAR");
    assert.equal(sendTextCalls.length, 2);

    const clienteCall = sendTextCalls.find(c => c.numero === "551188887777@s.whatsapp.net");
    assert.ok(clienteCall, "deve chamar sendText para o cliente");
    assert.ok(clienteCall.texto.includes("🙏"), "hold msg deve ter emoji");

    const ownerCall = sendTextCalls.find(c => c.numero !== "551188887777@s.whatsapp.net");
    assert.ok(ownerCall, "deve chamar sendText para o OWNER_PHONE");
    assert.ok(ownerCall.texto.includes("Tem pizza sem glúten?"), "payload ao dono deve incluir resumo_cliente");
    assert.ok(ownerCall.texto.includes("sem glúten"), "payload ao dono deve incluir motivo");
  });

  test("ESCALAR: ignora fromMe (não processa próprias mensagens)", async () => {
    const fakeWebhook = {
      event: "MESSAGES_UPSERT",
      data: {
        key: { remoteJid: "551188887777@s.whatsapp.net", fromMe: true, id: "msg-test-002" },
        message: { conversation: "oi" },
      },
    };

    const result = await processarMensagem(fakeWebhook.event, fakeWebhook.data);
    assert.equal(result, null);
    assert.equal(sendTextCalls.length, 0);
  });

  test("ESCALAR: dedup por message id (não reprocessa)", async () => {
    const fakeWebhook = {
      event: "MESSAGES_UPSERT",
      data: {
        key: { remoteJid: "5511999998888@s.whatsapp.net", fromMe: false, id: "msg-dedup-001" },
        message: { conversation: "falar com humano" },
      },
    };

    await processarMensagem(fakeWebhook.event, fakeWebhook.data);
    const calls1 = sendTextCalls.length;
    const result2 = await processarMensagem(fakeWebhook.event, fakeWebhook.data);

    assert.equal(result2, null);
    assert.equal(sendTextCalls.length, calls1, "não deve chamar sendText na segunda vez");
  });
});

describe("processarMensagem — fluxo RESPONDER (dentro do conhecimento)", () => {
  beforeEach(() => {
    _clearOverrides();
    _setOverride("decide", async () => ({
      acao: "RESPONDER",
      resposta: "Funcionamos de segunda a quinta das 18h às 23h!",
      motivo: null,
      resumo_cliente: null,
    }));
    _setOverride("sendText", async (numero, texto) => ({
      status: 200, ok: true, payload: { number: numero, text: texto },
    }));
  });

  test("RESPONDER: chama sendText apenas para o cliente", async () => {
    const fakeWebhook = {
      event: "MESSAGES_UPSERT",
      data: {
        key: { remoteJid: "551188887777@s.whatsapp.net", fromMe: false, id: "msg-resp-001" },
        message: { conversation: "qual horário?" },
      },
    };

    const result = await processarMensagem(fakeWebhook.event, fakeWebhook.data);
    assert.equal(result.acao, "RESPONDER");
    assert.ok(result.resposta.includes("18h"));
  });
});
