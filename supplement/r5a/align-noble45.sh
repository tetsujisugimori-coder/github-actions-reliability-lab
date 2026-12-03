#!/usr/bin/env bash
set -euo pipefail
# Restricted A3 inputs, extracted from the already-preserved source by the user or review agent.
# The base archive is the only layer of the pinned Ubuntu Official Image amd64 manifest.
input=$(realpath "${1:?A3 input folder}")
manifest=$(realpath "${2:?Ubuntu manifest.json}")
archive=$(realpath "${3:?Ubuntu layer archive}")
work=$(realpath -m "${4:?new scratch folder}")
mcr=$(realpath "${5:?verified MCR rootfs for the browser payload}")
root="$work/ci-aligned-image/rootfs"
printf '%s  %s\n' b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486 "$manifest" | sha256sum -c
printf '%s  %s\n' 245c91b0e5fdf53496508e0512203aedfb2d8e88a84e17c78745832cfec9fa71 "$archive" | sha256sum -c
mkdir "$work"
mkdir -p "$root"
cp "$input"/{align-apt.sh,prefetch-apt.py,configure-rootless.sh,ci-observed-apt.tsv} "$work/"
tar --no-same-owner --no-same-permissions -xzf "$archive" -C "$root"
mkdir -p "$root/etc/apt/sources.list.d" "$root/ms-playwright" "$root/opt/fixed-node" \
  "$root/opt/study-modules" "$root/study" "$root/result"
cp "$input/ci-aligned-image/ubuntu.sources" "$root/etc/apt/sources.list.d/ubuntu.sources"
printf '#!/bin/sh\nexit 101\n' > "$root/usr/sbin/policy-rc.d"
chmod +x "$root/usr/sbin/policy-rc.d"
ln -s "$mcr/ms-playwright" "$work/browser-payload"
cd "$work"
timeout --kill-after=5s 105s bash align-apt.sh update > apt-update.log 2>&1
timeout --kill-after=5s 35s bash align-apt.sh plan > ci-aligned-image/apt-plan.log 2>&1
timeout --kill-after=5s 190s python3 prefetch-apt.py > apt-prefetch.log 2>&1
if ! timeout --kill-after=5s 100s bash align-apt.sh cached > apt-install.log 2>&1; then
  timeout --kill-after=5s 45s bash configure-rootless.sh > apt-configure.log 2>&1
fi
bwrap --unshare-user --uid 0 --gid 0 --unshare-pid --die-with-parent --ro-bind "$root" / \
  --proc /proc --dev /dev /usr/bin/dpkg-query -W > actual-packages.tsv
python3 - <<'PY'
from pathlib import Path
installed = dict(row.split('\t',1) for row in Path('actual-packages.tsv').read_text().splitlines())
rows = [line.split('\t') for line in Path('ci-observed-apt.tsv').read_text().splitlines()[1:]]
mismatches = [(name, wanted, installed.get(name, installed.get(name+':amd64'))) for name, _, wanted in rows
              if wanted and wanted != installed.get(name, installed.get(name+':amd64'))]
print(f'pinned={sum(bool(row[2]) for row in rows)} mismatches={len(mismatches)}')
for row in mismatches:
    print('\t'.join(str(value) for value in row))
if mismatches:
    raise SystemExit(1)
PY
