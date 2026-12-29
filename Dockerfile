FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS node

FROM node AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node AS fake-provider
COPY test/support/fake-provider.ts /app/
USER node
CMD ["node", "/app/fake-provider.ts"]

FROM node AS gateway
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json hardcap.json ./
COPY src ./src
USER node
EXPOSE 8080
CMD ["node", "src/main.ts"]
