FROM node:24-bookworm-slim

WORKDIR /app
COPY server.mjs ./
RUN chown -R node:node /app

USER node
EXPOSE 3128 18990
CMD ["node", "/app/server.mjs"]
