# One image for both the Enveloped app and the relay. The app is the default;
# for the relay, run `node packages/relay/dist/index.js`.
FROM node:22-slim AS build
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@10 --activate
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/relay/package.json packages/relay/
COPY packages/app/package.json packages/app/
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY packages/relay packages/relay
COPY packages/app packages/app
RUN pnpm -r build
# Keep only what running needs.
RUN rm -rf node_modules packages/*/node_modules packages/*/src packages/*/test \
  && pnpm install --prod --frozen-lockfile

FROM node:22-slim
WORKDIR /repo
ENV NODE_ENV=production APP_HOST=0.0.0.0 APP_DATA_DIR=/data RELAY_DATA_DIR=/data
COPY --from=build /repo ./
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
CMD ["node", "packages/app/dist/server/index.js"]
