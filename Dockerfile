# Chit server for Fly.io. Node 24 runs the TypeScript directly (type stripping): no tsc build.
# Secrets come from the host: CREATE_KEY (fly secrets set). PUBLIC_ORIGIN and DB_PATH are in fly.toml [env].
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
COPY web ./web
# The dashboard bundle (esbuild -> web/dist/app.js), then drop the dev tools (esbuild, typescript).
RUN npm run build:web && npm prune --omit=dev

FROM node:24-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/src ./src
COPY --from=build /app/web/index.html /app/web/app.css /app/web/icon.svg /app/web/apple-touch-icon.png /app/web/icon-512.png /app/web/manifest.webmanifest /app/web/sw.js /app/web/notify.css ./web/
COPY --from=build /app/web/dist ./web/dist
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/entrypoint.sh
# Starts as root only to hand the Fly volume (/data) to the node user, then runs the server as node (uid 1000).
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server/main.ts"]
