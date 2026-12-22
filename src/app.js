// Monta o servidor web: endpoint MCP, páginas e registro (log) sem segredos.

import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { criarServidorMcp } from './mcp.js';
import { rotasWeb } from './web.js';
import { Avisador } from './avisos.js';

/** Tira a credencial do caminho antes de qualquer registro. */
export function caminhoSeguro(url) {
  return String(url || '').split('?')[0].replace(/\/mcp\/[^/]+/, '/mcp/[oculto]');
}

/** O que o agente pediu (método e ferramenta), sem parâmetros nem conteúdo. */
export function pedidoSeguro(corpo) {
  const limpo = (v) => (typeof v === 'string' && /^[\w./-]{1,60}$/.test(v) ? v : '?');
  const um = (p) => (p?.method === 'tools/call' ? `tools/call:${limpo(p.params?.name)}` : limpo(p?.method));
  return (Array.isArray(corpo) ? corpo.slice(0, 5) : [corpo]).map(um).join(',');
}

function erroJsonRpc(res, status, mensagem) {
  res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message: mensagem }, id: null });
}

export function criarApp(hub, cfg, { registrar = console.log, avisador = new Avisador(hub, cfg, { registrar }) } = {}) {
  const app = express();
  app.disable('x-powered-by');
  // O Caddy fica na frente; confiar só em proxies da rede local/Docker.
  app.set('trust proxy', 'loopback, linklocal, uniquelocal');

  // Registro de acesso: nunca grava a credencial nem o conteúdo das mensagens.
  app.use((req, res, next) => {
    const inicio = Date.now();
    res.on('finish', () => {
      const quem = req.auth?.extra?.agente?.nome;
      registrar(
        `${new Date().toISOString()} ${req.method} ${caminhoSeguro(req.originalUrl)} ${res.statusCode} ${Date.now() - inicio}ms${quem ? ' agente=' + quem : ''}${quem && req.body ? ' pedido=' + pedidoSeguro(req.body) : ''}`,
      );
    });
    next();
  });

  // Tudo fica sob o caminho base (vazio, ou por exemplo "/hub").
  const rotas = express.Router();
  app.use(cfg.caminhoBase || '/', rotas);

  rotas.get('/', (_req, res) => res.type('text').send('Hub de agentes funcionando.'));
  rotas.get('/saude', (_req, res) => res.json({ ok: true }));

  // Consulta do script do Muse: só dois números, nunca o conteúdo. Não acorda nenhuma IA.
  rotas.get('/sinal', (req, res) => {
    const r = avisador.sinal((req.get('authorization') || '').replace(/^Bearer /, '').trim());
    res.set('Cache-Control', 'no-store');
    if (!r) return res.status(401).json({ erro: 'Código do sinal ausente, inválido ou trocado.' });
    res.json(r);
  });

  // ----- MCP -----
  function identificar(req, res, next) {
    let credencial = req.params.credencial;
    if (!credencial) {
      const cab = req.get('authorization') || '';
      if (cab.startsWith('Bearer ')) credencial = cab.slice(7).trim();
    }
    const agente = credencial ? hub.agentePorCredencial(credencial) : null;
    if (!agente) {
      // Diagnóstico sem segredo: só origem, tamanho e se começa com "hub_".
      // Se não começar com "hub_", não é uma credencial do hub, e os 6 primeiros caracteres ajudam a ver o que chegou.
      const origem = req.params.credencial ? 'caminho' : credencial ? 'bearer' : 'nenhuma';
      const valor = String(credencial || '');
      const formato = valor.startsWith('hub_') ? 'hub_' : valor ? `outro(${JSON.stringify(valor.slice(0, 6))})` : '-';
      registrar(`${new Date().toISOString()} credencial recusada: origem=${origem} formato=${formato} tamanho=${valor.length}`);
      return erroJsonRpc(res, 401, 'Credencial ausente, inválida ou revogada.');
    }
    req.auth = { token: '[oculto]', clientId: `agente-${agente.id}`, scopes: [], extra: { agente } };
    next();
  }

  async function atenderMcp(req, res) {
    const servidor = criarServidorMcp(hub, avisador, req.auth.extra.agente);
    // Modo sem sessão: cada pedido é independente (mais simples e leve).
    const transporte = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transporte.close().catch(() => {});
      servidor.close().catch(() => {});
    });
    try {
      await servidor.connect(transporte);
      await transporte.handleRequest(req, res, req.body);
    } catch (e) {
      registrar(`${new Date().toISOString()} erro no MCP: ${e?.message}`);
      if (!res.headersSent) erroJsonRpc(res, 500, 'Erro interno.');
    }
  }

  const corpoJson = express.json({ limit: '512kb' });
  const metodoNaoPermitido = (_req, res) => erroJsonRpc(res, 405, 'Método não permitido.');
  for (const caminho of ['/mcp', '/mcp/:credencial']) {
    rotas.post(caminho, identificar, corpoJson, atenderMcp);
    rotas.get(caminho, metodoNaoPermitido);
    rotas.delete(caminho, metodoNaoPermitido);
  }

  rotas.use(rotasWeb(hub, cfg, avisador));

  app.use((_req, res) => res.status(404).type('text').send('Não encontrado.'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    registrar(`${new Date().toISOString()} erro: ${err?.message}`);
    if (err?.type === 'entity.too.large') return erroJsonRpc(res, 413, 'Pedido grande demais.');
    if (err?.type === 'entity.parse.failed') return erroJsonRpc(res, 400, 'JSON inválido.');
    res.status(500).type('text').send('Erro interno.');
  });
  return app;
}
