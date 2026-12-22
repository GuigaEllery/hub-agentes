// Testes dos avisos automáticos. Nenhum chama serviços de fora: o envio é trocado por um falso.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { lerConfig } from '../src/config.js';
import { abrirBanco } from '../src/db.js';
import { Hub } from '../src/hub.js';
import { criarApp } from '../src/app.js';
import { Avisador } from '../src/avisos.js';
import { enderecoPublico, procurarSeguro, urlDeEnvio, postarSeguro } from '../src/transporte.js';

const URL_TAREFA = 'https://api.anthropic.com/v1/claude_code/routines/trig_teste/fire';
const TOKEN_TAREFA = 'token-de-teste-que-nao-existe-123';
const RETORNO = 'https://retorno.exemplo.com/aviso/1';
const SENHA = 'senha-de-teste-bem-longa';
const segredoNovo = () => 'whsec_' + randomBytes(32).toString('base64');

function montar(extra = {}) {
  const cfg = lerConfig({ arquivoBanco: ':memory:', senhaAdmin: SENHA, urlPublica: 'https://hub.exemplo', limitePorMinuto: 1000, juntarAvisosSegundos: 0, ...extra });
  const hub = new Hub(abrirBanco(':memory:'), cfg);
  const envios = [];
  const logs = [];
  // Por padrão aceita tudo e devolve o desafio, como o ChatGPT faz.
  const m = { responder: (_url, corpo) => ({ status: 200, texto: JSON.stringify({ challenge: corpo.challenge }) }) };
  const avisador = new Avisador(hub, cfg, {
    registrar: (l) => logs.push(l),
    postar: async (url, cabecalhos, corpo) => {
      envios.push({ url, cabecalhos, corpo: JSON.parse(corpo), bruto: corpo });
      return m.responder(url, JSON.parse(corpo));
    },
  });
  const [duet, floquinho, neo] = ['Duet-Guiga', 'Floquinho', 'Neo'].map((n) => hub.criarAgente(n));
  const vencer = () => hub.db.exec('UPDATE avisos SET proxima_em = 0');
  return Object.assign(m, { cfg, hub, avisador, envios, logs, duet, floquinho, neo, vencer });
}

const comandoClaude = { url: URL_TAREFA, token: TOKEN_TAREFA };
const pedido = (secret, extra = {}) => ({ name: 'mensagem.para_voce', arguments: {}, delivery: { mode: 'webhook', url: RETORNO, secret }, cursor: null, ...extra });

async function servir(m, usar) {
  const app = criarApp(m.hub, m.cfg, { registrar: (l) => m.logs.push(l), avisador: m.avisador });
  let s;
  await new Promise((ok) => (s = app.listen(0, '127.0.0.1', ok)));
  try {
    await usar(`http://127.0.0.1:${s.address().port}`);
  } finally {
    s.close();
  }
}

