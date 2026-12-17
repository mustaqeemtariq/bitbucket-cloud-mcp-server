FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 AUTH_STORE_PATH=/data/auth.enc
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && command -v setpriv && mkdir /data && chown node:node /data
COPY --from=build /app/dist ./dist
COPY docs/privacy.html ./docs/privacy.html
EXPOSE 3000
# Railway mounts /data as root. Only initialize the new store directory, never the volume itself.
COPY docker-entrypoint.sh /usr/local/bin/bitbucket-entrypoint
ENTRYPOINT ["/bin/sh", "/usr/local/bin/bitbucket-entrypoint"]
HEALTHCHECK --interval=30s --timeout=5s CMD setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs node -e 'fetch("http://127.0.0.1:" + process.env.PORT + "/health").then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'
CMD ["node", "dist/http.js"]
