#!/bin/sh
# Solo escucha en 127.0.0.1: el vídeo no queda abierto en la red de casa, lo recoge Mi Casa
set -eu
O="${OPCIONES:-/data/options.json}"; C="${DESTINO:-/tmp/neolink.toml}"
if [ -z "$(jq -r '.uid // ""' "$O")" ] || [ -z "$(jq -r '.clave // ""' "$O")" ]; then
  echo "Falta el UID o la clave del timbre: ponlos en la pestaña Configuración y reinicia."
  exit 0
fi
umask 077
# tojson escapa las comillas y barras igual que TOML
jq -r '"bind = \"127.0.0.1\"
bind_port = 8561

[[cameras]]
name = \"carino\"
username = \(.usuario | tojson)
password = \(.clave | tojson)
uid = \(.uid | tojson)
discovery = \"relay\"
stream = \"both\"
use_splash = false
push_notifications = false"' "$O" > "$C"
[ -n "${SOLO_CONFIG:-}" ] && exit 0
ulimit -n 65535 || true
echo "Conectando con el timbre…"
exec /usr/local/bin/neolink rtsp --config "$C"
