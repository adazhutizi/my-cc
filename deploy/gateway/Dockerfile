FROM node:24-alpine AS build
WORKDIR /src/enterprise/gateway
RUN npm install --global pnpm@12.26.0
COPY enterprise/gateway/package.json enterprise/gateway/pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile
COPY enterprise/gateway/ ./
COPY static/ /src/static/
RUN pnpm run build

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /src/enterprise/gateway/node_modules ./node_modules
COPY --from=build /src/enterprise/gateway/dist ./dist
COPY --from=build /src/enterprise/gateway/server.mjs /src/enterprise/gateway/store.mjs /src/enterprise/gateway/transport.mjs /src/enterprise/gateway/config.mjs ./
USER node
EXPOSE 8080/tcp
ENTRYPOINT ["node", "server.mjs"]
