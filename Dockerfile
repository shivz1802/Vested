FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm i tsx
COPY . .
ENV NODE_ENV=production PORT=3000
EXPOSE 3000
CMD ["npx","tsx","src/index.ts"]
