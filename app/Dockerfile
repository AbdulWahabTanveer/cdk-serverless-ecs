# syntax=docker/dockerfile:1.7
# The container behind the ALB. The same src/core code runs in the Lambda functions.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
# One self-contained file (esbuild, like the Lambda bundles), so the runtime image needs no node_modules.
RUN npm run bundle:server

FROM node:24-alpine
# Pick up OS fixes released after the base image was built, and drop npm and corepack: the service
# never runs them, and their bundled dependencies are most of the image's CVE surface.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
ENV NODE_ENV=production NODE_OPTIONS=--enable-source-maps PORT=8080
WORKDIR /app
COPY --from=build /app/dist/server.cjs /app/dist/server.cjs.map ./
# The node user (uid 1000) exists in the base image. The task definition also sets a read-only root filesystem.
USER 1000:1000
EXPOSE 8080
LABEL org.opencontainers.image.source="https://github.com/AbdulWahabTanveer/cdk-serverless-ecs" \
      org.opencontainers.image.description="Links service (Fargate front door)" \
      org.opencontainers.image.licenses="MIT"
CMD ["node", "server.cjs"]
