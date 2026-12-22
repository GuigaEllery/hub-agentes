// Avisos automáticos: acorda SÓ o agente destinatário quando chega mensagem para ele.
//
// Cada plataforma permite uma coisa diferente:
//   chatgpt  o ChatGPT assina um evento no hub (MCP Events) e o hub chama o endereço que ele deu
//   claude   o hub dispara uma tarefa do Claude Code pela API dela
//   muse     o Muse não recebe chamadas de fora; um script dele pergunta ao hub "tem algo?"
//            em /sinal, sem gastar tokens, e só acorda o agente quando há
//
// O aviso nunca leva o texto da mensagem: só canal, número, remetente e quantas esperam.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ErroHub, hashCredencial } from './hub.js';
import { postarSeguro, urlDeEnvio } from './transporte.js';

export const MODOS = { chatgpt: 'ChatGPT', claude: 'Claude', muse: 'Muse' };
export const EVENTO = 'mensagem.para_voce';

const HORA = 3_600_000;
const DIA = 24 * HORA;
const ESPERAS = [30_000, 120_000, 600_000, 1_800_000]; // depois, de hora em hora
const MAX_TENTATIVAS = 24;
const MAX_ASSINATURAS = 5;
const TTL_PADRAO = DIA;
const TTL_MINIMO = 5 * 60_000;
const TTL_MAXIMO = 7 * DIA;
const SEM_INSCRICAO = 'esperando o ChatGPT assinar os avisos';
const URL_CLAUDE = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/[A-Za-z0-9_-]+\/fire$/;

/** Erro no formato que o protocolo MCP espera (código e dados). */
class ErroEvento extends Error {
  constructor(code, mensagem, data) {
    super(mensagem);
    this.code = code;
    this.data = data;
  }
}
const parametroInvalido = (m) => new ErroEvento(-32602, m);

function chaveDoSegredo(segredo) {
  if (typeof segredo !== 'string' || segredo.length > 94) return null;
  const m = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(segredo);
  const chave = m ? Buffer.from(m[1], 'base64') : Buffer.alloc(0);
  if (!m || ![chave.toString('base64'), chave.toString('base64').replace(/=+$/, '')].includes(m[1])) return null;
  return chave.length >= 24 && chave.length <= 64 ? chave : null;
}

/** Assinatura "Standard Webhooks": quem recebe confere que o aviso veio mesmo do hub. */
export function assinar(segredo, id, momento, corpo) {
  return 'v1,' + createHmac('sha256', chaveDoSegredo(segredo)).update(`${id}.${momento}.${corpo}`).digest('base64');
}

export class Avisador {
  constructor(hub, cfg, { registrar = console.log, postar = postarSeguro } = {}) {
    this.hub = hub;
    this.db = hub.db;
    this.cfg = cfg;
    this.registrar = (texto) => registrar(`${new Date().toISOString()} aviso: ${texto}`);
    this.postar = postar;
    this.ocupado = false;
  }

  iniciar() {
    // Olha só o banco local; não chama ninguém se não houver mensagem esperando.
    this.relogio = setInterval(() => this.rodar().catch(() => this.registrar('erro interno ao processar a fila')), 2000);
    this.relogio.unref();
  }

  parar() {
    clearInterval(this.relogio);
  }

  // ---------- configuração (página de administração) ----------

  modo(agenteId) {
    return this.db.prepare('SELECT modo FROM avisos v JOIN agentes a ON a.id = v.agente_id WHERE a.id = ? AND a.revogado_em IS NULL').get(agenteId)?.modo ?? null;
  }

  /** Situação de cada agente ativo, sem nenhum segredo. */
  situacao() {
    const agora = Date.now();
    return this.db
      .prepare(`SELECT a.id, a.nome, v.modo, v.ultimo_erro, u.mensagem_id, u.aceito_em, u.cancelado_em, u.com_filtro, d0.lida_em,
                  (SELECT COUNT(*) FROM destinatarios d WHERE d.agente_id = a.id AND d.lida_em IS NULL) AS nao_lidas,
                  (SELECT MAX(em) FROM acordadas w WHERE w.agente_id = a.id) AS ultimo_aviso,
                  (SELECT COUNT(*) FROM assinaturas s WHERE s.agente_id = a.id AND s.expira_em > ?) AS assinaturas
                FROM agentes a LEFT JOIN avisos v ON v.agente_id = a.id
                LEFT JOIN ultimo_evento u ON u.agente_id = a.id
                LEFT JOIN destinatarios d0 ON d0.agente_id = a.id AND d0.mensagem_id = u.mensagem_id
                WHERE a.revogado_em IS NULL ORDER BY a.id`)
      .all(agora);
  }

