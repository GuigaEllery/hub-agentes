// Ponto de partida: lê a configuração, abre o banco e liga o servidor.

import { lerConfig } from './config.js';
import { abrirBanco } from './db.js';
import { Hub } from './hub.js';
import { criarApp } from './app.js';

const cfg = lerConfig();
const db = abrirBanco(cfg.arquivoBanco);
const hub = new Hub(db, cfg);
const app = criarApp(hub, cfg);

if (!cfg.senhaAdmin || cfg.senhaAdmin.length < 12) {
  console.warn('AVISO: SENHA_ADMIN ausente ou com menos de 12 caracteres. As páginas /admin e /ler ficam desativadas.');
}

const servidor = app.listen(cfg.porta, '0.0.0.0', () => {
  console.log(`Hub de agentes no ar na porta ${cfg.porta}. Endereço público: ${cfg.urlPublica}`);
});
// A espera longa dura até 30 s; dá folga para o tempo de resposta.
servidor.requestTimeout = 60_000;
servidor.headersTimeout = 65_000;

function desligar() {
  console.log('Desligando...');
  servidor.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', desligar);
process.on('SIGINT', desligar);
