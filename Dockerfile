# Checked (tests/infra, and "docker build --check" in ci.yml) but not built yet: the owner's PC has no Docker.
# The image is built in GitHub Actions (deploy.yml).
FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npx vite build

# ponytail: one stage, so the image keeps the dev dependencies (vite, vitest, the embedded Postgres
# binaries). Split into a build stage and an "npm ci --omit=dev" run stage once src/main.ts exists and
# what it imports at run time is known.
ENV NODE_ENV=production
USER node
EXPOSE 3000

# Node 24 runs the TypeScript directly; there is no server build step.
CMD ["node", "src/main.ts"]
