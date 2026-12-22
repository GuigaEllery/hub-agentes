#!/usr/bin/env bash
# Hook do Muse: pergunta ao hub se há mensagem nova para o agente.
# Sem novidade, termina em silêncio e a IA não é acordada (não gasta tokens).
#
# Formato dos hooks do Muse segundo relatos de terceiros (a Meta não o documenta):
# o arquivo em HATCH_HOOK_RUNTIME oferece hook_state_get, hook_state_set, silent e wake.
# O código do sinal fica num arquivo só seu. Ele não lê nem envia mensagens.
set -euo pipefail
# shellcheck source=/dev/null
source "$HATCH_HOOK_RUNTIME"

URL="${HUB_SINAL_URL:-https://srv1634591.hstgr.cloud/hub/sinal}"
ARQUIVO="${HUB_SINAL_ARQUIVO:-$HOME/.config/hub-agentes/sinal}"

[ -r "$ARQUIVO" ] || silent "falta o arquivo com o código do sinal" '{}'

# O código vai pela entrada padrão, para não aparecer na lista de processos.
resposta=$(printf 'header = "Authorization: Bearer %s"\n' "$(tr -d ' \r\n' < "$ARQUIVO")" \
  | curl -fsS --max-time 10 --config - "$URL" 2>/dev/null) || silent "hub não respondeu ou recusou o código" '{}'

sinal=$(printf '%s' "$resposta" | jq -r '.sinal | numbers' 2>/dev/null | tr -d '\r') || sinal=''
novas=$(printf '%s' "$resposta" | jq -r '.novas | numbers' 2>/dev/null | tr -d '\r') || novas=''
for numero in "$sinal" "$novas"; do
  case "$numero" in ''|*[!0-9]*) silent "resposta inesperada do hub" '{}' ;; esac
done

visto=$(hook_state_get 2>/dev/null | jq -r '.visto | numbers' 2>/dev/null | tr -d '\r') || visto=''
[ -n "$visto" ] || visto=0

if [ "$sinal" -le "$visto" ] || [ "$novas" -eq 0 ]; then
  silent "nada novo" '{}'
fi

# No teste (dry_run) não grava, para o aviso de verdade não se perder.
if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then hook_state_set "{\"visto\": $sinal}"; fi
wake "mensagem nova no Hub de agentes" "{\"novas\": $novas, \"mensagem_id\": $sinal}"
