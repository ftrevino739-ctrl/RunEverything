FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive WINEDEBUG=-all
RUN dpkg --add-architecture i386 \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates dbus-x11 file strace imagemagick libgtk-3-bin openbox util-linux x11-utils xdotool xvfb \
       wine wine64 wine32:i386 winbind fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 10001 --shell /bin/bash appuser \
    && mkdir -p /home/appuser/Downloads /home/appuser/.local/share/applications \
    && chown -R 10001:10001 /home/appuser
WORKDIR /home/appuser
USER 10001:10001
CMD ["/bin/sh", "-lc", "while :; do sleep 3600; done"]
