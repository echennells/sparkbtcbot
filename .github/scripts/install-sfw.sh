#!/usr/bin/env bash
# Installs Socket Firewall for CI, with its firewall binary pinned.
#
# sfw's npm package is a shim that downloads the firewall binary on first run,
# after asking GitHub's API for the newest release. Runners share IP addresses,
# so that unauthenticated API call gets rate-limited, and the install step
# failed three times (2026-11-22, 12-04, 12-16). Here the binary comes from the
# release's download URL instead (not the API), is checked against its SHA-256,
# and goes into the shim's own cache. SFW_SKIP_UPDATE_CHECK=1 then stops the
# shim from asking the API at all, and from swapping in a newer, unpinned binary.
#
# The pins match echennells/supply-chain-hardening (sfw_version,
# sfw_binary_version, sfw_binary_checksums), where Renovate tracks them: change
# them there and here together. The digest is the one GitHub lists for the
# release asset (checked 2026-12-27).
set -euo pipefail

SFW_VERSION="2.0.6"
SFW_BINARY_VERSION="v1.16.0"
SFW_BINARY_SHA256_LINUX_X86_64="1f24d2628aeb3995f1f2651509e37641c7c41d07749ac68594ecb5bb2dd44d8a"

die() { echo "::error::install-sfw: $*" >&2; exit 1; }

plat=$(node -p 'process.platform + "-" + process.arch')
[ "$plat" = "linux-x64" ] || die "no sfw binary is pinned for $plat"
asset=sfw-free-linux-x86_64

npm install -g "sfw@$SFW_VERSION"

# The package folder, found from the shim itself (bin/sfw -> <pkg>/dist/sfw.mjs):
# that is where the shim looks for its cache.
shim=$(readlink -f "$(command -v sfw)")
pkg=${shim%/*}
pkg=${pkg%/*}
grep -Eq '"name": *"sfw"' "$pkg/package.json" || die "$pkg is not the sfw package"
cache=$pkg/.sfw-cache

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --proto '=https' --retry 3 -o "$tmp/$asset" \
  "https://github.com/SocketDev/sfw-free/releases/download/$SFW_BINARY_VERSION/$asset"
echo "$SFW_BINARY_SHA256_LINUX_X86_64  $tmp/$asset" | sha256sum -c --quiet - \
  || die "the downloaded binary's SHA-256 does not match the pin"
mkdir -p "$cache/$SFW_BINARY_VERSION"
install -m 0755 "$tmp/$asset" "$cache/$SFW_BINARY_VERSION/$asset"
ln -sfn "$cache/$SFW_BINARY_VERSION/$asset" "$cache/latest"

# Later steps (`sfw npm ci`) must not check for updates either.
if [ -n "${GITHUB_ENV:-}" ]; then echo "SFW_SKIP_UPDATE_CHECK=1" >> "$GITHUB_ENV"; fi
SFW_SKIP_UPDATE_CHECK=1 sfw --version