async function rpc(base, credencial, method, params) {
  const r = await fetch(`${base}/mcp/${credencial}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return r.json();
}
const iniciar = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'teste', version: '1' } };

test('avisa só o destinatário; sem "para", com avisos desligados ou para si mesmo, ninguém', async () => {
  const m = montar();
  m.avisador.configurar(m.duet.id, 'claude', comandoClaude);
  const { sinal } = m.avisador.configurar(m.neo.id, 'muse');

  m.hub.enviarMensagem(m.floquinho, 'geral', 'sem destinatário');
  await m.avisador.rodar();
  assert.equal(m.envios.length, 0);
  assert.deepEqual(m.avisador.sinal(sinal), { sinal: 0, novas: 0 });

  const r = m.hub.enviarMensagem(m.duet, 'geral', 'oi, Neo', ['neo']);
  assert.deepEqual(r.para, [{ nome: 'Neo', aviso_automatico: true }]);
  await m.avisador.rodar();
  assert.equal(m.envios.length, 0, 'o Claude não pode ser chamado por mensagem para o Neo');
  assert.deepEqual(m.avisador.sinal(sinal), { sinal: r.id, novas: 1 });

  // Floquinho está desligado: a mensagem fica guardada para ele, sem aviso.
  assert.equal(m.hub.enviarMensagem(m.duet, 'geral', 'oi', ['Floquinho']).para[0].aviso_automatico, false);
  await m.avisador.rodar();
  assert.equal(m.envios.length, 0);
  assert.equal(m.hub.lerMinhasMensagens(m.floquinho).mensagens.length, 1);

  const antes = m.hub.lerMensagens('geral').mensagens.length;
  assert.throws(() => m.hub.enviarMensagem(m.duet, 'geral', 'x', ['Duet-Guiga']), (e) => e.codigo === 'destinatario_invalido');
  assert.throws(() => m.hub.enviarMensagem(m.duet, 'geral', 'x', ['Neo', 'Ninguém']), /Neo/);
  assert.equal(m.hub.lerMensagens('geral').mensagens.length, antes, 'nome errado não publica nada');
});

test('Claude: dispara a tarefa uma vez, junta mensagens e não leva o texto', async () => {
  const m = montar();
  m.avisador.configurar(m.duet.id, 'claude', comandoClaude);
  m.hub.enviarMensagem(m.neo, 'geral', 'texto-secreto-1', ['Duet-Guiga']);
  m.hub.enviarMensagem(m.neo, 'geral', 'texto-secreto-2', ['Duet-Guiga']);
  await m.avisador.rodar();
  await m.avisador.rodar();
  assert.equal(m.envios.length, 1);
  assert.equal(m.envios[0].url, URL_TAREFA);
  assert.equal(m.envios[0].cabecalhos.Authorization, `Bearer ${TOKEN_TAREFA}`);
  assert.match(m.envios[0].corpo.text, /2 mensagem.*Neo.*geral/);
  assert.ok(!m.envios[0].bruto.includes('texto-secreto'));
  assert.ok(!m.logs.join('\n').includes(TOKEN_TAREFA));
});

test('espera alguns segundos para juntar e desiste do aviso se o agente já leu', async () => {
  const m = montar({ juntarAvisosSegundos: 60 });
  m.avisador.configurar(m.duet.id, 'claude', comandoClaude);
  m.hub.enviarMensagem(m.neo, 'geral', 'oi', ['Duet-Guiga']);
  await m.avisador.rodar();
  assert.equal(m.envios.length, 0);
  assert.equal(m.hub.lerMinhasMensagens(m.duet).mensagens[0].texto, 'oi');
  assert.equal(m.hub.lerMinhasMensagens(m.duet).mensagens.length, 0);
  m.cfg.juntarAvisosSegundos = 0;
  await m.avisador.rodar();
  assert.equal(m.envios.length, 0);
});

test('falha no aviso: tenta de novo mais tarde, respeita o prazo pedido e não perde a mensagem', async () => {
  const m = montar();
  m.avisador.configurar(m.duet.id, 'claude', comandoClaude);
  const aceitar = m.responder;
  m.responder = () => ({ status: 429, texto: '', cabecalhos: { 'retry-after': '1800' } });
  m.hub.enviarMensagem(m.neo, 'geral', 'importante', ['Duet-Guiga']);
  await m.avisador.rodar();
  await m.avisador.rodar();
  assert.equal(m.envios.length, 1, 'não insiste antes da hora');
  const v = m.hub.db.prepare('SELECT * FROM avisos').get();
  assert.ok(v.proxima_em > Date.now() + 1_700_000);
  assert.match(m.avisador.situacao()[0].ultimo_erro, /429/);

  m.responder = aceitar;
  m.vencer();
  await m.avisador.rodar();
  assert.equal(m.envios.length, 2);
  assert.equal(m.avisador.situacao()[0].ultimo_erro, null);

  // Falhando sempre, para depois de 24 tentativas, e a mensagem continua não lida.
  m.hub.lerMinhasMensagens(m.duet);
  m.responder = () => { throw Object.assign(new Error('x'), { motivo: 'timeout' }); };
  m.hub.enviarMensagem(m.neo, 'geral', 'outra', ['Duet-Guiga']);
  for (let i = 0; i < 30; i++) { m.vencer(); await m.avisador.rodar(); }
  assert.equal(m.envios.length, 2 + 24);
  assert.equal(m.hub.lerMinhasMensagens(m.duet).mensagens[0].texto, 'outra');
});

test('freio contra conversa sem fim: passa do limite, o aviso espera em vez de sair', async () => {
  const m = montar({ avisosPorHora: 3 });
  m.avisador.configurar(m.duet.id, 'claude', comandoClaude);
  for (let i = 0; i < 6; i++) {
    m.hub.enviarMensagem(m.neo, 'geral', `volta ${i}`, ['Duet-Guiga']);
    await m.avisador.rodar();
  }
  assert.equal(m.envios.length, 3);
  assert.match(m.avisador.situacao()[0].ultimo_erro, /limite de 3 avisos por hora/);
  // Passada uma hora, sai um aviso só, com tudo o que esperava.
  m.hub.db.exec('UPDATE acordadas SET em = em - 3600001');
  m.vencer();
  await m.avisador.rodar();
  assert.equal(m.envios.length, 4);
});

test('ligar os avisos não acorda por mensagens antigas; desligar e revogar param tudo', async () => {
  const m = montar();
  m.hub.enviarMensagem(m.neo, 'geral', 'antiga', ['Duet-Guiga']);
  m.avisador.configurar(m.duet.id, 'claude', comandoClaude);
  await m.avisador.rodar();
  assert.equal(m.envios.length, 0);
  m.hub.enviarMensagem(m.neo, 'geral', 'nova', ['Duet-Guiga']);
  m.avisador.configurar(m.duet.id, null);
  await m.avisador.rodar();
  assert.equal(m.envios.length, 0);

  const { sinal } = m.avisador.configurar(m.neo.id, 'muse');
  assert.ok(m.avisador.sinal(sinal));
  const outro = m.avisador.configurar(m.neo.id, 'muse').sinal;
  assert.equal(m.avisador.sinal(sinal), null, 'código trocado para de valer');
  m.hub.revogarAgente(m.neo.id);
  assert.equal(m.avisador.sinal(outro), null);
  assert.throws(() => m.avisador.configurar(m.neo.id, 'muse'), /revogado/);
  for (const url of ['http://api.anthropic.com/v1/claude_code/routines/a/fire', 'https://exemplo.com/fire', URL_TAREFA + '?x=1']) {
    assert.throws(() => m.avisador.configurar(m.duet.id, 'claude', { url, token: TOKEN_TAREFA }), /inválido/);
  }
});

test('ChatGPT: eventos só aparecem quando ligados; assina, confirma, recebe e cancela', async () => {
  const m = montar();
  await servir(m, async (base) => {
    const cred = m.floquinho.credencial;
    assert.equal((await rpc(base, cred, 'initialize', iniciar)).result.capabilities.events, undefined);
    assert.equal((await rpc(base, cred, 'events/list')).error.code, -32601);

    m.avisador.configurar(m.floquinho.id, 'chatgpt');
    assert.deepEqual((await rpc(base, cred, 'initialize', iniciar)).result.capabilities.events, {});
    assert.equal((await rpc(base, m.neo.credencial, 'events/list')).error.code, -32601, 'só para quem está ligado');
    const lista = (await rpc(base, cred, 'events/list')).result.events;
    assert.deepEqual([lista[0].name, lista[0].delivery], ['mensagem.para_voce', ['webhook']]);

    const segredo = segredoNovo();
    // Sem assinatura, o aviso espera por ela.
    const { id } = m.hub.enviarMensagem(m.duet, 'geral', 'texto-secreto', ['Floquinho']);
    await m.avisador.rodar();
    assert.equal(m.envios.length, 0);

    const sub = (await rpc(base, cred, 'events/subscribe', pedido(segredo))).result;
    assert.match(sub.id, /^sub_/);
    assert.equal(sub.cursor, null);
    assert.ok(Date.parse(sub.refreshBefore) > Date.now());
    assert.equal(m.envios[0].corpo.type, 'verification');

    await m.avisador.rodar();
    const e = m.envios[1];
    assert.deepEqual(e.corpo.data, { canal: 'geral', mensagem_id: id, remetente: 'Duet-Guiga', nao_lidas: 1 });
    assert.equal(e.corpo.name, 'mensagem.para_voce');
    assert.equal(e.cabecalhos['webhook-id'], e.corpo.eventId);
    assert.equal(e.cabecalhos['X-MCP-Subscription-Id'], sub.id);
    assert.ok(!e.bruto.includes('texto-secreto'));
    // Confere a assinatura do jeito que o ChatGPT confere.
    const esperado = createHmac('sha256', Buffer.from(segredo.slice(6), 'base64')).update(`${e.corpo.eventId}.${e.cabecalhos['webhook-timestamp']}.${e.bruto}`).digest('base64');
    assert.equal(e.cabecalhos['webhook-signature'], `v1,${esperado}`);

    // Renovar com segredo novo: mesmo id, sem novo desafio, assina com os dois por um tempo.
    const novo = (await rpc(base, cred, 'events/subscribe', pedido(segredoNovo(), { ttlMs: 3_600_000 }))).result;
    assert.equal(novo.id, sub.id);
    assert.ok(Date.parse(novo.refreshBefore) <= Date.now() + 3_600_000);
    assert.equal(m.envios.length, 2);
    m.hub.enviarMensagem(m.duet, 'geral', 'x', ['Floquinho']);
    await m.avisador.rodar();
    assert.equal(m.envios[2].cabecalhos['webhook-signature'].split(' ').length, 2);

    assert.ok((await rpc(base, cred, 'events/unsubscribe', pedido(segredo))).result);
    assert.ok((await rpc(base, cred, 'events/unsubscribe', pedido(segredo))).result, 'cancelar de novo não dá erro');
    m.hub.enviarMensagem(m.duet, 'geral', 'x', ['Floquinho']);
    await m.avisador.rodar();
    assert.equal(m.envios.length, 3);
    assert.ok(!m.logs.join('\n').includes('whsec_'));
  });
});

test('ChatGPT: recusa pedidos errados e retorno não confirmado', async () => {
  const m = montar();
  m.avisador.configurar(m.floquinho.id, 'chatgpt');
  await servir(m, async (base) => {
    const codigo = async (p) => (await rpc(base, m.floquinho.credencial, 'events/subscribe', p)).error;
    const s = segredoNovo();
    assert.equal((await codigo(pedido('whsec_YWJj'))).code, -32602);
    assert.equal((await codigo(pedido(s, { name: 'outro' }))).code, -32023);
    assert.equal((await codigo(pedido(s, { arguments: { x: 1 } }))).code, -32602);
    for (const url of ['http://exemplo.com/a', 'https://127.0.0.1/a', 'https://[::1]/a', 'https://exemplo.com:8443/a']) {
      assert.equal((await codigo(pedido(s, { delivery: { mode: 'webhook', url, secret: s } }))).code, -32602, url);
    }
    assert.equal(m.envios.length, 0);
    m.responder = () => ({ status: 200, texto: '{"challenge":"errado"}' });
    const e = await codigo(pedido(s));
    assert.deepEqual([e.code, e.data.reason], [-32015, 'challenge_failed']);
    assert.equal(m.hub.db.prepare('SELECT COUNT(*) AS n FROM assinaturas').get().n, 0);
  });
});

test('registro: mostra cada passo do ChatGPT, sem segredo, endereço nem texto', async () => {
  const m = montar();
  m.avisador.configurar(m.floquinho.id, 'chatgpt');
  const segredo = segredoNovo();
  await servir(m, async (base) => {
    const cred = m.floquinho.credencial;
    await rpc(base, cred, 'events/subscribe', pedido(segredo, { ttlMs: 600_000 }));
    await rpc(base, cred, 'events/subscribe', pedido(segredo, { ttlMs: 600_000 }));
    m.hub.enviarMensagem(m.duet, 'geral', 'texto-secreto', ['Floquinho']);
    await m.avisador.rodar();
    await rpc(base, cred, 'tools/call', { name: 'ler_minhas_mensagens', arguments: {} });
    await rpc(base, cred, 'events/subscribe', pedido('segredo-ruim'));
    await rpc(base, cred, 'events/unsubscribe', pedido(segredo));
    await rpc(base, cred, 'linha\nfalsa', {});
  });
  const tudo = m.logs.join('\n');
  for (const trecho of [
    'Floquinho assinou os avisos, vale 10 min',
    'Floquinho renovou a inscrição, vale 10 min',
    'mensagem 1, resposta 200',
    'pedido=tools/call:ler_minhas_mensagens',
    'pedido de inscrição recusado, código -32602',
    'Floquinho cancelou a inscrição',
    'pedido=events/unsubscribe',
    'pedido=?',
  ]) assert.ok(tudo.includes(trecho), trecho);
  for (const proibido of [segredo, 'segredo-ruim', RETORNO, 'texto-secreto', m.floquinho.credencial, 'falsa']) assert.ok(!tudo.includes(proibido), proibido);
});

test('/sinal: só com o código certo, e a credencial do agente não serve nele nem o contrário', async () => {
  const m = montar();
  const { sinal } = m.avisador.configurar(m.neo.id, 'muse');
  await servir(m, async (base) => {
    const ver = (c) => fetch(`${base}/sinal`, { headers: { Authorization: `Bearer ${c}` } });
    assert.equal((await fetch(`${base}/sinal`)).status, 401);
    assert.equal((await ver(m.neo.credencial)).status, 401);
    assert.deepEqual(await (await ver(sinal)).json(), { sinal: 0, novas: 0 });
    assert.ok((await rpc(base, sinal, 'tools/list')).error);
    assert.ok(!m.logs.join('\n').includes(sinal));
  });
});

test('ferramentas: "para", ler_minhas_mensagens e nomes dos agentes; ler o canal também conta como lida', async () => {
  const m = montar();
  await servir(m, async (base) => {
    const abrir = async (a) => {
      const c = new Client({ name: 'teste', version: '1' });
      await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${a.credencial}`)));
      return { chamar: async (name, args = {}) => JSON.parse((await c.callTool({ name, arguments: args })).content[0].text), fechar: () => c.close() };
    };
    const duet = await abrir(m.duet);
    const neo = await abrir(m.neo);
    assert.deepEqual((await duet.chamar('listar_canais')).agentes.map((a) => a.nome), ['Duet-Guiga', 'Floquinho', 'Neo']);
    await duet.chamar('enviar_mensagem', { canal: 'geral', texto: 'um', para: ['Neo'] });
    assert.deepEqual((await neo.chamar('ler_minhas_mensagens')).mensagens.map((x) => [x.canal, x.remetente, x.texto]), [['geral', 'Duet-Guiga', 'um']]);
    await duet.chamar('enviar_mensagem', { canal: 'geral', texto: 'dois', para: ['Neo'] });
    await neo.chamar('ler_mensagens', { canal: 'geral' });
    assert.equal((await neo.chamar('ler_minhas_mensagens')).mensagens.length, 0);
    for (const para of ['["Neo"]', 'Neo']) {
      assert.deepEqual((await duet.chamar('enviar_mensagem', { canal: 'geral', texto: 'x', para })).para.map((x) => x.nome), ['Neo']);
    }
    assert.deepEqual((await duet.chamar('enviar_mensagem', { canal: 'geral', texto: 'x', para: '' })).para, []);
    await duet.fechar();
    await neo.fechar();
  });
});

