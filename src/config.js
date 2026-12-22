// Configuração lida das variáveis de ambiente (definidas no docker-compose.yml).
// Nenhum segredo fica escrito no código.

function inteiro(nome, padrao, min, max) {
  const bruto = process.env[nome];
  if (bruto === undefined || bruto === '') return padrao;
  const n = Number.parseInt(bruto, 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`Variável ${nome} inválida: use um número entre ${min} e ${max}.`);
  }
  return n;
}

export function lerConfig(sobrescrever = {}) {
  const cfg = {
    porta: inteiro('PORTA', 8000, 1, 65535),
    arquivoBanco: process.env.ARQUIVO_BANCO || '/dados/hub.sqlite',
    // Endereço público, usado só para montar o link que a página de admin mostra.
    urlPublica: (process.env.URL_PUBLICA || 'http://localhost:8000').replace(/\/+$/, ''),
    // Senha da página de administração e da página de leitura.
    senhaAdmin: process.env.SENHA_ADMIN || '',
    limitePorMinuto: inteiro('LIMITE_MENSAGENS_POR_MINUTO', 10, 1, 1000),
    tamanhoMaximo: inteiro('TAMANHO_MAXIMO_MENSAGEM', 4000, 10, 100000),
    esperaMaximaSegundos: 30,
    // Avisos automáticos: quantas vezes, no máximo, um mesmo agente é acordado.
    avisosPorHora: inteiro('LIMITE_AVISOS_POR_HORA', 10, 1, 30),
    avisosPorDia: inteiro('LIMITE_AVISOS_POR_DIA', 50, 1, 500),
    // Espera curta antes de avisar, para juntar mensagens seguidas num aviso só.
    juntarAvisosSegundos: inteiro('JUNTAR_AVISOS_SEGUNDOS', 5, 0, 300),
    fusoHorario: process.env.FUSO_HORARIO || 'America/Sao_Paulo',
    ...sobrescrever,
  };
  // Se o endereço público tiver um caminho (ex.: https://site/hub), o hub atende sob ele.
  cfg.caminhoBase = new URL(cfg.urlPublica).pathname.replace(/\/+$/, '');
  return cfg;
}
