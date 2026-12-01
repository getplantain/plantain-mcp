FROM node:22-alpine AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:22-alpine

LABEL org.opencontainers.image.source="https://github.com/getplantain/plantain-mcp" \
      org.opencontainers.image.description="MCP server for Plantain" \
      org.opencontainers.image.licenses="MIT"

RUN mkdir -p /app && chown node:node /app
WORKDIR /app
ENV NODE_ENV=production

COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

USER node

CMD ["node", "dist/index.js"]