  /** Liga, troca ou desliga os avisos de um agente. No modo "muse", devolve o código do sinal (só desta vez). */
  configurar(agenteId, modo, { url, token } = {}) {
    const agente = this.db.prepare('SELECT id, nome FROM agentes WHERE id = ? AND revogado_em IS NULL').get(agenteId);
    if (!agente) throw new ErroHub('agente_inexistente', 'Agente não encontrado ou revogado.');
    if (modo && !Object.hasOwn(MODOS, modo)) throw new ErroHub('modo_invalido', 'Escolha um modo de aviso da lista.');
    url = String(url ?? '').trim();
    token = String(token ?? '').trim();
    if (modo === 'claude') {
      if (!URL_CLAUDE.test(url)) {
        throw new ErroHub('endereco_invalido', 'Endereço inválido: copie o endereço da tarefa do Claude, que começa com https://api.anthropic.com/ e termina com /fire.');
      }
      if (!/^[\x21-\x7e]{20,500}$/.test(token)) throw new ErroHub('token_invalido', 'Token inválido: copie o token inteiro, sem espaços.');
    }
    const sinal = modo === 'muse' ? 'sinal_' + randomBytes(32).toString('base64url') : null;
    const antes = this.modo(agenteId);
    if (antes === 'chatgpt' && modo === antes) return { nome: agente.nome, sinal };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM avisos WHERE agente_id = ?').run(agenteId);
      if (modo !== 'chatgpt') this.db.prepare('DELETE FROM assinaturas WHERE agente_id = ?').run(agenteId);
      if (modo) {
        // Ao ligar, só as mensagens daqui para a frente geram aviso.
        if (!antes) this.db.prepare('UPDATE destinatarios SET avisado_em = ? WHERE agente_id = ? AND avisado_em IS NULL').run(Date.now(), agenteId);
        this.db
          .prepare('INSERT INTO avisos (agente_id, modo, url, token, sinal_hash) VALUES (?, ?, ?, ?, ?)')
          .run(agenteId, modo, modo === 'claude' ? url : null, modo === 'claude' ? token : null, sinal && hashCredencial(sinal));
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return { nome: agente.nome, sinal };
  }

  // ---------- sinal para o script do Muse ----------

  /** Resposta de /sinal: só números. Devolve null se o código não valer. */
  sinal(codigo) {
    if (typeof codigo !== 'string' || !codigo.startsWith('sinal_') || codigo.length > 200) return null;
    const v = this.db
      .prepare(`SELECT v.agente_id, v.sinal_id FROM avisos v JOIN agentes a ON a.id = v.agente_id
                WHERE v.sinal_hash = ? AND a.revogado_em IS NULL`)
      .get(hashCredencial(codigo));
    if (!v) return null;
    const { n } = this.db
      .prepare('SELECT COUNT(*) AS n FROM destinatarios WHERE agente_id = ? AND lida_em IS NULL AND mensagem_id <= ?')
      .get(v.agente_id, v.sinal_id);
    return { sinal: v.sinal_id, novas: n };
  }

  // ---------- assinaturas do ChatGPT (MCP Events) ----------

  conferirPedido(agente, p) {
    if (p?.name !== EVENTO) throw new ErroEvento(-32023, `Evento desconhecido. Use "${EVENTO}".`, { kind: 'event' });
    const args = p.arguments === undefined ? {} : p.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args) ||
        Object.keys(args).some((k) => k !== 'destinatario' || args[k] !== agente.nome)) {
      throw parametroInvalido('O único filtro permitido é o próprio destinatário.');
    }
    if (p.delivery?.mode !== undefined && p.delivery.mode !== 'webhook') {
      throw new ErroEvento(-32026, 'Só há entrega por webhook.', { feature: 'deliveryMode' });
    }
    if (typeof p.delivery?.url !== 'string') throw parametroInvalido('Endereço de retorno inválido.');
    const url = urlDeEnvio(p.delivery?.url);
    if (!url || url.href.length > 2000) throw parametroInvalido('O endereço de retorno precisa ser https e público.');
    // No máximo uma chave. O objeto vazio preserva exatamente os IDs da versão anterior.
    const id = 'sub_' + createHash('sha256').update(JSON.stringify([agente.id, url.href, EVENTO, args])).digest('hex').slice(0, 32);
    return { id, url: url.href };
  }

  async assinarEvento(agente, p) {
    if (this.modo(agente.id) !== 'chatgpt') throw new ErroEvento(-32024, 'Os avisos deste agente estão desligados.');
    const { id, url } = this.conferirPedido(agente, p);
    const segredo = p.delivery.secret;
    if (!chaveDoSegredo(segredo)) throw parametroInvalido('Segredo inválido: use whsec_ com 24 a 64 bytes em base64.');
    if (p.ttlMs != null && (!Number.isSafeInteger(p.ttlMs) || p.ttlMs < 0)) throw parametroInvalido('ttlMs inválido.');

    this.db.prepare('DELETE FROM assinaturas WHERE expira_em <= ?').run(Date.now());
    const buscar = () => this.db.prepare('SELECT * FROM assinaturas WHERE id = ?').get(id);
    const conferirLimite = () => {
      const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM assinaturas WHERE agente_id = ?').get(agente.id);
      if (n >= MAX_ASSINATURAS) throw new ErroEvento(-32025, 'Limite de assinaturas atingido.', { limit: 'subscriptions', max: MAX_ASSINATURAS });
    };
    let atual = buscar();
    if (!atual) conferirLimite();
    let verificada = this.db.prepare('SELECT MAX(verificada_em) AS em FROM assinaturas WHERE agente_id = ? AND url = ?').get(agente.id, url).em ?? 0;
    if (Date.now() - verificada > DIA) {
      await this.verificarRetorno(id, url, segredo);
      verificada = Date.now();
      // Durante a espera, outro pedido pode ter mudado a assinatura ou a configuração.
      if (this.modo(agente.id) !== 'chatgpt') throw new ErroEvento(-32024, 'Os avisos deste agente estão desligados.');
      const depois = buscar();
      if (atual && !depois) throw new ErroEvento(-32024, 'Inscrição cancelada durante a renovação.');
      atual = depois;
      if (!atual) conferirLimite();
    }
    const agora = Date.now();
    // O MCP Events pede no máximo o prazo sugerido, com um mínimo para não renovar sem parar.
    const ttl = Math.min(Math.max(p.ttlMs ?? TTL_PADRAO, TTL_MINIMO), TTL_MAXIMO);
    const trocou = atual && atual.segredo !== segredo;
    this.db
      .prepare(`INSERT OR REPLACE INTO assinaturas (id, agente_id, url, segredo, segredo_anterior, anterior_ate, verificada_em, expira_em)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, agente.id, url, segredo, trocou ? atual.segredo : (atual?.segredo_anterior ?? null), trocou ? agora + 600_000 : (atual?.anterior_ate ?? 0), verificada, agora + ttl);
    // A renovação não apaga o intervalo de uma falha nem reinicia o limite de tentativas.
    this.db.prepare('UPDATE avisos SET proxima_em = 0, ultimo_erro = NULL WHERE agente_id = ? AND ultimo_erro = ?')
      .run(agente.id, SEM_INSCRICAO);
    this.db.prepare(`INSERT INTO ultimo_evento (agente_id, com_filtro) VALUES (?, ?)
                     ON CONFLICT(agente_id) DO UPDATE SET com_filtro = excluded.com_filtro`)
      .run(agente.id, p.arguments?.destinatario ? 1 : 0);
    const filtro = p.arguments?.destinatario ? 'com filtro' : 'sem filtro';
    this.registrar(`${agente.nome} ${atual ? 'renovou a inscrição' : 'assinou os avisos'}, vale ${Math.round(ttl / 60_000)} min, ${filtro}`);
    return { id, refreshBefore: new Date(agora + ttl).toISOString(), cursor: null, truncated: false };
  }

  cancelarEvento(agente, p) {
    const { id } = this.conferirPedido(agente, p);
    const { changes } = this.db.prepare('DELETE FROM assinaturas WHERE id = ? AND agente_id = ?').run(id, agente.id);
    if (changes) {
      this.db.prepare(`INSERT INTO ultimo_evento (agente_id, cancelado_em) VALUES (?, ?)
                       ON CONFLICT(agente_id) DO UPDATE SET cancelado_em = excluded.cancelado_em`).run(agente.id, Date.now());
    }
    this.registrar(`${agente.nome} cancelou a inscrição${changes ? '' : ' (não havia nenhuma)'}`);
    return {};
  }

  /** Antes de usar um endereço de retorno, confirma que quem está lá quer mesmo receber os avisos. */
  async verificarRetorno(id, url, segredo) {
    const desafio = randomBytes(32).toString('base64url');
    const corpo = JSON.stringify({ type: 'verification', challenge: desafio });
    const recusar = (motivo) => new ErroEvento(-32015, 'O endereço de retorno não foi confirmado.', { reason: motivo });
    let r;
    try {
      r = await this.postar(url, this.cabecalhos(id, `msg_verification_${randomBytes(12).toString('hex')}`, [segredo], corpo), corpo);
    } catch (e) {
      throw recusar(e.motivo === 'timeout' || e.motivo === 'tls_error' ? e.motivo : 'connection_refused');
    }
    if (r.status >= 500) throw recusar('http_5xx');
    if (r.status >= 400) throw recusar('http_4xx');
    let eco = '';
    try {
      const valor = JSON.parse(r.texto)?.challenge;
      if (typeof valor === 'string') eco = valor;
    } catch {
      /* resposta que não é JSON: tratada abaixo */
    }
    const a = Buffer.from(eco);
    const b = Buffer.from(desafio);
    if (!(r.status >= 200 && r.status < 300) || a.length !== b.length || !timingSafeEqual(a, b)) throw recusar('challenge_failed');
  }

  cabecalhos(assinaturaId, mensagemId, segredos, corpo) {
    const momento = String(Math.floor(Date.now() / 1000));
    return {
      'webhook-id': mensagemId,
      'webhook-timestamp': momento,
      'webhook-signature': segredos.map((s) => assinar(s, mensagemId, momento, corpo)).join(' '),
      'X-MCP-Subscription-Id': assinaturaId,
    };
  }

  // ---------- envio dos avisos ----------

  /** Uma passada: para cada agente com mensagem esperando, manda no máximo um aviso. */
  async rodar() {
    if (this.ocupado) return;
    this.ocupado = true;
    try {
      const agora = Date.now();
      this.db.prepare('DELETE FROM acordadas WHERE em < ?').run(agora - DIA);
      const fila = this.db
        .prepare(`SELECT v.*, a.nome, MIN(d.criado_em) AS primeira,
                    COALESCE(MAX(u.mensagem_id), MAX(d.mensagem_id)) AS ultima, MAX(u.aceito_em) AS ja_contado
                  FROM destinatarios d JOIN avisos v ON v.agente_id = d.agente_id JOIN agentes a ON a.id = d.agente_id
                  LEFT JOIN ultimo_evento u ON u.agente_id = d.agente_id AND u.mensagem_id = d.mensagem_id
                  WHERE d.lida_em IS NULL AND d.avisado_em IS NULL AND a.revogado_em IS NULL AND v.proxima_em <= ?
                  GROUP BY d.agente_id`)
        .all(agora)
        .filter((v) => agora - v.primeira >= this.cfg.juntarAvisosSegundos * 1000);
      await Promise.all(fila.map((v) => this.avisar(v)));
    } finally {
      this.ocupado = false;
    }
  }

  async avisar(v) {
    const agora = Date.now();
    const contar = (desde) => this.db.prepare('SELECT COUNT(*) AS n, MIN(em) AS primeira FROM acordadas WHERE agente_id = ? AND em > ?').get(v.agente_id, agora - desde);
    for (const [limite, janela, nome] of [[this.cfg.avisosPorHora, HORA, 'hora'], [this.cfg.avisosPorDia, DIA, 'dia']]) {
      const { n, primeira } = contar(janela);
      // Passou do limite: o aviso espera a vez, não se perde.
      if (!v.ja_contado && n >= limite) return this.adiar(v, primeira + janela, `limite de ${limite} avisos por ${nome} atingido; o próximo sai quando abrir espaço`);
    }

    const ultima = this.db
      .prepare(`SELECT m.id, m.criado_em, c.nome AS canal, r.nome AS remetente FROM mensagens m
                JOIN canais c ON c.id = m.canal_id JOIN agentes r ON r.id = m.agente_id WHERE m.id = ?`)
      .get(v.ultima);
    const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM destinatarios WHERE agente_id = ? AND lida_em IS NULL').get(v.agente_id);
    const dados = { canal: ultima.canal, mensagem_id: ultima.id, remetente: ultima.remetente, nao_lidas: n };

    let r;
    try {
      if (v.modo === 'chatgpt') r = await this.avisarChatGPT(v, dados, ultima.criado_em);
      else if (v.modo === 'claude') r = await this.avisarClaude(v, dados);
      else r = { ok: true };
    } catch (e) {
      r = { erro: e.motivo ?? 'erro interno' };
    }
    // A configuração pode ter mudado durante o envio; nesse caso, o resultado antigo não vale.
    const mesma = this.db
      .prepare('SELECT 1 FROM avisos WHERE agente_id = ? AND modo = ? AND url IS ? AND token IS ? AND sinal_hash IS ?')
      .get(v.agente_id, v.modo, v.url, v.token, v.sinal_hash);
    if (!mesma) return;

    if (r.ok || r.definitiva) {
      this.db.prepare('UPDATE destinatarios SET avisado_em = ? WHERE agente_id = ? AND avisado_em IS NULL AND mensagem_id <= ?').run(Date.now(), v.agente_id, v.ultima);
      this.db.prepare('UPDATE avisos SET sinal_id = ?, tentativas = 0, proxima_em = 0, ultimo_erro = ? WHERE agente_id = ?').run(v.ultima, r.erro ?? null, v.agente_id);
      if (r.definitiva) {
        this.registrar(`${v.nome} mensagem ${v.ultima}: ${r.erro}`);
        return;
      }
      if (v.modo !== 'chatgpt') this.db.prepare('INSERT INTO acordadas (agente_id, em) VALUES (?, ?)').run(v.agente_id, Date.now());
      const estado = v.modo === 'muse' ? 'sinal disponível' : 'aviso aceito';
      this.registrar(`${v.nome} ${estado} (${v.modo}), mensagem ${v.ultima}${r.detalhe ? ', ' + r.detalhe : ''}`);
      return;
    }
    if (r.semAssinatura) return this.adiar(v, Date.now() + 60_000, SEM_INSCRICAO);

    const tentativas = v.tentativas + 1;
    if (tentativas >= MAX_TENTATIVAS) {
      // Desiste deste aviso, mas a mensagem continua no canal e entre as não lidas.
      this.db.prepare('UPDATE destinatarios SET avisado_em = ? WHERE agente_id = ? AND avisado_em IS NULL AND mensagem_id <= ?').run(Date.now(), v.agente_id, v.ultima);
      this.db.prepare('UPDATE avisos SET tentativas = 0, proxima_em = 0, ultimo_erro = ? WHERE agente_id = ?').run(`desisti após ${tentativas} tentativas: ${r.erro}`, v.agente_id);
      this.registrar(`${v.nome} entrega pendente encerrada após ${tentativas} tentativas: ${r.erro}`);
      return;
    }
    const espera = Math.max(ESPERAS[tentativas - 1] ?? HORA, Math.min(r.esperarMs || 0, DIA));
    this.adiar(v, Date.now() + espera, `falha ao avisar: ${r.erro}`, tentativas);
  }

  adiar(v, quando, erro, tentativas = v.tentativas) {
    this.db.prepare('UPDATE avisos SET tentativas = ?, proxima_em = ?, ultimo_erro = ? WHERE agente_id = ?').run(tentativas, quando, erro, v.agente_id);
    if (erro !== v.ultimo_erro) this.registrar(`${v.nome}: ${erro}`);
  }

  async avisarChatGPT(v, dados, ocorreuEm) {
    const agora = Date.now();
    const assinaturas = this.db.prepare('SELECT * FROM assinaturas WHERE agente_id = ? AND expira_em > ?').all(v.agente_id, agora);
    if (!assinaturas.length) return { semAssinatura: true };
    // Congela o lote antes de sair. Mensagens posteriores ficam para o próximo aviso.
    const eventId = `msg_${v.agente_id}_${dados.mensagem_id}`;
    const novo = JSON.stringify({ eventId, name: EVENTO, timestamp: new Date(ocorreuEm).toISOString(), data: dados, cursor: null });
    this.db.prepare(`INSERT INTO ultimo_evento (agente_id, mensagem_id, corpo) VALUES (?, ?, ?)
      ON CONFLICT(agente_id) DO UPDATE SET mensagem_id = excluded.mensagem_id, corpo = excluded.corpo,
        respostas = '{}', aceito_em = NULL WHERE mensagem_id IS NOT excluded.mensagem_id`).run(v.agente_id, v.ultima, novo);
    const lote = this.db.prepare('SELECT corpo, respostas FROM ultimo_evento WHERE agente_id = ?').get(v.agente_id);
    const finais = JSON.parse(lote.respostas);
    const aceito = (status) => status >= 200 && status < 300;
    const pendentes = assinaturas.filter((s) => !Object.hasOwn(finais, s.id));
    const resultados = await Promise.all(pendentes.map(async (s) => {
      const segredos = s.segredo_anterior && s.anterior_ate > agora ? [s.segredo, s.segredo_anterior] : [s.segredo];
      const headers = this.cabecalhos(s.id, eventId, segredos, lote.corpo);
      const r = await this.postar(s.url, headers, lote.corpo).catch((e) => ({ erro: e.motivo ?? 'erro de rede' }));
      if (!aceito(r.status) && r.status !== 410 && r.status !== 413) return r;
      // Cada inscrição termina separadamente. A recusa vale só para este evento.
      const primeiraAceita = aceito(r.status) && !Object.values(finais).some(aceito);
      finais[s.id] = r.status;
      const em = Date.now();
      const { changes } = this.db.prepare(`UPDATE ultimo_evento SET respostas = ?, aceito_em = COALESCE(aceito_em, ?)
                       WHERE agente_id = ? AND mensagem_id = ?`)
        .run(JSON.stringify(finais), aceito(r.status) ? em : null, v.agente_id, v.ultima);
      // Uma aceitação parcial já conta para o limite, mesmo que outra inscrição falhe.
      if (changes && primeiraAceita) this.db.prepare('INSERT INTO acordadas (agente_id, em) VALUES (?, ?)').run(v.agente_id, em);
    }));
    const falha = resultados.find(Boolean);
    if (falha) {
      const esperarMs = Math.max(...resultados.map((r) => Number(r?.cabecalhos?.['retry-after']) * 1000 || 0));
      return { erro: falha.erro ?? `resposta ${falha.status}`, esperarMs };
    }
    const codigos = Object.values(finais);
    const recusas = codigos.filter((c) => !aceito(c));
    const erro = recusas.length ? `aviso recusado (${recusas.join(', ')}), sem repetir nessa inscrição` : null;
    if (!codigos.some(aceito)) return { definitiva: true, erro };
    return { ok: true, detalhe: `resposta ${codigos.join(', ')}`, erro };
  }

  async avisarClaude(v, dados) {
    const text = `Hub de agentes: ${dados.nao_lidas} mensagem(ns) não lida(s) para ${v.nome}. A mais recente é a ${dados.mensagem_id}, de ${dados.remetente}, no canal "${dados.canal}".`;
    const r = await this.postar(v.url, { Authorization: `Bearer ${v.token}`, 'anthropic-version': '2023-06-01' }, JSON.stringify({ text }));
    if (r.status >= 200 && r.status < 300) return { ok: true };
    const dica = { 401: ' (token errado ou trocado)', 404: ' (a tarefa não existe mais)', 400: ' (a tarefa pode estar pausada)' }[r.status] ?? '';
    return { erro: `resposta ${r.status}${dica}`, esperarMs: Number(r.cabecalhos?.['retry-after']) * 1000 };
  }
}
