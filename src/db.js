// Banco de dados SQLite (um arquivo só, guardado no volume do Docker).
//
// Pensado para o futuro: cada agente pertence a um "dono" (hoje só existe o
// dono principal; depois a esposa terá o dela). Canais podem ter dono ou ser
// compartilhados (dono_id NULL). Nada disso aparece nas ferramentas ainda.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const VERSAO_ESQUEMA = 1;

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
    db.exec(`PRAGMA user_version = ${VERSAO_ESQUEMA}`);
  }
  return db;
}
