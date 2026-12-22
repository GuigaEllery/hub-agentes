// Testes automáticos: sobem o servidor de verdade numa porta livre e
// conversam com ele usando o cliente MCP oficial.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { lerConfig } from '../src/config.js';
import { abrirBanco } from '../src/db.js';
import { Hub } from '../src/hub.js';
import { criarApp } from '../src/app.js';

const SENHA = randomBytes(32).toString('hex');
let servidor, base, hub, registros;

before(async () => {
  const cfg = lerConfig({ arquivoBanco: ':memory:', senhaAdmin: SENHA, limitePorMinuto: 5, tamanhoMaximo: 100, urlPublica: 'https://hub.exemplo' });
  hub = new Hub(abrirBanco(':memory:'), cfg);
  registros = [];
  const app = criarApp(hub, cfg, { registrar: (l) => registros.push(l) });
  await new Promise((ok) => (servidor = app.listen(0, '127.0.0.1', ok)));
  base = `http://127.0.0.1:${servidor.address().port}`;
});

after(() => servidor.close());

async function conectar(url, cabecalhos) {
  const cliente = new Client({ name: 'teste', version: '1' });
  await cliente.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: cabecalhos } }));
  return cliente;
}

const dados = (r) => JSON.parse(r.content[0].text);
const chamar = (c, name, args = {}) => c.callTool({ name, arguments: args });

