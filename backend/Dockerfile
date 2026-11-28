FROM node:20-alpine
WORKDIR /app
COPY package.json server.js ./
USER node
EXPOSE 8082
CMD ["node", "server.js"]
