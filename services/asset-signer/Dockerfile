FROM node:22-slim
# ffmpeg muxes the live's audio into share previews the viewer rendered offline (share.mjs); it reads
# audio.m4a over HTTPS, hence ca-certificates
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY server.mjs share.mjs ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