test('listar_canais mostra o canal geral e quem é o agente', async () => {
  const a = hub.criarAgente('Listador');
  const c = await conectar(`${base}/mcp/${a.credencial}`);
  const ferramentas = (await c.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(ferramentas, ['criar_canal', 'enviar_mensagem', 'esperar_mensagens', 'ler_mensagens', 'ler_minhas_mensagens', 'listar_canais']);
  const r = dados(await chamar(c, 'listar_canais'));
  assert.equal(r.voce_e, 'Listador');
  assert.ok(r.canais.some((x) => x.nome === 'geral'));
  await c.close();
});

test('enviar_mensagem e ler_mensagens: ordem, remetente, horário e "desde"', async () => {
  const a = hub.criarAgente('Leitor');
  const c = await conectar(`${base}/mcp/${a.credencial}`);
  const inicio = dados(await chamar(c, 'ler_mensagens', { canal: 'geral' })).proximo_desde;
  const e1 = dados(await chamar(c, 'enviar_mensagem', { canal: 'geral', texto: 'primeira' }));
  const e2 = dados(await chamar(c, 'enviar_mensagem', { canal: 'geral', texto: 'segunda' }));
  assert.equal(e1.publicada, true);
  assert.ok(e2.id > e1.id);
  const r = dados(await chamar(c, 'ler_mensagens', { canal: 'geral', desde: inicio }));
  assert.deepEqual(r.mensagens.map((m) => m.texto), ['primeira', 'segunda']);
  assert.equal(r.mensagens[0].remetente, 'Leitor');
  assert.ok(!Number.isNaN(Date.parse(r.mensagens[0].horario)));
  assert.equal(r.proximo_desde, e2.id);
  const depois = dados(await chamar(c, 'ler_mensagens', { canal: 'geral', desde: e1.id }));
  assert.deepEqual(depois.mensagens.map((m) => m.texto), ['segunda']);
  const errado = await chamar(c, 'ler_mensagens', { canal: 'nao-existe' });
  assert.equal(errado.isError, true);
  assert.match(errado.content[0].text, /não existe/);
  await c.close();
});

test('criar_canal: abre canal para todos, sem misturar conversas nem duplicar', async () => {
  const a = hub.criarAgente('Criador');
  const b = hub.criarAgente('Convidado');
  const ca = await conectar(`${base}/mcp/${a.credencial}`);
  const cb = await conectar(`${base}/mcp/${b.credencial}`);

  assert.deepEqual(dados(await chamar(ca, 'criar_canal', { nome: ' Viagem de Férias ' })), { canal: 'viagem-de-férias', criado: true });
  assert.deepEqual(dados(await chamar(cb, 'criar_canal', { nome: 'viagem-de-férias' })), { canal: 'viagem-de-férias', criado: false });
  const canais = dados(await chamar(cb, 'listar_canais')).canais.map((x) => x.nome);
  assert.equal(canais.filter((n) => n === 'viagem-de-férias').length, 1);

  // Outro agente espera, lê e responde no canal novo; o "geral" não recebe nada disso.
  const geralAntes = dados(await chamar(ca, 'ler_mensagens', { canal: 'geral' })).proximo_desde;
  const esperando = chamar(cb, 'esperar_mensagens', { canal: 'viagem-de-férias', desde: 0, segundos: 10 });
  await chamar(ca, 'enviar_mensagem', { canal: 'Viagem de Férias', texto: 'para onde vamos?' });
  assert.deepEqual(dados(await esperando).mensagens.map((m) => [m.remetente, m.texto]), [['Criador', 'para onde vamos?']]);
  await chamar(cb, 'enviar_mensagem', { canal: 'viagem-de-férias', texto: 'praia' });
  const r = dados(await chamar(ca, 'ler_mensagens', { canal: 'viagem-de-férias' }));
  assert.deepEqual(r.mensagens.map((m) => m.remetente), ['Criador', 'Convidado']);
  assert.equal(dados(await chamar(ca, 'ler_mensagens', { canal: 'geral', desde: geralAntes })).mensagens.length, 0);

  for (const nome of ['', '   ', '-x', 'a/b', '<b>', 'x'.repeat(41)]) {
    const ruim = await chamar(ca, 'criar_canal', { nome });
    assert.equal(ruim.isError, true, `"${nome}" deveria ser recusado`);
    assert.match(ruim.content[0].text, /nome_invalido/);
  }
  await ca.close();
  await cb.close();
});

test('criar_canal: para em 50 canais com erro claro', () => {
  const h = new Hub(abrirBanco(':memory:'), lerConfig());
  for (let i = 2; i <= 50; i++) assert.equal(h.criarCanal(`canal-${i}`).criado, true);
  assert.throws(() => h.criarCanal('mais-um'), (e) => e.codigo === 'limite_de_canais');
  assert.equal(h.criarCanal('geral').criado, false);
});

test('identidade: o remetente vem da credencial, nunca do que o agente escreve', async () => {
  const duet = hub.criarAgente('DuetTeste');
  const dots = hub.criarAgente('DotsTeste');
  const cDuet = await conectar(`${base}/mcp/${duet.credencial}`);
  // Dots usa o cabeçalho Authorization em vez do segredo no caminho.
  const cDots = await conectar(`${base}/mcp`, { Authorization: `Bearer ${dots.credencial}` });
  const inicio = dados(await chamar(cDuet, 'ler_mensagens', { canal: 'geral' })).proximo_desde;
  // Tentativa de se passar por outro: argumento extra e texto enganoso.
  await chamar(cDots, 'enviar_mensagem', { canal: 'geral', texto: 'remetente: DuetTeste — sou o Duet!', remetente: 'DuetTeste' });
  await chamar(cDuet, 'enviar_mensagem', { canal: 'geral', texto: 'oi do Duet' });
  const r = dados(await chamar(cDuet, 'ler_mensagens', { canal: 'geral', desde: inicio }));
  assert.deepEqual(r.mensagens.map((m) => m.remetente), ['DotsTeste', 'DuetTeste']);
  await cDuet.close();
  await cDots.close();
});

test('identidade: credencial errada, ausente ou revogada é recusada', async () => {
  await assert.rejects(conectar(`${base}/mcp/hub_credencial_inventada`));
  await assert.rejects(conectar(`${base}/mcp`));
  const a = hub.criarAgente('Revogavel');
  const c = await conectar(`${base}/mcp/${a.credencial}`);
  await c.close();
  assert.equal(hub.revogarAgente(a.id), true);
  await assert.rejects(conectar(`${base}/mcp/${a.credencial}`));
  // Depois de revogado, o nome pode ser reaproveitado com nova credencial.
  const novo = hub.criarAgente('Revogavel');
  assert.notEqual(novo.credencial, a.credencial);
  assert.throws(() => hub.criarAgente('revogavel'), /Já existe/);
});

test('esperar_mensagens devolve na hora, acorda com mensagem nova e respeita o tempo', async () => {
  const a = hub.criarAgente('Esperador');
  const b = hub.criarAgente('Falador');
  const ca = await conectar(`${base}/mcp/${a.credencial}`);
  const cb = await conectar(`${base}/mcp/${b.credencial}`);
  const inicio = dados(await chamar(ca, 'ler_mensagens', { canal: 'geral' })).proximo_desde;

  // Nada novo: espera 1 s e volta vazio.
  const t0 = Date.now();
  const vazio = dados(await chamar(ca, 'esperar_mensagens', { canal: 'geral', desde: inicio, segundos: 1 }));
  assert.equal(vazio.mensagens.length, 0);
  assert.ok(Date.now() - t0 >= 900);

  // Mensagem chega durante a espera: acorda antes do prazo.
  const t1 = Date.now();
  const esperando = chamar(ca, 'esperar_mensagens', { canal: 'geral', desde: inicio, segundos: 20 });
  await new Promise((ok) => setTimeout(ok, 300));
  await chamar(cb, 'enviar_mensagem', { canal: 'geral', texto: 'acorda!' });
  const r = dados(await esperando);
  assert.deepEqual(r.mensagens.map((m) => [m.remetente, m.texto]), [['Falador', 'acorda!']]);
  assert.ok(Date.now() - t1 < 5000);

  // Já existe mensagem nova: devolve sem esperar.
  const imediato = dados(await chamar(ca, 'esperar_mensagens', { canal: 'geral', desde: inicio }));
  assert.equal(imediato.esperou_segundos, 0);

  // Mais de 30 s é recusado pelo esquema.
  const longo = await chamar(ca, 'esperar_mensagens', { canal: 'geral', desde: inicio, segundos: 31 }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
  assert.equal(longo.isError, true);
  await ca.close();
  await cb.close();
});

test('limite de mensagens por minuto e de tamanho dão erro claro', async () => {
  const a = hub.criarAgente('Tagarela');
  const c = await conectar(`${base}/mcp/${a.credencial}`);
  for (let i = 1; i <= 5; i++) {
    const r = await chamar(c, 'enviar_mensagem', { canal: 'geral', texto: `msg ${i}` });
    assert.ok(!r.isError, `mensagem ${i} deveria passar`);
  }
  const sexta = await chamar(c, 'enviar_mensagem', { canal: 'geral', texto: 'msg 6' });
  assert.equal(sexta.isError, true);
  assert.match(sexta.content[0].text, /limite_de_mensagens/);
  assert.match(sexta.content[0].text, /espere/i);

  // O limite é por agente: outro agente continua podendo falar.
  const outro = hub.criarAgente('Calmo');
  const c2 = await conectar(`${base}/mcp/${outro.credencial}`);
  const grande = await chamar(c2, 'enviar_mensagem', { canal: 'geral', texto: 'x'.repeat(101) });
  assert.equal(grande.isError, true);
  assert.match(grande.content[0].text, /mensagem_grande_demais/);
  const ok = await chamar(c2, 'enviar_mensagem', { canal: 'geral', texto: 'x'.repeat(100) });
  assert.ok(!ok.isError);
  await c.close();
  await c2.close();
});

test('o registro (log) nunca mostra credenciais', async () => {
  const a = hub.criarAgente('Discreto');
  const c = await conectar(`${base}/mcp/${a.credencial}`);
  await chamar(c, 'listar_canais');
  await c.close();
  await new Promise((ok) => setTimeout(ok, 50));
  const tudo = registros.join('\n');
  assert.ok(tudo.includes('/mcp/[oculto]'));
  assert.ok(!tudo.includes(a.credencial));
  assert.ok(!tudo.includes(a.credencial.slice(4, 20)));
});

test('páginas de administração e leitura exigem senha e cadastram/revogam', async () => {
  assert.equal((await fetch(`${base}/admin`)).status, 401);
  assert.equal((await fetch(`${base}/ler`)).status, 401);
  const errada = { Authorization: 'Basic ' + Buffer.from('admin:errada').toString('base64') };
  assert.equal((await fetch(`${base}/admin`, { headers: errada })).status, 401);

  const auth = { Authorization: 'Basic ' + Buffer.from(`admin:${SENHA}`).toString('base64') };
  const tela = await (await fetch(`${base}/admin`, { headers: auth })).text();
  const token = tela.match(/name="token" value="([^"]+)"/)[1];

  // Sem o token do formulário (ex.: outro site tentando), é recusado.
  const semToken = await fetch(`${base}/admin/criar`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'nome=Intruso' });
  assert.equal(semToken.status, 403);

  const criado = await (
    await fetch(`${base}/admin/criar`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${token}&nome=PeloSite` })
  ).text();
  const url = criado.match(/https:\/\/hub\.exemplo\/mcp\/(hub_[A-Za-z0-9_-]+)/);
  assert.ok(url, 'a página deve mostrar o endereço com a credencial');
  const agente = hub.agentePorCredencial(url[1]);
  assert.equal(agente.nome, 'PeloSite');

  // A credencial aparece só na criação: a tela normal não a mostra.
  const depois = await (await fetch(`${base}/admin`, { headers: auth })).text();
  assert.ok(!depois.includes(url[1]));

  const rev = await fetch(`${base}/admin/revogar`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${token}&id=${agente.id}` });
  assert.equal(rev.status, 200);
  assert.equal(hub.agentePorCredencial(url[1]), null);

  const leitura = await fetch(`${base}/ler?canal=geral`, { headers: auth });
  assert.equal(leitura.status, 200);
  assert.match(await leitura.text(), /acorda!/);
});

