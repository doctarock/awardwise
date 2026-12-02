# AwardWise application image (API, worker and migration runner share one image).
FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY apps ./apps
COPY packages ./packages
COPY database/migrations ./database/migrations
COPY scripts ./scripts
COPY docs/api ./docs/api

# Preserved source documents (filesystem storage driver). Mount a persistent volume here.
RUN mkdir -p /app/var/storage && chown -R node:node /app/var
ENV STORAGE_PATH=/app/var/storage

USER node
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health/live >/dev/null || exit 1

CMD ["node", "apps/api/src/server.js"]
