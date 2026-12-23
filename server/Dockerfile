# Klunker authoritative server: plain Node >=20, zero dependencies.
# Server is CommonJS (server.js + maps.js only); no package.json / npm install.
FROM node:20-alpine

WORKDIR /app

COPY server.js maps.js ./

ENV NODE_ENV=production PORT=8080
EXPOSE 8080

# Run as the unprivileged `node` user (exists in node:20-alpine).
USER node

CMD ["node", "server.js"]
