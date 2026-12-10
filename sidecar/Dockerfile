FROM node:24-slim AS build
RUN npm install --global billion-context@0.1.219 && npm cache clean --force
COPY . /build/
RUN set -eu; pkg="$(npm root -g)/billion-context"; \
    /build/build-entry.sh "$pkg/dist" "$pkg/dist.paired"; mv "$pkg/dist" "$pkg/dist.stock"; mv "$pkg/dist.paired" "$pkg/dist"; rm -rf "$pkg/dist.stock"; \
    test "$(node /build/managed-release.mjs digest "$pkg/dist")" = "sha256:c1aacc8d208eef75a87e0e70ddf5bf6f932706a0f9979877d9e56292344d793c"; \
    BILI_SQLITE_AUTO_DOWNLOAD=0 node /build/test/ref-floor-roundtrip.mjs "$pkg/dist"; \
    node /build/test/native-model-policy.mjs "$pkg/dist" /build/test/fixtures/model-policy.json; \
    node /build/test/callback-key-accounting.mjs "$pkg/dist/index.js"

FROM node:24-slim
COPY --from=build /usr/local/lib/node_modules/billion-context /usr/local/lib/node_modules/billion-context
COPY managed-release.mjs /opt/bili/managed-release.mjs
RUN mkdir -p /data && chown 1000:1000 /data
ENV HOME=/data ACP_HOST=127.0.0.1 ACP_PORT=8790 ACP_AUTO_UPDATE=0 BILI_ADVISORY_CHECK=0 BILI_RELEASE_NOTES_CHECK=0 BILI_SQLITE_AUTO_DOWNLOAD=0
USER 1000:1000
WORKDIR /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD node -e "fetch('http://127.0.0.1:8790/__bili/health').then(async r=>process.exit(r.ok&&(await r.json()).ok===true?0:1)).catch(()=>process.exit(1))"
CMD ["node", "/usr/local/lib/node_modules/billion-context/dist/index.js", "start", "--no-auto-update"]
