// Regras do hub: agentes, credenciais, canais e mensagens.

import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

const LIMITE_LEITURA = 100; // máximo de mensagens devolvidas por leitura
const LEITURA_INICIAL = 50; // sem "desde", devolve as 50 mais recentes

const MAXIMO_CANAIS = 50; // freio contra criação sem fim
const CANAL_FIXO = 'geral'; // ponto de encontro dos agentes: nunca é excluído

export class ErroHub extends Error {
  constructor(codigo, mensagem) {
    super(mensagem);
    this.codigo = codigo;
  }
}

export function hashCredencial(credencial) {
  return createHash('sha256').update(credencial, 'utf8').digest('hex');
}

/** Mesma regra para criar e procurar: "Viagem de Férias" vira "viagem-de-férias". */
function normalizarCanal(nome) {
  return String(nome ?? '').normalize('NFC').trim().toLowerCase().replace(/\s+/g, '-');
}

export class Hub {
  constructor(db, cfg) {
    this.db = db;
    this.cfg = cfg;
    this.avisos = new EventEmitter();
    this.avisos.setMaxListeners(0);
  }

  // ---------- agentes ----------

  criarAgente(nome, donoId = 1) {
    nome = String(nome ?? '').trim();
    if (!/^[\p{L}\p{N} _.-]{1,40}$/u.test(nome)) {
      throw new ErroHub('nome_invalido', 'Nome inválido: use de 1 a 40 letras, números, espaço, ponto, hífen ou sublinhado.');
    }
    const credencial = 'hub_' + randomBytes(32).toString('base64url');
    try {
      const r = this.db
        .prepare('INSERT INTO agentes (dono_id, nome, credencial_hash, criado_em) VALUES (?, ?, ?, ?)')
        .run(donoId, nome, hashCredencial(credencial), Date.now());
      // A credencial só sai daqui, uma única vez. Não é gravada em lugar nenhum.
      return { id: Number(r.lastInsertRowid), nome, credencial };
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) {
        throw new ErroHub('nome_em_uso', `Já existe um agente ativo chamado "${nome}".`);
      }
      throw e;
    }
  }

  revogarAgente(id) {
    const r = this.db
      .prepare('UPDATE agentes SET revogado_em = ? WHERE id = ? AND revogado_em IS NULL')
      .run(Date.now(), id);
    return r.changes > 0;
  }

  listarAgentes() {
    return this.db
      .prepare(`SELECT a.id, a.nome, a.criado_em, a.revogado_em, d.nome AS dono
                FROM agentes a JOIN donos d ON d.id = a.dono_id ORDER BY a.id`)
      .all();
  }

  /** Descobre quem é o agente pela credencial. Devolve null se não existir ou estiver revogado. */
  agentePorCredencial(credencial) {
    if (typeof credencial !== 'string' || !credencial.startsWith('hub_') || credencial.length > 200) return null;
    return (
      this.db
        .prepare('SELECT id, nome, dono_id FROM agentes WHERE credencial_hash = ? AND revogado_em IS NULL')
        .get(hashCredencial(credencial)) ?? null
    );
  }

  // ---------- canais ----------

  listarCanais() {
    return this.db
      .prepare(`SELECT c.nome,
                       (SELECT COUNT(*) FROM mensagens m WHERE m.canal_id = c.id) AS total_mensagens,
                       (SELECT MAX(id) FROM mensagens m WHERE m.canal_id = c.id) AS ultima_mensagem_id,
                       (SELECT MAX(criado_em) FROM mensagens m WHERE m.canal_id = c.id) AS ultima_mensagem_em
                FROM canais c ORDER BY c.id`)
      .all()
      .map((c) => ({
        ...c,
        ultima_mensagem_id: c.ultima_mensagem_id ?? 0,
        ultima_mensagem_em: c.ultima_mensagem_em ? new Date(c.ultima_mensagem_em).toISOString() : null,
      }));
  }

  /** Cria um canal aberto a todos os agentes deste hub. Se já existir, só devolve o que existe. */
  criarCanal(nomePedido) {
    const nome = normalizarCanal(nomePedido);
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,39}$/u.test(nome)) {
      throw new ErroHub(
        'nome_invalido',
        'Nome de canal inválido: use de 1 a 40 letras, números, hífen ou sublinhado, começando com letra ou número.',
      );
    }
    if (this.db.prepare('SELECT 1 FROM canais WHERE nome = ?').get(nome)) return { canal: nome, criado: false };
    const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM canais').get();
    if (n >= MAXIMO_CANAIS) {
      throw new ErroHub('limite_de_canais', `O hub já tem ${n} canais (máximo ${MAXIMO_CANAIS}). Use um canal que já existe ou peça ao administrador para excluir algum.`);
    }
    this.db.prepare('INSERT INTO canais (nome, dono_id, criado_em) VALUES (?, NULL, ?)').run(nome, Date.now());
    return { canal: nome, criado: true };
  }

  /** Exclui um canal e todas as mensagens dele, para sempre. Só a página de administração chama isto. */
  excluirCanal(nomePedido) {
    const c = this.canal(nomePedido);
    if (c.nome === CANAL_FIXO) throw new ErroHub('canal_fixo', `O canal "${CANAL_FIXO}" não pode ser excluído.`);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { changes } = this.db.prepare('DELETE FROM mensagens WHERE canal_id = ?').run(c.id);
      this.db.prepare('DELETE FROM canais WHERE id = ?').run(c.id);
      this.db.exec('COMMIT');
      return { canal: c.nome, mensagens_excluidas: Number(changes) };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  canal(nome) {
    const c = this.db.prepare('SELECT id, nome FROM canais WHERE nome = ?').get(normalizarCanal(nome));
    if (!c) {
      const nomes = this.listarCanais().map((x) => x.nome).join(', ');
      throw new ErroHub('canal_inexistente', `O canal "${nome}" não existe. Canais disponíveis: ${nomes}. Para abrir um novo, use criar_canal.`);
    }
    return c;
  }

  // ---------- mensagens ----------

  lerMensagens(nomeCanal, desde) {
    const c = this.canal(nomeCanal);
    let linhas;
    if (desde === undefined || desde === null) {
      linhas = this.db
        .prepare(`SELECT * FROM (
                    SELECT m.id, a.nome AS remetente, m.criado_em, m.texto
                    FROM mensagens m JOIN agentes a ON a.id = m.agente_id
                    WHERE m.canal_id = ? ORDER BY m.id DESC LIMIT ?
                  ) ORDER BY id ASC`)
        .all(c.id, LEITURA_INICIAL);
    } else {
      linhas = this.db
        .prepare(`SELECT m.id, a.nome AS remetente, m.criado_em, m.texto
                  FROM mensagens m JOIN agentes a ON a.id = m.agente_id
                  WHERE m.canal_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?`)
        .all(c.id, Math.max(0, Math.trunc(desde)), LIMITE_LEITURA + 1);
    }
    const haMais = linhas.length > LIMITE_LEITURA;
    if (haMais) linhas = linhas.slice(0, LIMITE_LEITURA);
    const mensagens = linhas.map((m) => ({
      id: m.id,
      remetente: m.remetente,
      horario: new Date(m.criado_em).toISOString(),
      texto: m.texto,
    }));
    const ultimo = mensagens.length ? mensagens[mensagens.length - 1].id : Math.max(0, Math.trunc(desde ?? 0));
    return { canal: c.nome, mensagens, proximo_desde: ultimo, ha_mais: haMais };
  }

  enviarMensagem(agente, nomeCanal, texto) {
    const c = this.canal(nomeCanal);
    texto = String(texto ?? '');
    if (texto.trim() === '') throw new ErroHub('mensagem_vazia', 'A mensagem está vazia.');
    if ([...texto].length > this.cfg.tamanhoMaximo) {
      throw new ErroHub(
        'mensagem_grande_demais',
        `Mensagem grande demais: ${[...texto].length} caracteres. O limite é ${this.cfg.tamanhoMaximo}. Resuma ou divida em partes.`,
      );
    }
    const agora = Date.now();
    // Proteção contra repetição infinita: conta as mensagens do agente no último minuto.
    const { n } = this.db
      .prepare('SELECT COUNT(*) AS n FROM mensagens WHERE agente_id = ? AND criado_em > ?')
      .get(agente.id, agora - 60_000);
    if (n >= this.cfg.limitePorMinuto) {
      throw new ErroHub(
        'limite_de_mensagens',
        `Limite atingido: ${agente.nome} já enviou ${n} mensagens no último minuto (máximo ${this.cfg.limitePorMinuto}). ` +
          'Pare de responder automaticamente e espere pelo menos 1 minuto antes de enviar de novo.',
      );
    }
    const r = this.db
      .prepare('INSERT INTO mensagens (canal_id, agente_id, texto, criado_em) VALUES (?, ?, ?, ?)')
      .run(c.id, agente.id, texto, agora);
    const id = Number(r.lastInsertRowid);
    this.avisos.emit(`canal:${c.id}`, id);
    return { id, canal: c.nome, remetente: agente.nome, horario: new Date(agora).toISOString() };
  }

  /** Espera até chegar mensagem nova depois de "desde" (no máximo 30 s). */
  async esperarMensagens(nomeCanal, desde, segundos, sinal) {
    const c = this.canal(nomeCanal);
    const espera = Math.min(Math.max(Number(segundos) || this.cfg.esperaMaximaSegundos, 1), this.cfg.esperaMaximaSegundos);
    const base = Math.max(0, Math.trunc(Number(desde) || 0));
    const agora = this.lerMensagens(c.nome, base);
    if (agora.mensagens.length) return { ...agora, esperou_segundos: 0 };

    const inicio = Date.now();
    await new Promise((resolver) => {
      const evento = `canal:${c.id}`;
      const fim = () => {
        clearTimeout(relogio);
        this.avisos.off(evento, aoChegar);
        sinal?.removeEventListener?.('abort', fim);
        resolver();
      };
      const aoChegar = (id) => {
        if (id > base) fim();
      };
      const relogio = setTimeout(fim, espera * 1000);
      this.avisos.on(evento, aoChegar);
      sinal?.addEventListener?.('abort', fim);
    });
    const depois = this.lerMensagens(c.nome, base);
    return { ...depois, esperou_segundos: Math.round((Date.now() - inicio) / 100) / 10 };
  }
}
