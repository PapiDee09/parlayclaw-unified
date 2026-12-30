FROM node:22-alpine
WORKDIR /app
COPY relay/package.json relay/server.mjs ./
EXPOSE 8080
CMD ["node", "server.mjs"]