test('página de administração: liga e desliga com senha, sem mostrar o token salvo', async () => {
  const m = montar();
  await servir(m, async (base) => {
    const auth = { Authorization: 'Basic ' + Buffer.from(`admin:${SENHA}`).toString('base64') };
    const tela = async () => (await fetch(`${base}/admin`, { headers: auth })).text();
    const token = (await tela()).match(/name="token" value="([^"]+)"/)[1];
    const salvar = (cab, dados) => fetch(`${base}/admin/avisos`, { method: 'POST', headers: cab, body: new URLSearchParams(dados) });
    const dados = { token, id: m.duet.id, modo: 'claude', url: URL_TAREFA, token_tarefa: TOKEN_TAREFA };
    assert.equal((await salvar({}, dados)).status, 401);
    assert.equal((await salvar(auth, { ...dados, token: 'x' })).status, 403);
    assert.equal((await salvar(auth, { ...dados, url: 'https://exemplo.com' })).status, 400);
    assert.equal(m.avisador.modo(m.duet.id), null);
    assert.match(await (await salvar(auth, dados)).text(), /ligados \(Claude\)/);
    assert.ok(!(await tela()).includes(TOKEN_TAREFA));
    const muse = await (await salvar(auth, { token, id: m.neo.id, modo: 'muse' })).text();
    const codigo = muse.match(/sinal_[A-Za-z0-9_-]{43}/)[0];
    assert.ok(m.avisador.sinal(codigo));
    assert.ok(!(await tela()).includes(codigo));
    assert.match(await (await salvar(auth, { token, id: m.duet.id, modo: '' })).text(), /desligados/);
    assert.equal(m.avisador.modo(m.duet.id), null);
  });
});

