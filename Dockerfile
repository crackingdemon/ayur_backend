# VaidyaOS backend image. Built on the server by `docker compose` (see deploy/README.md).
FROM node:24-slim

RUN apt-get update -y \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
# Exact versions from package-lock.json. Dev dependencies stay in the image on
# purpose: the prisma CLI is needed to run migrations (`npx prisma migrate deploy`).
RUN npm ci

COPY . .
RUN npx prisma generate && npm run build

ENV NODE_ENV=production
EXPOSE 5000
# Run node directly (not via npm) so SIGTERM reaches the app and it shuts down cleanly.
CMD ["node", "dist/index.js"]
