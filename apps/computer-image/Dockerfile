FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates chromium fonts-dejavu-core openbox python3 scrot x11-utils xclip xdotool xterm xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 desktop \
    && useradd --uid 10001 --gid desktop --create-home --shell /bin/bash desktop \
    && install -o desktop -g desktop -d -m 0700 /home/desktop/.hyperbot /home/desktop/Downloads /home/desktop/Exports

RUN apt-get update -qq && apt-get install -y --no-install-recommends fonts-wqy-zenhei wmctrl && rm -rf /var/lib/apt/lists/*

COPY --chmod=0755 desktop.sh /usr/local/bin/hyperbot-desktop
COPY --chmod=0755 control.py /usr/local/bin/hyperbot-desktop-control
USER 10001:10001
ENV HOME=/home/desktop DISPLAY=:99
WORKDIR /home/desktop
ENTRYPOINT ["/usr/local/bin/hyperbot-desktop"]
