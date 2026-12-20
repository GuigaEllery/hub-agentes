# Imagem do hub de agentes. Construída pelo GitHub (Actions) e publicada no
# GitHub Container Registry; a VPS só baixa a imagem pronta.
FROM node:24-alpine

ENV NODE_ENV=production \
    NODE_OPTIONS="--disable-warning=ExperimentalWarning --max-old-space-size=128" \
    PORTA=8000 \
    ARQUIVO_BANCO=/dados/hub.sqlite

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src

# Pasta do banco, que vira volume. O processo não roda como root.
RUN mkdir -p /dados && chown node:node /dados
USER node
VOLUME ["/dados"]
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORTA||8000)+(new URL(process.env.URL_PUBLICA||'http://x').pathname.replace(/\/+$/,''))+'/saude').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/index.js"]
