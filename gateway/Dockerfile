FROM node:20-alpine
WORKDIR /app
COPY package.json server.js ./
USER node
EXPOSE 8081
CMD ["node", "server.js"]