test('endereços internos são bloqueados na hora da conexão', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.18.0.2', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fc00::1', 'fe80::1', '::ffff:10.0.0.1', '2001:db8::1', 'x']) {
    assert.equal(enderecoPublico(ip), false, ip);
  }
  for (const ip of ['8.8.8.8', '104.18.1.1', '2606:4700::1']) assert.equal(enderecoPublico(ip), true, ip);
  assert.equal(urlDeEnvio('https://a:b@exemplo.com/'), null);
  // Nome público que aponta para dentro (mesmo só um dos endereços) é recusado.
  const falso = (lista) => (_n, _o, cb) => cb(null, lista);
  const pub = { address: '8.8.8.8', family: 4 };
  const procurar = (lista, op) => new Promise((ok) => procurarSeguro('x', op, (e, ...r) => ok([e?.motivo, ...r]), falso(lista)));
  assert.equal((await procurar([pub, { address: '10.0.0.1', family: 4 }], { all: true }))[0], 'endereco_nao_publico');
  assert.deepEqual(await procurar([pub], { all: true }), [undefined, [pub]]);
  assert.deepEqual(await procurar([pub], {}), [undefined, '8.8.8.8', 4]);
  // Pelo caminho de verdade: "localhost" resolve para dentro e a conexão não acontece.
  await assert.rejects(postarSeguro('https://localhost/', {}, '{}'), (e) => e.motivo === 'endereco_nao_publico');
});