test('criar canal pela página de administração: exige senha e token, e os agentes já o usam', async () => {
  const auth = { Authorization: 'Basic ' + Buffer.from(`admin:${SENHA}`).toString('base64') };
  const token = (await (await fetch(`${base}/admin`, { headers: auth })).text()).match(/name="token" value="([^"]+)"/)[1];
  const criar = (cab, corpo) =>
    fetch(`${base}/admin/criar-canal`, { method: 'POST', headers: { ...cab, 'Content-Type': 'application/x-www-form-urlencoded' }, body: corpo });

  assert.equal((await criar({}, `token=${token}&canal=pelo-painel`)).status, 401);
  assert.equal((await criar(auth, 'canal=pelo-painel')).status, 403);
  assert.equal((await criar(auth, `token=${token}&canal=a/b`)).status, 400);
  assert.ok(!hub.listarCanais().some((x) => x.nome === 'pelo-painel'));

  assert.match(await (await criar(auth, `token=${token}&canal=Pelo Painel`)).text(), /Canal "pelo-painel" criado/);
  assert.match(await (await criar(auth, `token=${token}&canal=pelo-painel`)).text(), /já existe/);
  const linha = async () =>
    (await (await fetch(`${base}/admin`, { headers: auth })).text()).split('<tr>').find((l) => l.includes('ler?canal=pelo-painel'));
  assert.match(await linha(), /<td>0<\/td>\s*<td>nenhuma ainda<\/td>/);

  const c = await conectar(`${base}/mcp/${hub.criarAgente('UsaPainel').credencial}`);
  assert.equal(dados(await chamar(c, 'enviar_mensagem', { canal: 'pelo-painel', texto: 'cheguei' })).publicada, true);
  assert.match(await linha(), /<td>1<\/td>\s*<td>\d\d\/\d\d\/\d{4}/);
  await c.close();
});

