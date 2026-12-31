#!/bin/bash
# Rebuilds everything drive.cjs needs, in a fresh container (root, Ubuntu 24.04). About 1-2 minutes.
# Hosts used: archive/security.ubuntu.com, github.com (release asset), conda.anaconda.org.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q --no-install-recommends xvfb gcc pkg-config libwebkit2gtk-4.1-0 webkit2gtk-driver libwebkit2gtk-4.1-dev
mkdir -p webkit/gio
gcc -O1 -Wall -Wno-deprecated-declarations webkit-src/launcher.c -o webkit/wk-launcher $(pkg-config --cflags --libs webkit2gtk-4.1)
gcc -O1 -Wall -shared -fPIC webkit-src/netmon.c -o webkit/gio/libdrivenetmon.so $(pkg-config --cflags --libs gio-2.0)
if [ ! -x ff/bin/firefox ] || [ ! -x ff/bin/geckodriver ]; then
  dl=$(mktemp -d); trap 'rm -rf "$dl"' EXIT
  curl -sSfL -o "$dl/micromamba" https://github.com/mamba-org/micromamba-releases/releases/latest/download/micromamba-linux-64
  chmod +x "$dl/micromamba"; rm -rf ff
  MAMBA_ROOT_PREFIX="$dl/root" "$dl/micromamba" create -y -q --no-rc -p "$PWD/ff" -c conda-forge --override-channels ${FIREFOX_SPEC:-firefox} geckodriver
fi
ff/bin/firefox --version; ff/bin/geckodriver --version | head -1; dpkg-query -W webkit2gtk-driver
