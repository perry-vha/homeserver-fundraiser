FROM node:26-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY public ./public

RUN mkdir -p /app/data/backups && chown -R node:node /app

USER node

ENV NODE_ENV=production
ENV PORT=3080
ENV HOST=0.0.0.0
ENV DB_PATH=/app/data/fundraiser.db
ENV BACKUP_DIR=/app/data/backups
ENV TRUST_PROXY=uniquelocal

EXPOSE 3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3080) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.js"]
