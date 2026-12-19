ARG BUILD_FROM
# go2rtc de la rama de desarrollo: trae el arreglo de H.265 (perfiles SPS) que necesita el timbre Ring desde dic-2026
FROM alexxit/go2rtc:master-slim AS go2rtc
FROM ${BUILD_FROM}

ARG BUILD_ARCH
ARG GO2RTC_VERSION=v1.9.14

# Node.js para el servidor y go2rtc para el vídeo en directo de las Reolink
RUN apk add --no-cache nodejs npm openssl
COPY --from=go2rtc /usr/local/bin/go2rtc /usr/local/bin/go2rtc

WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY app/ ./

ENV DATA_DIR=/data PORT=8099
CMD [ "node", "/app/server.js" ]
