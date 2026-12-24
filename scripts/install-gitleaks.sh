#!/bin/sh
# Install the pinned gitleaks release into <dest> (default: .git/gitleaks),
# verifying its sha256 first. The ONE pin for gitleaks: the pre-commit hook
# (`npm run hooks:install`) and checks.yml's `secrets` job both install through it,
# so the two can never scan with different versions.
#
# Not an npm package on purpose: gitleaks is a Go binary with no official npm
# release, and the wrappers fetch it from an install script, which would be
# third-party code around a security tool.
#
# Bumping: take each platform's sha256 from the release's checksums.txt AND
# from GitHub's asset digest (`gh api repos/gitleaks/gitleaks/releases/tags/vX
# --jq '.assets[] | "\(.name) \(.digest)"'`), and change them only if the two
# agree.
set -eu

GITLEAKS_VERSION=8.30.1

dest="${1:-$(git rev-parse --git-path gitleaks)}"

case "$(uname -s)/$(uname -m)" in
  Darwin/arm64) platform=darwin_arm64 sha256=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  Darwin/x86_64) platform=darwin_x64 sha256=dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709 ;;
  Linux/x86_64) platform=linux_x64 sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  Linux/aarch64 | Linux/arm64) platform=linux_arm64 sha256=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;;
  *)
    echo "install-gitleaks: no pinned build for $(uname -s)/$(uname -m); install gitleaks $GITLEAKS_VERSION yourself" >&2
    exit 1
    ;;
esac

if [ -x "$dest/gitleaks" ] && [ "$(cat "$dest/VERSION" 2>/dev/null)" = "$GITLEAKS_VERSION" ]; then
  echo "gitleaks $GITLEAKS_VERSION already installed in $dest"
  exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
archive="gitleaks_${GITLEAKS_VERSION}_${platform}.tar.gz"
curl -sSfL -o "$tmp/$archive" \
  "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${archive}"

if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$tmp/$archive" | cut -d' ' -f1)
else
  actual=$(shasum -a 256 "$tmp/$archive" | cut -d' ' -f1)
fi
if [ "$actual" != "$sha256" ]; then
  echo "install-gitleaks: sha256 mismatch for $archive (expected $sha256, got $actual); not installing" >&2
  exit 1
fi

tar -xzf "$tmp/$archive" -C "$tmp" gitleaks
mkdir -p "$dest"
mv "$tmp/gitleaks" "$dest/gitleaks"
chmod +x "$dest/gitleaks"
echo "$GITLEAKS_VERSION" > "$dest/VERSION"
echo "gitleaks $GITLEAKS_VERSION installed in $dest"
