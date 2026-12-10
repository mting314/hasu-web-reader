FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY server.mjs auth.mjs gcp.mjs ./
COPY public ./public
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
