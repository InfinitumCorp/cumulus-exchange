# Built from the repository root (see deploy/docker-compose.stack.yml): Drive imports the shared geo
# runtime from src/lib/geo, which lives outside cloud/. Dockerfile.dockerignore keeps the context to
# cloud/ and that folder.
FROM node:22-alpine
WORKDIR /srv
COPY cloud/package.json cloud/package-lock.json ./
RUN npm ci --omit=dev
COPY cloud/src ./src
COPY cloud/migrations ./migrations
# cloud/src imports "../../src/lib/geo/*.mjs", which from /srv/src resolves to /src/lib/geo.
COPY src/lib/geo /src/lib/geo
RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production
USER node
EXPOSE 8092
CMD ["node", "src/main.mjs"]
