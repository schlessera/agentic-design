# From the Agentic Design root:
# docker build -f packaging/container/Dockerfile -t agentic-design-preview:1 .
FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git fontconfig fonts-dejavu-core fonts-liberation \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --no-fund --no-audit bun@1.4.4 \
    && test "$(bun --version)" = 1.4.4 \
    && corepack enable \
    && npm cache clean --force

WORKDIR /opt/design
COPY package.json ./
COPY adapters/ adapters/
RUN chmod -R a+rX /opt/design
ENV HOME=/tmp CI=1 DO_NOT_TRACK=1
ENTRYPOINT ["node", "--experimental-strip-types", "/opt/design/adapters/explorers/build.ts"]
