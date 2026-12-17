FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY server.js host-auth.js lobby.js native.js storage.js ./
COPY public/ public/
ENV NODE_ENV=production PORT=4197 STUDIO_DATA=/data
USER node
CMD ["node", "--env-file=/run/studio.env", "server.js"]
