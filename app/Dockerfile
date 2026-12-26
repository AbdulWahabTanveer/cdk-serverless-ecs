# syntax=docker/dockerfile:1.7
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
# Everything in one file, so the final image has no node_modules.
RUN npm run bundle:server

FROM node:24-alpine
# npm and corepack are never run here, and most of what Trivy finds in node:alpine is in their dependencies.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
ENV NODE_ENV=production NODE_OPTIONS=--enable-source-maps PORT=8080
WORKDIR /app
COPY --from=build /app/dist/server.cjs /app/dist/server.cjs.map ./
USER 1000:1000
EXPOSE 8080
LABEL org.opencontainers.image.source="https://github.com/AbdulWahabTanveer/cdk-serverless-ecs" \
      org.opencontainers.image.description="Links service (Fargate front door)" \
      org.opencontainers.image.licenses="MIT"
CMD ["node", "server.cjs"]