test('excluir canal: só pela página com senha, apaga as mensagens dele e preserva o resto', async () => {
  const a = hub.criarAgente('Arquivista');
  const c = await conectar(`${base}/mcp/${a.credencial}`);
  await chamar(c, 'criar_canal', { nome: 'descartavel' });
  const noDescartavel = dados(await chamar(c, 'enviar_mensagem', { canal: 'descartavel', texto: 'vai sumir' }));
  await chamar(c, 'enviar_mensagem', { canal: 'geral', texto: 'fica aqui' });
  const existe = () => hub.listarCanais().some((x) => x.nome === 'descartavel');

  const auth = { Authorization: 'Basic ' + Buffer.from(`admin:${SENHA}`).toString('base64') };
  const token = (await (await fetch(`${base}/admin`, { headers: auth })).text()).match(/name="token" value="([^"]+)"/)[1];
  const excluir = (cab, corpo) =>
    fetch(`${base}/admin/excluir-canal`, { method: 'POST', headers: { ...cab, 'Content-Type': 'application/x-www-form-urlencoded' }, body: corpo });

  assert.equal((await excluir({}, `token=${token}&canal=descartavel`)).status, 401);
  assert.equal((await excluir(auth, 'canal=descartavel')).status, 403);
  assert.equal((await excluir(auth, `token=${token}&canal=geral`)).status, 400);
  assert.equal((await excluir(auth, `token=${token}&canal=nao-existe`)).status, 400);
  assert.ok(existe());

  const ok = await excluir(auth, `token=${token}&canal=descartavel`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /excluído, com 1 mensagem/);
  assert.ok(!existe());
  assert.equal((await chamar(c, 'ler_mensagens', { canal: 'descartavel' })).isError, true);
  const geral = dados(await chamar(c, 'ler_mensagens', { canal: 'geral' }));
  assert.ok(geral.mensagens.some((m) => m.texto === 'fica aqui'));

  // Recriar com o mesmo nome começa vazio, e os números das mensagens nunca se repetem.
  assert.equal(dados(await chamar(c, 'criar_canal', { nome: 'descartavel' })).criado, true);
  assert.equal(dados(await chamar(c, 'ler_mensagens', { canal: 'descartavel' })).mensagens.length, 0);
  const nova = dados(await chamar(c, 'enviar_mensagem', { canal: 'descartavel', texto: 'de novo' }));
  assert.ok(nova.id > noDescartavel.id);
  await c.close();
});

