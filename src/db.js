// Banco de dados SQLite (um arquivo só, guardado no volume do Docker).
//
// Pensado para o futuro: cada agente pertence a um "dono" (hoje só existe o
// dono principal; depois a esposa terá o dela). Canais podem ter dono ou ser
// compartilhados (dono_id NULL). Nada disso aparece nas ferramentas ainda.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function abrirBanco(arquivo) {
  if (arquivo !== ':memory:') mkdirSync(dirname(arquivo), { recursive: true });
  const db = new DatabaseSync(arquivo);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

  const versao = db.prepare('PRAGMA user_version').get().user_version;
  if (versao < 1) {
    db.exec(`
      CREATE TABLE donos (
        id         INTEGER PRIMARY KEY,
        nome       TEXT NOT NULL UNIQUE,
        criado_em  INTEGER NOT NULL
      );

      CREATE TABLE agentes (
        id               INTEGER PRIMARY KEY,
        dono_id          INTEGER NOT NULL REFERENCES donos(id),
        nome             TEXT NOT NULL,
        credencial_hash  TEXT NOT NULL UNIQUE,  -- só o hash; a credencial nunca é guardada
        criado_em        INTEGER NOT NULL,
        revogado_em      INTEGER                -- preenchido quando o agente é revogado
      );
      -- Dois agentes ativos não podem ter o mesmo nome.
      CREATE UNIQUE INDEX agentes_nome_ativo ON agentes(lower(nome)) WHERE revogado_em IS NULL;

      CREATE TABLE canais (
        id         INTEGER PRIMARY KEY,
        nome       TEXT NOT NULL UNIQUE,
        dono_id    INTEGER REFERENCES donos(id),  -- NULL = canal compartilhado
        criado_em  INTEGER NOT NULL
      );

      CREATE TABLE mensagens (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        canal_id   INTEGER NOT NULL REFERENCES canais(id),
        agente_id  INTEGER NOT NULL REFERENCES agentes(id),
        texto      TEXT NOT NULL,
        criado_em  INTEGER NOT NULL
      );
      CREATE INDEX mensagens_canal ON mensagens(canal_id, id);
      CREATE INDEX mensagens_agente_tempo ON mensagens(agente_id, criado_em);
    `);
    const agora = Date.now();
    db.prepare('INSERT INTO donos (id, nome, criado_em) VALUES (1, ?, ?)').run('principal', agora);
    db.prepare('INSERT INTO canais (nome, dono_id, criado_em) VALUES (?, NULL, ?)').run('geral', agora);
    db.exec('PRAGMA user_version = 1');
  }
  if (versao < 2) {
    // Versão 2: destinatários e avisos automáticos. Só acrescenta tabelas, então a versão
    // 0.2.0 do hub continua funcionando com este banco se for preciso voltar atrás.
    // ON DELETE CASCADE: excluir um canal também limpa os destinatários das mensagens dele.
    db.exec(`
      BEGIN;
      CREATE TABLE destinatarios (
        mensagem_id  INTEGER NOT NULL REFERENCES mensagens(id) ON DELETE CASCADE,
        agente_id    INTEGER NOT NULL REFERENCES agentes(id),
        criado_em    INTEGER NOT NULL,
        avisado_em   INTEGER,  -- quando o aviso saiu (ou foi dispensado)
        lida_em      INTEGER,  -- quando o destinatário leu a mensagem
        PRIMARY KEY (mensagem_id, agente_id)
      ) WITHOUT ROWID;
      CREATE INDEX destinatarios_nao_lidas ON destinatarios(agente_id, mensagem_id) WHERE lida_em IS NULL;

      -- Um agente sem linha aqui está com os avisos desligados (é o padrão).
      CREATE TABLE avisos (
        agente_id    INTEGER PRIMARY KEY REFERENCES agentes(id),
        modo         TEXT NOT NULL,              -- 'chatgpt', 'claude' ou 'muse'
        url          TEXT,                       -- claude: endereço da tarefa
        token        TEXT,                       -- claude: token que só dispara essa tarefa
        sinal_hash   TEXT UNIQUE,                -- muse: hash do código do sinal
        sinal_id     INTEGER NOT NULL DEFAULT 0, -- muse: última mensagem sinalizada
        tentativas   INTEGER NOT NULL DEFAULT 0,
        proxima_em   INTEGER NOT NULL DEFAULT 0,
        ultimo_erro  TEXT
      );

      -- Assinaturas de eventos MCP feitas pelo ChatGPT.
      CREATE TABLE assinaturas (
        id                TEXT PRIMARY KEY,
        agente_id         INTEGER NOT NULL REFERENCES agentes(id),
        url               TEXT NOT NULL,
        segredo           TEXT NOT NULL,
        segredo_anterior  TEXT,
        anterior_ate      INTEGER NOT NULL DEFAULT 0,
        verificada_em     INTEGER NOT NULL,
        expira_em         INTEGER NOT NULL
      );

      -- Quando cada agente foi acordado, para aplicar os limites por hora e por dia.
      CREATE TABLE acordadas (agente_id INTEGER NOT NULL REFERENCES agentes(id), em INTEGER NOT NULL);
      CREATE INDEX acordadas_agente ON acordadas(agente_id, em);
      PRAGMA user_version = 2;
      COMMIT;
    `);
  }
  // Uma linha por agente configurado. Não muda as tabelas nem a versão lida pelo Claude.
  // O corpo contém apenas os metadados do aviso. Respostas guarda códigos HTTP por inscrição.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ultimo_evento (
      agente_id     INTEGER PRIMARY KEY REFERENCES avisos(agente_id) ON DELETE CASCADE,
      mensagem_id   INTEGER REFERENCES mensagens(id) ON DELETE CASCADE,
      corpo         TEXT,
      respostas     TEXT NOT NULL DEFAULT '{}',
      aceito_em     INTEGER,
      com_filtro    INTEGER,
      cancelado_em  INTEGER
    );
  `);
  return db;
}
