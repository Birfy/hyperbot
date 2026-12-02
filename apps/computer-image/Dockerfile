FROM rust:1.85.1-bookworm AS rust

FROM debian:trixie-slim AS computer-use-build
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo/bin /usr/local/cargo/bin
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
ARG JIUWEN_COMPUTER_USE_REV=550e7d6801d1665bea81f0236ca18282d5f3169d
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates git python3-dev python3-venv \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git init -q && git fetch --depth=1 https://github.com/openJiuwen-ai/computer-use.git "$JIUWEN_COMPUTER_USE_REV" \
    && git checkout -q --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$JIUWEN_COMPUTER_USE_REV"
RUN python3 -m venv /opt/computer-use \
    && /opt/computer-use/bin/python -m pip install --no-cache-dir build 'pillow==12.3.0' regex setuptools wheel
RUN /opt/computer-use/bin/python -m build --no-isolation --wheel --outdir /tmp/wheels \
    && /opt/computer-use/bin/python -m pip install --no-cache-dir /tmp/wheels/*.whl
RUN /opt/computer-use/bin/python -c 'from pathlib import Path; import computer_use; from computer_use.interaction.read.accessibility import _ax_read; assets = Path(computer_use.__file__).with_name("_resources"); assert (assets / "backend.json").is_file() and not (assets / "backend-status.json").exists()'

FROM debian:trixie-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    at-spi2-core ca-certificates chromium curl dbus-daemon fonts-dejavu-core fonts-wqy-zenhei gir1.2-atspi-2.0 \
    libxkbcommon0 openbox python3 python3-gi wmctrl x11-utils xclip xdotool xterm xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 desktop \
    && useradd --uid 10001 --gid desktop --create-home --shell /bin/bash desktop \
    && install -o desktop -g desktop -d -m 0700 /home/desktop/.hyperbot /home/desktop/Downloads /home/desktop/Exports

COPY --from=computer-use-build /opt/computer-use /opt/computer-use
RUN /opt/computer-use/bin/python -m pip install --no-cache-dir 'playwright==1.65.1'
COPY --chmod=0755 desktop.sh /usr/local/bin/hyperbot-desktop
COPY --chmod=0755 control.py /usr/local/bin/hyperbot-desktop-control
COPY browser.py /usr/local/bin/hyperbot_browser.py
USER 10001:10001
ENV HOME=/home/desktop DISPLAY=:99 XDG_SESSION_TYPE=x11 XDG_RUNTIME_DIR=/tmp/hyperbot-session \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/hyperbot-session/bus ACCESSIBILITY_ENABLED=1
WORKDIR /home/desktop
ENTRYPOINT ["/usr/local/bin/hyperbot-desktop"]
