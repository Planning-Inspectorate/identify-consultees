# Stage 1/2 - Builder
# Major-only tag on purpose: tracks the latest Node 24.x (matching .nvmrc and
# engines.node ^24.22.1) so the image picks up minor/patch releases without a code
# change. engines.npm is a >=11 floor, so the bundled npm always satisfies
# engine-strict - no EBADENGINE drift.
FROM node:26-alpine AS base

# npm nags about newer npm releases on every command; the image ships whatever
# npm the current Node 24.x bundles so the notice is never actionable here.
ENV npm_config_update_notifier=false
# npm still needs a cache dir the runtime user can write
ENV npm_config_cache=/home/node/.npm

# Fonts for the text sharp draws into map images - the report maps' labels (see
# src/app/maps/static-map.ts). Alpine has none, so without them the labels draw as nothing.
RUN apk add --no-cache fontconfig font-dejavu font-noto

# Build as the runtime user: installing and copying as node means no 15s+
# `chown -R` pass at the end (which also wrote a full duplicate-metadata layer,
# inflating image export). Single-level only: /usr/src/app itself must be
# node-writable for node_modules; COPY --chown below keeps the rest node-owned.
RUN install -d -o node -g node /usr/src/app
WORKDIR /usr/src/app

USER node

COPY --chown=node:node package.json .
COPY --chown=node:node package-lock.json .
# repo npm config (engine-strict, fund/audit off, legacy-peer-deps off) so the
# install behaves exactly like CI and stays quiet
COPY --chown=node:node .npmrc .

# scripts/ is needed for deps:patch-maplibre below (it lives in the root package.json)
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node packages ./packages
COPY --chown=node:node apps/manage ./apps/manage
# the rulesets, map styles and nearby-consultee distances (config/README.md) - read at startup,
# and by the build, through CONFIG_DIR (packages/database/src/config-dir.ts)
COPY --chown=node:node config ./config

# --ignore-scripts skips the root postinstall, which is required: it also runs
# check-toolchain.mjs, which intentionally fails under the image's npm-major-only
# environment check expectations differ from CI - but skipping it means the
# MapLibre sanitize patch (CVE-2026-85061, see scripts/patch-maplibre-sanitize.ts)
# and the viewport aria-controls patch (see scripts/patch-im-aria-controls.ts)
# are never applied. The app serves Defra's vendored bundles straight from
# node_modules (see src/app/maps/vendor.ts), so both patches must be applied
# here or the deployed image ships the vulnerable/broken bundles. The same goes
# for any future deps:patch-* script: wiring it only into the root postinstall
# fixes local installs and CI but never reaches this image - it must be added
# to the RUN below by name. deps:patch-core-msal-nonce fixes core 1.15.x's
# acquireTokenByCode call for msal-node 7 (the "Dependencies and upgrades" Confluence page, msal-node 7 section) - without
# it the image ships the unpatched bundle and every Entra sign-in fails.
RUN npm ci --loglevel notice --workspace=identify-consultees-manage --ignore-scripts
RUN npm run deps:patch-maplibre && npm run deps:patch-im-aria-controls && npm run deps:patch-core-msal-nonce

ENV NODE_ENV=production

RUN npm run build --workspace=identify-consultees-manage
RUN npm run db-generate

# --------------------------------

# Stage 2/2 - App run
FROM base

WORKDIR /usr/src/app

# strip the devDependencies (sass, nodemon, @types/*) out of the shipped
# filesystem - they only exist for the build steps above and aren't needed at
# runtime. (A separate fresh stage + npm ci --omit=dev was tried and cost more
# CI time in a second install than the ~9 packages it removed.)
RUN npm prune --omit=dev --ignore-scripts

WORKDIR /usr/src/app/apps/manage

ENV NODE_ENV=production

# ARG/ENV sit as late as possible on purpose: a build ARG invalidates the cache
# for every layer after its declaration, so declaring GIT_SHA early forced every
# deploy's image to rebuild (and App Service to re-pull) the heavy npm ci / build
# layers. Nothing in the RUN steps above reads GIT_SHA - the app only uses it at
# runtime to report /health - so setting it here keeps every real layer shared
# between releases and makes the post-swap pull a metadata diff.
ARG GIT_SHA
ENV GIT_SHA=$GIT_SHA

# Drop root: the app only needs to read its own tree plus write the empty
# .core-static-noop mount dir under src/.static at startup (see
# src/util/fingerprint-assets.ts ensureEmptyStaticMountDir). Everything is
# already node-owned from the builder stage.
USER node

EXPOSE 8080

# Exec form (not `npm run start`): node must be PID 1 so SIGTERM reaches it for
# graceful shutdown during slot swaps and scaling.
ENTRYPOINT ["node", "src/server.ts"]
