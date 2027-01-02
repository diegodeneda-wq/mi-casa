# Neolink (https://github.com/QuantumEntangledAndy/neolink, AGPL-3.0): cliente no oficial de Reolink → RTSP
FROM quantumentangledandy/neolink:latest
RUN apt-get update && apt-get install -y --no-install-recommends jq && rm -rf /var/lib/apt/lists/*
COPY run.sh /run.sh
RUN chmod +x /run.sh
ENTRYPOINT []
CMD [ "/run.sh" ]
