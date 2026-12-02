FROM node:24-bookworm-slim

ARG APT_MIRROR=http://deb.debian.org
ARG NPM_REGISTRY=https://registry.npmjs.org

ENV HOME=/tmp
ENV XDG_CONFIG_HOME=/tmp/.config
ENV XDG_CACHE_HOME=/tmp/.cache
ENV CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium

RUN if [ "$APT_MIRROR" != "http://deb.debian.org" ]; then \
    sed -i "s|http://deb.debian.org|${APT_MIRROR}|g; s|http://security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources; \
    fi \
    && apt-get update \
    && apt-get install -y --no-install-recommends chromium fonts-wqy-zenhei ca-certificates iproute2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund --registry="${NPM_REGISTRY}" \
    && rm -rf /root/.npm

COPY server.mjs ./
COPY entrypoint.sh /app/entrypoint.sh
RUN chown -R node:node /app \
    && chown root:root /app/entrypoint.sh \
    && chmod 0755 /app/entrypoint.sh

EXPOSE 8999
CMD ["/app/entrypoint.sh"]
