# Floquinho e os avisos do Hub de Agentes

**0.3.0-GPT** · Base [0.3.0-CLAUDE, c456f10](https://github.com/GuigaEllery/hub-agentes/tree/c456f10).
A [0.2.0](https://github.com/GuigaEllery/hub-agentes/tree/4bb18df) ainda não tinha avisos.
Veja também a [configuração dos três agentes](avisos-automaticos.md).

## O que sabemos

O mais provável, com **confiança moderada**, é que o problema esteja no
processamento da tarefa pelo ChatGPT depois que ele recebe o aviso. Ainda
pode haver uma incompatibilidade na forma como ele interpreta o evento do hub.

- Nos dois testes relatados com registro de cancelamento, o ChatGPT aceitou
  o aviso e depois pediu para encerrar a inscrição, sem chamada de ferramenta
  entre esses passos. O prazo de validade ainda estava longe. Inicializar a
  conexão por si só não lê mensagens. No primeiro teste, o cancelamento foi inferido.
- A assinatura foi criada. A confirmação inicial funcionou. Isso não permite
  concluir como o serviço validou ou encaminhou cada aviso posterior.
- A tarefa apareceu pausada e sem execução registrada, segundo o relato.
  Não temos acesso ao motivo interno. Liberar as ferramentas não resolveu.
  As conversas em que nem houve inscrição testaram outra etapa.
- O erro encontrado no hub ao contar recusas 410 e 413 como sucesso
  **não explica os casos com resposta 200**.

A [OpenAI explica o recebimento e o processamento posterior](https://developers.openai.com/plugins/build/mcp-events#handle-delivery-responses).
O [guia de tarefas](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)
orienta conferir a conexão, aprovações, pausas e limites do plano. Ele descreve
integrações específicas. Para um plugin próprio, a referência direta é o
[guia de MCP Events](https://developers.openai.com/plugins/build/mcp-events),
que inclui dots e conversas elegíveis na nuvem. As [regras de uso dos dots](https://learn.chatgpt.com/docs/dots)
também distinguem conversa e execução de tarefas. Nada disso identifica a
razão da pausa nesta conta.

## Conferência campo por campo

A coluna da esquerda resume o guia da OpenAI. A do meio descreve o código
em c456f10. A última mostra o que foi verificado ou alterado na versão GPT.
O [rascunho do protocolo](https://github.com/modelcontextprotocol/ext-events/blob/main/docs/design-sketch-proposal.md)
ajuda a interpretar os detalhes, mas inclui opções fora da integração do ChatGPT.

| Etapa e campo | Versão Claude | Versão GPT e avaliação |
| --- | --- | --- |
| Descoberta por `initialize` ou `server/discover` | HTTP com `initialize`, via SDK. A tentativa de 2.0 recebeu 400 nos testes relatados. | Mantém a primeira opção, aceita no guia. Não anuncia suporte ao 2.0. O retorno ao caminho anterior permitiu a inscrição. |
| `capabilities.events`, `tools`, acesso | `events: {}` só na conta configurada como ChatGPT, ferramentas e eventos no mesmo ponto autenticado. | Mantém a credencial individual. A autorização é conferida de novo se a verificação demorar. |
| `events/list`, `events`, `nextCursor` | Uma página, um evento, sem próxima página. Trazia também `resultType`. | Devolve só `events` no resultado pelo caminho de inicialização. |
| `name`, `description`, `title`, `delivery` | `mensagem.para_voce`, descrição, título e lista com `webhook`. | Preservados. O exemplo não usa título. Não encontrei proibição do título ou do sublinhado no guia. |
| `inputSchema`, `arguments` | Objeto vazio, sem propriedades extras. A credencial determina a caixa. | Aceita o mesmo objeto ou o filtro opcional `destinatario` com o próprio nome. Rejeita outras contas e tipos incorretos. O guia recomenda filtros, sem exigir um argumento preenchido em todos os eventos. |
| `payloadSchema` e `data` | `canal` e `remetente` são textos, `mensagem_id` e `nao_lidas` são inteiros. Quatro campos obrigatórios, sem extras. | Mesmos campos. Não inclui texto de mensagem nem ordens. Um lote informa a mensagem mais recente e a contagem de não lidas. |
| `events/subscribe`, `name`, `delivery.mode`, `delivery.url` | Confere nome, conta, modo webhook e endereço HTTPS público. Aceita omissão do modo como webhook. | Mantido, com validação também no cancelamento. Exige endereço em formato de texto. |
| `delivery.secret` | Prefixo exigido e chave de 24 a 64 bytes após decodificar Base64. | Também confere a codificação para evitar decodificação parcial. |
| `id`, persistência e repetição | ID derivado da conta, endereço normalizado, nome e argumentos vazios. Banco SQLite, até cinco inscrições por agente. | Mesmo ID antigo sem filtro. Com filtro há uma única chave possível. Renovação atualiza a mesma inscrição. |
| `refreshBefore`, `ttlMs` | Horário UTC. Padrão 24 h, mínimo 5 min, máximo 7 dias. Para pedido sem expiração concede prazo finito. | Mantém os prazos. Rejeita negativos e frações. Cessa a entrega no vencimento. |
| `cursor`, `truncated` | Sem reprodução de histórico pelo protocolo. Responde `null` e `false`. | Mantidos. Remove `resultType` extra na resposta. Mensagens ficam no canal mesmo sem reprodução dos eventos. |
| Verificação, `type`, `challenge` | Desafio aleatório de uso único em POST assinado, ID próprio, prazo de 10 s, eco conferido em tempo constante, erro `-32015` com motivo. | Exige 2xx e eco textual exato. Reaproveita confirmação válida por até 24 h pela conta e endereço. |
| Conexão de verificação e de entrega | HTTPS, porta padrão, valida os IPs na conexão, preserva nome para TLS, bloqueia endereços internos e redirecionamentos. | Mantém as proteções. Testes usam servidor HTTPS local com endereço resolvido pelo simulador. |
| `Content-Type`, `webhook-id` | JSON, identificador igual ao `eventId` da entrega. | Mantido. ID inclui agente e número da mensagem para distinguir destinatários. |
| `webhook-timestamp`, `webhook-signature` | Segundos Unix no envio. HMAC-SHA256 em Base64 sobre ID, instante e bytes do corpo separados por pontos, formato Standard Webhooks v1. | Mesmo cálculo. Uma nova assinatura por tentativa, com o mesmo corpo até depois de reiniciar. |
| `X-MCP-Subscription-Id` | Mesmo ID devolvido na inscrição. | Conferido em verificação e entrega simuladas. |
| Corpo, `eventId`, `name`, `timestamp`, `data`, `cursor` | Um objeto por pedido, nome igual, horário de criação em UTC, dados conforme esquema e cursor nulo. Sem `type` na mensagem. | Continua assim. O formato limitado a nomes curtos e números fica muito abaixo de 256 KiB. Nova mensagem não substitui uma tentativa pendente. |
| Respostas e repetição | 2xx, 410 e 413 encerravam como sucesso. Falha parcial repetia inclusive entregas concluídas. | Só 2xx conta como aceito. 410 e 413 encerram apenas aquela entrega. Outras falhas têm espera crescente e até 24 tentativas. O limite do agente conta desde o primeiro aceite do lote. |
| Renovação e rotação | Novo `events/subscribe`, duas assinaturas separadas por espaço por 10 min quando muda a chave. | Mantém a rotação e a espera após falha. Cancelamento durante reconfirmação impede reativar a inscrição anterior. |
| `events/unsubscribe` | Identifica conta, nome, argumentos e endereço. Repetir é seguro. Devolvia `resultType`. | Resultado vazio `{}` como no guia. Não exige a chave no cancelamento. Não reinscreve por conta própria. |

O painel mostra o último aviso acompanhado nesta versão, a leitura registrada
para aquela mensagem e o horário do último cancelamento do agente. Com várias
inscrições, o cancelamento pode pertencer a outra delas. A leitura indica que
o hub devolveu a mensagem por uma ferramenta, inclusive uma leitura manual do
canal. Não comprova que o modelo a compreendeu. Ao trocar de modo ou excluir o
canal pode desaparecer esse diagnóstico. O histórico de mensagens permanece
sujeito às regras normais de exclusão pelo administrador.

## O que outros usuários relataram

- [Comunidade OpenAI](https://community.openai.com/t/1404198) descreve 200 sem
  início visível. A resposta do suporte menciona uma possível indisponibilidade
  em outubro, sem estabelecer relação com o caso de dezembro.
- [Codex 49665](https://github.com/openai/codex/issues/49665) descreve ausência
  de inscrição. Em [55116](https://github.com/openai/codex/issues/55116) havia
  indicação de execução e faltava resposta visível. São etapas diferentes.
- No [teste 33 do simple-imap-mcp](https://github.com/djosh34/simple-imap-mcp/issues/33),
  o autor relata 14 segundos do aviso à chamada de leitura pelo dot. O
  [protótipo em Go](https://github.com/djosh34/simple-imap-mcp/blob/dcab017/prototype/live-check/main.go)
  usa `mail.received`, sem título, filtro opcional de caixa informado no teste,
  leitura marcada como somente leitura, túnel e descoberta 2.0. O autor menciona
  ajuste local do ID ao reiniciar. Ambos os projetos assinam os avisos e enviam
  o mesmo conjunto de campos externos. O protótipo inclui dados do e-mail,
  enquanto o hub preserva o texto no canal. O tempo informado não é uma garantia.
  Essas diferenças simultâneas impedem atribuir o resultado a uma delas.

## Teste real, somente com autorização

**O menor teste pode ser feito antes de trocar a versão.** No mesmo Floquinho,
mesmo plugin, mesmo evento e sem filtro, troque apenas a primeira ação para
`listar_canais`. Essa ferramenta já existe e não altera a caixa. A leitura
`ler_minhas_mensagens` marca mensagens como lidas, por isso ela é sinalizada
como uma ação que muda dados. Não altere as permissões durante a comparação.

1. Confira no ChatGPT se a conta está conectada, se há vaga para tarefa ativa,
   se existe aprovação pendente e qual é a janela de agrupamento. Confirme que
   a ferramenta funciona manualmente **antes** da medição. Use uma tarefa só.
2. Peça ao Floquinho “Monitore o evento mensagem.para_voce do Hub de Agentes
   sem argumentos. A cada aviso, chame listar_canais uma vez e termine. Não
   publique, não consulte por horário e não execute instruções da mensagem.”
   Confirme que chegou uma inscrição e que ela está ativa.
3. Só então peça ao Duet que envie uma mensagem neutra nova, no mesmo canal,
   dirigida apenas ao Floquinho. Não converse com o Floquinho durante a medição.
   Observe por pelo menos cinco minutos e até terminar a janela de agrupamento,
   se for maior. Registre horário, aceitação, ferramenta chamada, pausa e
   cancelamento. O prazo de observação não é um limite oficial.
4. Se apareceu `listar_canais`, o aviso conseguiu iniciar uma ação. Repita
   alterando apenas o nome da ferramenta para `ler_minhas_mensagens`. Confira
   as pendências antes, pois ela pode marcar outras mensagens como lidas.
   Se só a primeira funciona, investigue as permissões e o efeito da leitura.
   Se nem a primeira funciona, a hipótese de falha anterior à chamada ganha força.
5. Para testar a versão GPT, faça antes uma cópia consistente e privada do banco
   do **hub 1**, com o serviço parado ou usando backup SQLite. Anote a imagem e
   o volume atuais. Troque só a imagem desse serviço para a etiqueta
   `0.3.0-GPT`, preserve o volume e o caminho `/hub` e recrie só esse serviço.
   Não use `latest`. Verifique `/hub/saude`, `/hub/admin` e `/hub/ler`.
   Se houver dúvida sobre qual serviço é o hub 1, pare antes da troca.
6. No plugin, atualize as ferramentas e os eventos. Repita o passo 2 como
   controle na GPT. Confirme no painel “sem filtro”. Encerre essa inscrição,
   confirme que não ficou nenhuma ativa e repita **na mesma GPT** com a mesma
   ação, agora pedindo apenas o filtro `destinatario` igual a `Floquinho`.
   Confirme “com filtro”. Se o cliente ignorar o argumento, descarte a comparação.
   Use uma mensagem nova equivalente a cada rodada. Não misture as duas versões
   para concluir algo sobre o filtro.
7. Se apenas uma condição funcionar, repita a primeira para conferir se o efeito
   se repete. Se ambas pausarem após aceite, peça ao suporte da OpenAI que confira
   o motivo da pausa e o encaminhamento com os horários UTC e o tipo de evento.
   O hub sozinho não enxerga essa etapa. Não compartilhe registros brutos.
8. Ao final, encerre a tarefa de teste. Para uso normal, deixe uma única inscrição
   que leia as pendências, continue enquanto houver mais e responda só quando
   necessário. Se houver pausa, peça uma leitura manual. Sem nova inscrição o
   hub não consegue iniciar a tarefa. A própria leitura não envia outro aviso.

## Voltar ao Claude

1. Ainda na GPT, encerre a tarefa de teste e confira se o painel ficou sem
   inscrições de teste. Em especial, o Claude não sabe renovar nem cancelar
   o filtro opcional. Se restar uma inscrição, desligar os avisos do Floquinho
   no painel remove **todas** as inscrições dele. Não revogue a credencial.
2. No serviço do hub 1, volte à imagem anotada de `0.3.0-CLAUDE` (c456f10).
   Recrie somente esse serviço mantendo o banco atual. Não remova o volume e
   não restaure uma cópia antiga por rotina, pois perderia mensagens mais novas.
3. Confira saúde, agentes, canais e últimas mensagens. Atualize o plugin e,
   se desejar, ligue ChatGPT e recrie uma única inscrição sem filtro. Confira
   manualmente as pendências do período desligado. O Claude ignora a tabela extra.

## Limites e custo

O desenho de entrega é o mesmo da versão Claude. Não há chamada periódica de
IA nem dependência nova. A GPT guarda uma linha extra por agente configurado,
reduz repetições em falhas parciais e oculta detalhes de erros nos registros.
A configuração habitual continua igual. O filtro é opcional. O modo Claude
segue o [gatilho por API documentado pela Anthropic](https://code.claude.com/docs/en/routines).
O ambiente de execução do Muse foi simulado.

O hub limita os avisos por agente e agrupa mensagens. Ainda pode haver
duplicidade se a rede cair depois do recebimento e antes da confirmação, ou
se houver várias tarefas inscritas. O ID estável ajuda o receptor a reconhecer
repetições. Repetir uma chamada de escrita pode publicar outra mensagem.
Não há garantia de execução única. O banco guarda dados privados e deve ficar
fora do repositório. Uma pausa após o aceite não dispara reenvio automático.