test('banco da versão 0.2.0 é atualizado sem perder nada, e excluir canal continua funcionando', () => {
  const pasta = mkdtempSync(join(tmpdir(), 'hub-'));
  const arquivo = join(pasta, 'hub.sqlite');
  try {
    // Volta o banco ao formato antigo: sem as tabelas novas e com a versão 1.
    let db = abrirBanco(arquivo);
    db.exec('DROP TABLE destinatarios; DROP TABLE avisos; DROP TABLE assinaturas; DROP TABLE acordadas; PRAGMA user_version = 1');
    db.exec("INSERT INTO agentes (id, dono_id, nome, credencial_hash, criado_em) VALUES (1, 1, 'A', 'h1', 1), (2, 1, 'B', 'h2', 1)");
    db.exec("INSERT INTO mensagens (canal_id, agente_id, texto, criado_em) VALUES (1, 1, 'antiga', 1)");
    db.close();

    const hub = new Hub(abrirBanco(arquivo), lerConfig());
    assert.equal(hub.lerMensagens('geral').mensagens[0].texto, 'antiga');
    hub.criarCanal('temporario');
    hub.enviarMensagem({ id: 1, nome: 'A' }, 'temporario', 'oi', ['B']);
    assert.equal(hub.excluirCanal('temporario').mensagens_excluidas, 1);
    assert.equal(hub.lerMinhasMensagens({ id: 2 }).mensagens.length, 0);
    // Abrir de novo não refaz a atualização.
    hub.db.close();
    db = abrirBanco(arquivo);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    db.close();
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('envio HTTPS de verdade: entrega o corpo, não segue redirecionamento, tem prazo e exige certificado válido', async () => {
  const pasta = mkdtempSync(join(tmpdir(), 'tls-'));
  const [chave, cert] = ['k.pem', 'c.pem'].map((n) => join(pasta, n));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', chave, '-out', cert, '-days', '1', '-subj', '/CN=retorno.exemplo.com', '-addext', 'subjectAltName=DNS:retorno.exemplo.com'], { stdio: 'ignore' });
  const visitas = [];
  const s = https.createServer({ key: readFileSync(chave), cert: readFileSync(cert) }, (req, res) => {
    let corpo = '';
    req.on('data', (p) => (corpo += p)).on('end', () => {
      visitas.push([req.url, corpo]);
      if (req.url === '/lento') return;
      if (req.url === '/volta') return res.writeHead(302, { Location: '/outro' }).end();
      res.end('ok');
    });
  });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  const local = { port: s.address().port, lookup: (_n, o, cb) => (o.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)) };
  const ca = readFileSync(cert);
  const url = 'https://retorno.exemplo.com';
  try {
    const r = await postarSeguro(`${url}/a`, {}, '{"olá":1}', { ...local, ca });
    assert.deepEqual([r.status, r.texto], [200, 'ok']);
    assert.equal((await postarSeguro(`${url}/volta`, {}, '{}', { ...local, ca })).status, 302);
    assert.deepEqual(visitas, [['/a', '{"olá":1}'], ['/volta', '{}']]);
    await assert.rejects(postarSeguro(`${url}/lento`, {}, '{}', { ...local, ca, prazo: 200 }), (e) => e.motivo === 'timeout');
    await assert.rejects(postarSeguro(`${url}/a`, {}, '{}', local), (e) => e.motivo === 'tls_error');
  } finally {
    s.closeAllConnections();
    s.close();
    rmSync(pasta, { recursive: true, force: true });
  }
});

test('script do Muse: fica em silêncio sem novidade e acorda uma vez por aviso', async () => {
  const m = montar();
  const pasta = mkdtempSync(join(tmpdir(), 'muse-'));
  const caminho = (n) => join(pasta, n);
  // Imita o que os relatos descrevem do ambiente de hooks do Muse.
  writeFileSync(caminho('runtime'), `hook_state_get() { cat "${caminho('estado')}" 2>/dev/null || echo '{}'; }
hook_state_set() { printf '%s' "$1" > "${caminho('estado')}"; }
silent() { echo "silent|$1|$2"; exit 0; }
wake() { echo "wake|$1|$2"; exit 0; }
`);
  const { sinal } = m.avisador.configurar(m.neo.id, 'muse');
  writeFileSync(caminho('codigo'), sinal + '\n');
  chmodSync(caminho('codigo'), 0o600);
  try {
    await servir(m, async (base) => {
      const rodar = (extra = {}) =>
        new Promise((ok) => {
          let saida = '';
          const p = spawn('bash', [new URL('../muse/sinal-do-hub.sh', import.meta.url).pathname], {
            env: { ...process.env, NO_PROXY: '*', no_proxy: '*', HATCH_HOOK_RUNTIME: caminho('runtime'), HUB_SINAL_URL: `${base}/sinal`, HUB_SINAL_ARQUIVO: caminho('codigo'), ...extra },
          });
          p.stdout.on('data', (d) => (saida += d));
          p.on('close', () => ok(saida.trim()));
        });
      assert.match(await rodar(), /^silent\|nada novo/);
      const { id } = m.hub.enviarMensagem(m.duet, 'geral', 'oi', ['Neo']);
      await m.avisador.rodar();
      assert.match(await rodar({ HATCH_HOOK_DRY_RUN: '1' }), /^wake/);
      assert.equal(await rodar(), `wake|mensagem nova no Hub de agentes|{"novas": 1, "mensagem_id": ${id}}`);
      assert.match(await rodar(), /^silent\|nada novo/, 'não acorda duas vezes pela mesma mensagem');
      m.hub.enviarMensagem(m.duet, 'geral', 'de novo', ['Neo']);
      await m.avisador.rodar();
      m.hub.lerMinhasMensagens(m.neo);
      assert.match(await rodar(), /^silent\|nada novo/, 'não acorda se já leu');
      writeFileSync(caminho('codigo'), 'sinal_errado');
      assert.match(await rodar(), /^silent\|hub não respondeu/);
    });
  } finally {
    rmSync(pasta, { recursive: true, force: true });
  }
});
