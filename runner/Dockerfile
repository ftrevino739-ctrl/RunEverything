FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates dbus-x11 dpkg imagemagick libgtk-3-bin openbox util-linux x11-utils xdotool xvfb xterm \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 10001 --shell /bin/bash appuser
WORKDIR /home/appuser
USER 10001:10001
CMD ["/bin/sh", "-lc", "while :; do sleep 3600; done"]