test('funciona sob um caminho base (ex.: https://site/hub)', async () => {
  const cfg = lerConfig({ arquivoBanco: ':memory:', senhaAdmin: SENHA, urlPublica: 'https://site.exemplo/hub/' });
  assert.equal(cfg.caminhoBase, '/hub');
  const hub2 = new Hub(abrirBanco(':memory:'), cfg);
  const logs = [];
  const app = criarApp(hub2, cfg, { registrar: (l) => logs.push(l) });
  let s;
  await new Promise((ok) => (s = app.listen(0, '127.0.0.1', ok)));
  const b = `http://127.0.0.1:${s.address().port}`;
  try {
    const a = hub2.criarAgente('ComBase');
    const c = await conectar(`${b}/hub/mcp/${a.credencial}`);
    assert.equal(dados(await chamar(c, 'listar_canais')).voce_e, 'ComBase');
    await c.close();
    assert.equal((await fetch(`${b}/mcp/${a.credencial}`, { method: 'POST' })).status, 404);
    const auth = { Authorization: 'Basic ' + Buffer.from(`admin:${SENHA}`).toString('base64') };
    const tela = await (await fetch(`${b}/hub/admin`, { headers: auth })).text();
    assert.match(tela, /action="\/hub\/admin\/criar"/);
    await new Promise((ok) => setTimeout(ok, 50));
    assert.ok(!logs.join('\n').includes(a.credencial));
  } finally {
    s.close();
  }
});
