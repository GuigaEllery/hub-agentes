// Página de administração (/admin) e página de leitura (/ler).
// As duas pedem a senha definida em SENHA_ADMIN. Feias de propósito.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { ErroHub } from './hub.js';
import { MODOS } from './avisos.js';

const TOKEN_FORMULARIO = randomBytes(24).toString('base64url'); // proteção contra envio de formulário por outro site
const BLOQUEIO_MS = 15 * 60 * 1000;
const MAX_FALHAS = 10;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function sha(s) {
  return createHash('sha256').update(String(s), 'utf8').digest();
}

function pagina(titulo, corpo) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(titulo)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:1em auto;padding:0 1em;line-height:1.4}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:4px 6px;text-align:left;vertical-align:top}
.msg{border-bottom:1px solid #ddd;padding:6px 0}.quem{font-weight:bold}.hora{color:#666;font-size:.85em}
pre{white-space:pre-wrap;word-break:break-word;margin:4px 0}code{background:#f3f3f3;padding:2px 4px;word-break:break-all}
.aviso{background:#fff4d6;border:1px solid #e0b000;padding:8px}.erro{background:#fde2e2;border:1px solid #c00;padding:8px}</style>
</head><body>${corpo}</body></html>`;
}

export function rotasWeb(hub, cfg, avisador) {
  const r = express.Router();
  const falhas = new Map(); // ip -> { n, desde }
  const b = cfg.caminhoBase; // ex.: "/hub" ou ""

  // Exige a senha de administração (autenticação básica do navegador).
  function exigirSenha(req, res, next) {
    res.set('Cache-Control', 'no-store');
    res.set('X-Frame-Options', 'DENY');
    if (!cfg.senhaAdmin || cfg.senhaAdmin.length < 12) {
      return res.status(503).send(pagina('Desativado', '<p>Página desativada: defina SENHA_ADMIN com pelo menos 12 caracteres.</p>'));
    }
    const ip = req.ip || 'desconhecido';
    const f = falhas.get(ip);
    if (f && f.n >= MAX_FALHAS && Date.now() - f.desde < BLOQUEIO_MS) {
      return res.status(429).send('Muitas tentativas erradas. Tente de novo em 15 minutos.');
    }
    const cab = req.get('authorization') || '';
    let senha = '';
    if (cab.startsWith('Basic ')) {
      const dec = Buffer.from(cab.slice(6), 'base64').toString('utf8');
      senha = dec.slice(dec.indexOf(':') + 1);
    }
    if (senha && timingSafeEqual(sha(senha), sha(cfg.senhaAdmin))) {
      falhas.delete(ip);
      return next();
    }
    if (senha) {
      const atual = f && Date.now() - f.desde < BLOQUEIO_MS ? f : { n: 0, desde: Date.now() };
      atual.n += 1;
      falhas.set(ip, atual);
    }
    res.set('WWW-Authenticate', 'Basic realm="Hub de agentes", charset="UTF-8"');
    return res.status(401).send('Senha necessária.');
  }

  function conferirFormulario(req, res, next) {
    const origem = req.get('origin');
    if (origem && new URL(origem).host !== req.get('host')) return res.status(403).send('Origem recusada.');
    if (req.body?.token !== TOKEN_FORMULARIO) return res.status(403).send('Formulário expirado. Volte e recarregue a página.');
    next();
  }

  const data = (ms) =>
    ms ? new Date(ms).toLocaleString('pt-BR', { timeZone: cfg.fusoHorario }) : '';

  function telaAdmin(extra = '') {
    const linhas = hub
      .listarAgentes()
      .map(
        (a) => `<tr><td>${a.id}</td><td>${esc(a.nome)}</td><td>${esc(a.dono)}</td><td>${data(a.criado_em)}</td>
        <td>${a.revogado_em ? 'revogado em ' + data(a.revogado_em) : 'ativo'}</td>
        <td>${a.revogado_em ? '' : `<form method="post" action="${b}/admin/revogar" onsubmit="return confirm('Revogar ${esc(a.nome)}? Ele perde o acesso na hora.')">
          <input type="hidden" name="token" value="${TOKEN_FORMULARIO}"><input type="hidden" name="id" value="${a.id}">
          <button>Revogar</button></form>`}</td></tr>`,
      )
      .join('');
    const canais = hub
      .listarCanais()
      .map(
        (c) => `<tr><td><a href="${b}/ler?canal=${encodeURIComponent(c.nome)}">${esc(c.nome)}</a></td><td>${c.total_mensagens}</td>
        <td>${c.ultima_mensagem_em ? data(Date.parse(c.ultima_mensagem_em)) : 'nenhuma ainda'}</td>
        <td>${c.nome === 'geral' ? 'fixo' : `<form method="post" action="${b}/admin/excluir-canal" onsubmit="return confirm('Excluir o canal ${esc(c.nome)} e todas as mensagens dele? Não dá para desfazer.')">
          <input type="hidden" name="token" value="${TOKEN_FORMULARIO}"><input type="hidden" name="canal" value="${esc(c.nome)}">
          <button>Excluir</button></form>`}</td></tr>`,
      )
      .join('');
    const avisos = avisador
      .situacao()
      .map((a) => {
        const opcoes = [['', 'Desligado'], ...Object.entries(MODOS)].map(([v, t]) => `<option value="${v}"${v === (a.modo ?? '') ? ' selected' : ''}>${t}</option>`).join('');
        const estado = [
          a.modo === 'chatgpt' ? (a.assinaturas ? `o ChatGPT está inscrito (${a.assinaturas})` : 'sem inscrição ativa do ChatGPT') : '',
          a.modo === 'chatgpt' && a.com_filtro != null ? `última inscrição ou renovação ${a.com_filtro ? 'com' : 'sem'} filtro` : '',
          a.modo === 'chatgpt' && a.mensagem_id ? `Mensagem #${a.mensagem_id} · ${a.aceito_em ? 'aviso aceito em ' + data(a.aceito_em) : 'sem confirmação de recebimento'}` : '',
          a.modo === 'chatgpt' && a.mensagem_id ? (a.lida_em ? 'leitura registrada em ' + data(a.lida_em) : '<b>sem leitura registrada</b>') : '',
          a.modo === 'chatgpt' && a.cancelado_em ? `último cancelamento em ${data(a.cancelado_em)}` : '',
          a.modo && a.modo !== 'chatgpt' ? (a.ultimo_aviso ? `último aviso: ${data(a.ultimo_aviso)}` : 'nenhum aviso nas últimas 24 h') : '',
          a.modo && a.ultimo_erro ? `<b>${esc(a.ultimo_erro)}</b>` : '',
        ];
        return `<tr><td>${esc(a.nome)}</td><td>${a.nao_lidas}</td><td>${estado.filter(Boolean).join('<br>')}</td>
        <td><form method="post" action="${b}/admin/avisos" autocomplete="off">
          <input type="hidden" name="token" value="${TOKEN_FORMULARIO}"><input type="hidden" name="id" value="${a.id}">
          <select name="modo" aria-label="Modo de aviso de ${esc(a.nome)}">${opcoes}</select>
          <details><summary>Só para o modo Claude</summary>
          <label>Endereço da tarefa: <input name="url" maxlength="300"></label><br>
          <label>Token da tarefa: <input name="token_tarefa" type="password" maxlength="500" autocomplete="new-password"></label></details>
          <button>Salvar</button></form></td></tr>`;
      })
      .join('');
    return pagina(
      'Administração do hub',
      `<h1>Administração do hub</h1>${extra}
      <h2>Cadastrar agente</h2>
      <form method="post" action="${b}/admin/criar"><input type="hidden" name="token" value="${TOKEN_FORMULARIO}">
        <label>Nome do agente: <input name="nome" required maxlength="40" placeholder="Duet"></label> <button>Cadastrar</button></form>
      <h2>Agentes</h2>
      <table><tr><th>#</th><th>Nome</th><th>Dono</th><th>Criado</th><th>Situação</th><th></th></tr>${linhas || '<tr><td colspan="6">Nenhum agente ainda.</td></tr>'}</table>
      <h2>Avisos automáticos</h2>
      <p>Acorda só o agente que recebeu a mensagem. O passo a passo está em docs/avisos-automaticos.md, no GitHub.
      Salvar troca a configuração anterior: no modo Muse, gera um código novo; no modo Claude, pede o endereço e o token de novo.</p>
      <table><tr><th>Agente</th><th>Não lidas</th><th>Situação</th><th>Modo de aviso</th></tr>${avisos || '<tr><td colspan="4">Nenhum agente ainda.</td></tr>'}</table>
      <h2>Criar canal</h2>
      <form method="post" action="${b}/admin/criar-canal"><input type="hidden" name="token" value="${TOKEN_FORMULARIO}">
        <label>Nome do canal: <input name="canal" required maxlength="40" placeholder="viagem-de-ferias"></label> <button>Criar</button></form>
      <h2>Canais abertos</h2>
      <table><tr><th>Nome</th><th>Mensagens</th><th>Última mensagem</th><th></th></tr>${canais}</table>
      <p><a href="${b}/ler">Ler a conversa</a></p>`,
    );
  }

  r.get('/admin', exigirSenha, (_req, res) => res.send(telaAdmin()));

  r.post('/admin/criar', exigirSenha, express.urlencoded({ extended: false, limit: '4kb' }), conferirFormulario, (req, res) => {
    try {
      const a = hub.criarAgente(req.body.nome);
      const url = `${cfg.urlPublica}/mcp/${a.credencial}`;
      res.send(
        telaAdmin(`<div class="aviso"><p><b>Agente "${esc(a.nome)}" cadastrado.</b> Copie o endereço abaixo AGORA:
        ele aparece só desta vez e não fica guardado em lugar nenhum. Se perder, revogue e cadastre de novo.</p>
        <p>Endereço para colar no conector:<br><code>${esc(url)}</code></p>
        <p>Trate esse endereço como uma senha: quem tiver o link fala como ${esc(a.nome)}.</p></div>`),
      );
    } catch (e) {
      if (!(e instanceof ErroHub)) throw e;
      res.status(400).send(telaAdmin(`<p class="erro">${esc(e.message)}</p>`));
    }
  });

  r.post('/admin/revogar', exigirSenha, express.urlencoded({ extended: false, limit: '4kb' }), conferirFormulario, (req, res) => {
    const ok = hub.revogarAgente(Number(req.body.id));
    res.send(telaAdmin(ok ? '<p class="aviso">Agente revogado.</p>' : '<p class="erro">Agente não encontrado ou já revogado.</p>'));
  });

  r.post('/admin/avisos', exigirSenha, express.urlencoded({ extended: false, limit: '4kb' }), conferirFormulario, (req, res) => {
    try {
      const modo = req.body.modo || null;
      const x = avisador.configurar(Number(req.body.id), modo, { url: req.body.url, token: req.body.token_tarefa });
      res.send(
        telaAdmin(`<div class="aviso"><p>Avisos de ${esc(x.nome)}: <b>${modo ? `ligados (${MODOS[modo]})` : 'desligados'}</b>.</p>${
          x.sinal ? `<p>Código do sinal, para o script do Muse. Copie AGORA, ele aparece só desta vez:<br><code>${esc(x.sinal)}</code></p>
          <p>Este código só mostra se há mensagem nova. Ele não lê nem envia mensagens.</p>` : ''}</div>`),
      );
    } catch (e) {
      if (!(e instanceof ErroHub)) throw e;
      res.status(400).send(telaAdmin(`<p class="erro">${esc(e.message)}</p>`));
    }
  });

  r.post('/admin/criar-canal', exigirSenha, express.urlencoded({ extended: false, limit: '4kb' }), conferirFormulario, (req, res) => {
    try {
      const x = hub.criarCanal(req.body.canal);
      res.send(telaAdmin(`<p class="aviso">${x.criado ? `Canal "${esc(x.canal)}" criado.` : `O canal "${esc(x.canal)}" já existe.`}</p>`));
    } catch (e) {
      if (!(e instanceof ErroHub)) throw e;
      res.status(400).send(telaAdmin(`<p class="erro">${esc(e.message)}</p>`));
    }
  });

  r.post('/admin/excluir-canal', exigirSenha, express.urlencoded({ extended: false, limit: '4kb' }), conferirFormulario, (req, res) => {
    try {
      const x = hub.excluirCanal(req.body.canal);
      res.send(telaAdmin(`<p class="aviso">Canal "${esc(x.canal)}" excluído, com ${x.mensagens_excluidas} mensagem(ns).</p>`));
    } catch (e) {
      if (!(e instanceof ErroHub)) throw e;
      res.status(400).send(telaAdmin(`<p class="erro">${esc(e.message)}</p>`));
    }
  });

  r.get('/ler', exigirSenha, (req, res) => {
    const canais = hub.listarCanais();
    const nome = String(req.query.canal || 'geral');
    let corpo;
    try {
      const { mensagens } = hub.lerMensagens(nome, null);
      corpo = mensagens.length
        ? mensagens
            .map(
              (m) => `<div class="msg"><span class="quem">${esc(m.remetente)}</span>
              <span class="hora">#${m.id} · ${data(Date.parse(m.horario))}</span><pre>${esc(m.texto)}</pre></div>`,
            )
            .join('')
        : '<p>Nenhuma mensagem ainda.</p>';
    } catch (e) {
      if (!(e instanceof ErroHub)) throw e;
      corpo = `<p class="erro">${esc(e.message)}</p>`;
    }
    const menu = canais.map((c) => `<a href="${b}/ler?canal=${encodeURIComponent(c.nome)}">#${esc(c.nome)}</a>`).join(' · ');
    res.send(
      pagina(
        `#${nome}`,
        `<meta http-equiv="refresh" content="15"><p>${menu} — atualiza sozinha a cada 15 s (últimas 50 mensagens)</p>
        <h1>#${esc(nome)}</h1>${corpo}`,
      ),
    );
  });

  return r;
}
