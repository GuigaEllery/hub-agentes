// Envio de pedidos HTTPS para fora do hub, com proteção contra endereços internos.
//
// O endereço de retorno dos avisos vem de fora (quem assina é o ChatGPT). Por isso o
// hub só fala com endereços públicos: o IP é conferido no momento da conexão, e a
// conexão usa exatamente o IP conferido. Redirecionamentos nunca são seguidos.

import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';

const PRAZO_MS = 10_000;
const RESPOSTA_MAXIMA = 64 * 1024;

const bloqueados = new net.BlockList();
for (const [rede, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) bloqueados.addSubnet(rede, bits, 'ipv4');
for (const [rede, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) bloqueados.addSubnet(rede, bits, 'ipv6');
const ipv6Global = new net.BlockList();
ipv6Global.addSubnet('2000::', 3, 'ipv6');

export function enderecoPublico(ip) {
  const tipo = net.isIP(ip);
  if (tipo === 4) return !bloqueados.check(ip, 'ipv4');
  // Em IPv6, só a faixa global (isto já exclui ::1, fc00::/7, fe80::/10 e IPv4 embutido em ::ffff:).
  if (tipo === 6) return ipv6Global.check(ip, 'ipv6') && !bloqueados.check(ip, 'ipv6');
  return false;
}

function erroDeEnvio(motivo) {
  return Object.assign(new Error(motivo), { motivo });
}

/** Resolve o nome e só entrega IPs públicos. Se um deles for interno, recusa todos. */
export function procurarSeguro(nome, opcoes, retorno, resolver = dns.lookup) {
  resolver(nome, { family: opcoes.family, hints: opcoes.hints, all: true }, (e, lista) => {
    if (e) return retorno(e);
    if (!lista.length || lista.some((x) => !enderecoPublico(x.address))) return retorno(erroDeEnvio('endereco_nao_publico'));
    if (opcoes.all) return retorno(null, lista);
    return retorno(null, lista[0].address, lista[0].family);
  });
}

/** Devolve a URL se for https, na porta padrão, sem usuário/senha; senão, null. */
export function urlDeEnvio(texto) {
  let u;
  try {
    u = new URL(String(texto));
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.port) return null;
  const nome = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(nome) && !enderecoPublico(nome)) return null;
  return u;
}

/** POST de JSON. Devolve { status, cabecalhos, texto }. Em falha de rede, lança erro com "motivo".
 *  O último parâmetro ajusta a conexão e só é usado nos testes. */
export function postarSeguro(url, cabecalhos, corpo, { prazo = PRAZO_MS, ...conexao } = {}) {
  return new Promise((ok, falha) => {
    const u = urlDeEnvio(url);
    if (!u) return falha(erroDeEnvio('endereco_invalido'));
    const bytes = Buffer.from(corpo, 'utf8');
    const pedido = https.request(
      u,
      { method: 'POST', agent: false, lookup: procurarSeguro, headers: { 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...cabecalhos }, ...conexao },
      (res) => {
        const partes = [];
        let tamanho = 0;
        res.on('data', (p) => {
          tamanho += p.length;
          if (tamanho > RESPOSTA_MAXIMA) return pedido.destroy(erroDeEnvio('resposta_grande_demais'));
          partes.push(p);
        });
        res.on('error', falhar);
        res.on('end', () => {
          clearTimeout(relogio);
          ok({ status: res.statusCode, cabecalhos: res.headers, texto: Buffer.concat(partes).toString('utf8') });
        });
      },
    );
    // Prazo do pedido inteiro, não só do silêncio na conexão.
    const relogio = setTimeout(() => pedido.destroy(erroDeEnvio('timeout')), prazo);
    function falhar(e) {
      clearTimeout(relogio);
      if (e.motivo) return falha(e);
      const tls = /^(ERR_TLS|CERT_|DEPTH_|SELF_|UNABLE_)/.test(e.code ?? '');
      falha(erroDeEnvio(tls ? 'tls_error' : 'connection_refused'));
    }
    pedido.on('error', falhar);
    pedido.end(bytes);
  });
}
