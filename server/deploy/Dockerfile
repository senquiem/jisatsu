# Relais MiSide (Node.js) — image minimale, utilisateur non root
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN mkdir -p /data /legal && chown node:node /data /legal
USER node
ENV NODE_ENV=production DATA_DIR=/data LEGAL_DIR=/legal PORT=8787 ADMIN_PORT=8788 TRUST_PROXY=1 REQUIRE_TLS=1
EXPOSE 8787
CMD ["node", "--disable-warning=ExperimentalWarning", "--import", "tsx", "src/node/server.ts"]
