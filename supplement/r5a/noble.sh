#!/usr/bin/env bash
set -euo pipefail
# Linux x86_64 with unprivileged user namespaces, bwrap, curl, GNU tar and Python 3.
# Arguments and result directories are separate from the product or Git checkout.
mode=${1:?use build or smoke}
work=$(realpath -m "${2:?absolute environment workspace}")
here=$(cd "$(dirname "$0")" && pwd)
digest=65cefd09a5e943921ecd3a6e5414c603db2eb161e9eb48f2e2ccc63486dc7dc0
node_sha=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb
root="$work/noble"
if [[ $mode == smoke && -n ${R5A_ROOT_OVERRIDE:-} ]]; then root=$(realpath "$R5A_ROOT_OVERRIDE"); fi
layer_mount=()
if [[ -n ${R5A_BROWSER_PAYLOAD:-} ]]; then
  layer_mount=(--ro-bind "$(realpath "$R5A_BROWSER_PAYLOAD")" /ms-playwright)
fi
if [[ $mode == build ]]; then
  mkdir -p "$work/layers" "$work/node24"
  mkdir "$root"
  printf '%s  %s\n' "$digest" "$here/noble-browser-image.json" | sha256sum -c
  python3 - "$here/noble-browser-image.json" "$work/layers" <<'PY'
import hashlib, json, subprocess, sys
from pathlib import Path
manifest, stored = Path(sys.argv[1]), Path(sys.argv[2])
for layer in json.loads(manifest.read_bytes())["layers"]:
    digest = layer["digest"].split(":")[1]
    target = stored / digest
    if not target.exists():
        subprocess.run(["curl", "-fsSL", "--retry", "1", "--max-time", "240",
            "https://mcr.microsoft.com/v2/playwright/blobs/sha256:" + digest,
            "-o", str(target)], check=True)
    with target.open("rb") as f:
        if target.stat().st_size != layer["size"] or hashlib.file_digest(f, "sha256").hexdigest() != digest:
            raise SystemExit("layer digest or size mismatch: " + digest)
    print(target)
PY
  while IFS= read -r layer; do
    # Apply only the pinned manifest's ordinary OCI whiteouts. Unknown ones
    # are refused. Process them before extracting the new layer.
    names=$(tar -tzf "$layer" | awk -F/ '$NF ~ /^\.wh\./ {print}')
    while IFS= read -r name; do
      case "${name#./}" in
        '') ;;
        root/.wh..npm) rm -rf -- "$root/root/.npm" ;;
        tmp/.wh.playwright-core.tar.gz) rm -f -- "$root/tmp/playwright-core.tar.gz" ;;
        *) printf 'Unrecognized OCI whiteout %s\n' "$name" >&2; exit 1 ;;
      esac
    done <<< "$names"
    tar --no-same-owner --no-same-permissions --exclude='dev/*' --exclude='./dev/*' \
      --exclude='.wh.*' -xzf "$layer" -C "$root"
  done < <(python3 -c 'import json,sys
for item in json.load(open(sys.argv[1]))["layers"]:
 print(sys.argv[2]+"/"+item["digest"].split(":")[1])' "$here/noble-browser-image.json" "$work/layers")
  mkdir -p "$root/opt/fixed-node" "$root/opt/study-modules" "$root/study" "$root/result"
  if [[ ! -f $work/node24.tar.xz ]]; then
    curl -fsSL --max-time 50 https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz -o "$work/node24.tar.xz"
  fi
  printf '%s  %s\n' "$node_sha" "$work/node24.tar.xz" | sha256sum -c
  tar -xJf "$work/node24.tar.xz" --strip-components=1 -C "$work/node24"
  env PATH="$work/node24/bin:$PATH" npm install --prefix "$work/pw158" --ignore-scripts --no-audit --no-fund playwright@1.58.2
elif [[ $mode == smoke ]]; then
  out=$(realpath -m "${3:?new output directory}")
  mkdir "$out"
  {
    printf 'image=sha256:%s\nnode_archive_sha256=%s\n' "$digest" "$node_sha"
    printf 'network=host namespace, all page requests blocked by harness; Playwright control via loopback\n'
    uname -a
    nproc
    head -3 /proc/meminfo
    cat /proc/self/cgroup
  } > "$out/host.txt"
  timeout --kill-after=5s 45s bwrap --unshare-user --uid 0 --gid 0 --unshare-pid \
    --unshare-ipc --unshare-uts --die-with-parent --new-session --clearenv \
    --ro-bind "$root" / --dev /dev --proc /proc --tmpfs /tmp "${layer_mount[@]}" \
    --ro-bind "$work/node24" /opt/fixed-node --ro-bind "$work/pw158/node_modules" /opt/study-modules \
    --ro-bind "$here" /study --bind "$out" /result --dir /tmp/study-home \
    --setenv HOME /tmp/study-home --setenv NODE_PATH /opt/study-modules --setenv PATH /opt/fixed-node/bin:/usr/bin:/bin \
    --setenv LANG C.UTF-8 --setenv TZ UTC --setenv PLAYWRIGHT_BROWSERS_PATH /ms-playwright \
    --chdir /study /bin/bash -c '
      set -eu
      cat /etc/os-release > /result/os-release
      uname -a > /result/kernel.txt
      dpkg-query -W > /result/packages.tsv
      node -v > /result/node.txt
      npm -v > /result/npm.txt
      locale > /result/locale.txt
      env | LC_ALL=C sort > /result/environment.txt
      cp /opt/study-modules/playwright-core/browsers.json /result/browsers.json
      sha256sum /opt/fixed-node/bin/node \
        /ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-linux64/chrome-headless-shell \
        /ms-playwright/webkit-2248/pw_run.sh /ms-playwright/webkit-2248/minibrowser-wpe/MiniBrowser \
        /ms-playwright/webkit-2248/minibrowser-wpe/bin/MiniBrowser > /result/executables.sha256
      node /study/smoke.cjs /result
    '
else
  printf 'Usage: %s build <workspace> | smoke <workspace> <new evidence directory>\n' "$0" >&2
  exit 2
fi
