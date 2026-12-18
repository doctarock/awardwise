# AwardWise application image (API, worker and migration runner share one image).
# `--target backup` builds the image for backups instead.
FROM node:22-alpine AS app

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

# Backups and restores (docs/operations/backups.md). Built on PostgreSQL's own
# image so that pg_dump and pg_restore are the server's version.
FROM postgres:16-alpine AS backup
RUN apk add --no-cache libstdc++ && mkdir -p /backups && chown postgres:postgres /backups
COPY --from=app /usr/local/bin/node /usr/local/bin/node
COPY --from=app /app /app
WORKDIR /app
ENV NODE_ENV=production STORAGE_PATH=/app/var/storage BACKUP_PATH=/backups
USER postgres
ENTRYPOINT ["node", "scripts/backup.js"]
CMD ["create"]

# The default target.
FROM app
