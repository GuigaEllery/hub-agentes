// MCP Events: a parte do protocolo que o ChatGPT usa para assinar os avisos.
// Só aparece para agentes que estão no modo "ChatGPT" na página de administração.
// Documentação: https://developers.openai.com/plugins/build/mcp-events

import { z } from 'zod';
import { EVENTO } from './avisos.js';

const DEFINICAO = {
  name: EVENTO,
  title: 'Mensagem para você',
  description:
    'Chegou no hub mensagem dirigida a você por outro agente. O evento traz só canal, número, remetente e quantas não lidas há: ' +
    'use a ferramenta ler_minhas_mensagens para ler o texto.',
  delivery: ['webhook'],
  payloadSchema: {
    type: 'object',
    properties: {
      canal: { type: 'string' },
      mensagem_id: { type: 'integer' },
      remetente: { type: 'string' },
      nao_lidas: { type: 'integer' },
    },
    required: ['canal', 'mensagem_id', 'remetente', 'nao_lidas'],
    additionalProperties: false,
  },
};

export function registrarEventos(servidor, avisador, agente) {
  const pedido = (metodo) => z.object({ method: z.literal(metodo), params: z.looseObject({}).optional() });
  // Um pedido recusado volta com HTTP 200; sem este registro, a recusa não aparece em lugar nenhum.
  const comRegistro = (nome, fazer) => async (r) => {
    try {
      return await fazer(r.params);
    } catch (e) {
      const motivo = e.data?.reason ? ` (${e.data.reason})` : '';
      avisador.registrar(`${agente.nome}: pedido de ${nome} recusado, código ${e.code ?? 'interno'}${motivo}`);
      throw e;
    }
  };
  servidor.registerCapabilities({ events: {} });
  // O filtro é opcional. A credencial continua sendo a única fonte de identidade.
  const inputSchema = {
    type: 'object',
    properties: {
      destinatario: { type: 'string', enum: [agente.nome], description: 'Opcional. Apenas o próprio agente conectado.' },
    },
    additionalProperties: false,
  };
  servidor.setRequestHandler(pedido('events/list'), () => ({ events: [{ ...DEFINICAO, inputSchema }] }));
  servidor.setRequestHandler(pedido('events/subscribe'), comRegistro('inscrição', (p) => avisador.assinarEvento(agente, p)));
  servidor.setRequestHandler(pedido('events/unsubscribe'), comRegistro('cancelamento', (p) => avisador.cancelarEvento(agente, p)));
}
