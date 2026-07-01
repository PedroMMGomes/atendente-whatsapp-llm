FROM node:22-slim
WORKDIR /app
COPY package.json ./
RUN npm install --production
COPY . .
EXPOSE 13001
CMD ["node", "index.js"]
