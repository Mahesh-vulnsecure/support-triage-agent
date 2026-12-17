# Runs the offline demo with no Node.js on the host:
#   docker build -t support-triage-agent .
#   docker run --rm -v "$PWD/out:/app/out" support-triage-agent
FROM node:22-alpine
WORKDIR /app
# Never run as root: everything below is owned by and runs as the image's "node" user.
RUN chown node:node /app
USER node
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY --chown=node:node . .
RUN npm run build && mkdir -p out
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["demo"]
