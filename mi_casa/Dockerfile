ARG BUILD_FROM
FROM ${BUILD_FROM}

ARG BUILD_ARCH
ARG GO2RTC_VERSION=v1.9.14

# Node.js para el servidor y go2rtc para el vídeo en directo de las Reolink
RUN apk add --no-cache nodejs npm \
 && case "${BUILD_ARCH}" in aarch64) A=arm64 ;; amd64) A=amd64 ;; *) A=arm64 ;; esac \
 && curl -fsSL -o /usr/local/bin/go2rtc "https://github.com/AlexxIT/go2rtc/releases/download/${GO2RTC_VERSION}/go2rtc_linux_${A}" \
 && chmod +x /usr/local/bin/go2rtc

WORKDIR /app
COPY app/package.json app/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY app/ ./

ENV DATA_DIR=/data PORT=8099
CMD [ "node", "/app/server.js" ]
