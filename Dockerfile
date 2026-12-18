# Receipts as a server you run yourself: `receipts serve` behind your own key.
# Mount a config at /config/receipts.json and a volume at /data, and set RECEIPTS_TOKEN.
FROM node:22-slim
WORKDIR /app
COPY package.json ./
COPY bin bin
COPY src src
RUN mkdir -p /data /config && chown node:node /data
ENV HOST=0.0.0.0 PORT=8080 RECEIPTS_DIR=/data RECEIPTS_CONFIG=/config/receipts.json
VOLUME /data
EXPOSE 8080
USER node
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "bin/receipts.js", "serve"]
