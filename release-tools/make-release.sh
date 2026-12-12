#!/usr/bin/env bash
# =============================================================================
# make-release.sh — OPS-3: build one customer release folder the same way every time.
#
# Run on the build machine (laptop Docker Desktop / Git Bash, or Linux) from the fs-cp repo:
#   bash release-tools/make-release.sh --version 1.6.0 --commit <fs-cp commit> --prev releases/2026-12-12
#
# What it does (stops at the first problem, prints why):
#   1. Refuses a version that was used before (an omni/*:<version> image or a release folder
#      with that IMAGE_TAG already exists) — a rebuild always gets a NEW version (e.g. 1.6.1).
#   2. Exports <commit> with `git -c core.autocrlf=false archive` (all files LF; CRLF breaks
#      the containers: "/bin/sh\r") and checks that no shell/JS/YAML/Lua/Dockerfile has CRLF.
#   3. Builds all 7 platform images from that export with OCI labels
#      org.opencontainers.image.{version,revision,created} (visible in `docker inspect`).
#   4. Writes releases/<date>/ : deploy/ (from the export, dev-only docs removed, IMAGE_TAG),
#      images/*.tar.gz (7 platform + postgres + redis), freeswitch/lua from the repo,
#      freeswitch/sounds + templates, piper-models, reference and the guides copied from --prev
#      (the guides must then be edited by hand for the new version).
#   5. Writes images/IMAGE-IDS.txt (image IDs + labels) and checksums/SHA256SUMS, then checks
#      them with `sha256sum -c`, `bash -n` on every deploy script, and a docker load round trip.
#
# It never pushes, never touches a server, never prints a secret (deploy/.env is never copied).
# The build uses deploy/.env of this repo only for build arguments (it is not shipped).
# =============================================================================
set -euo pipefail

die() { echo "make-release: STOP: $*" >&2; exit 1; }
say() { echo "make-release: $*"; }

VERSION="" COMMIT="" PREV="" DATE="$(date -u +%Y-%m-%d)"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --version) VERSION="$2"; shift 2 ;;
    --commit)  COMMIT="$2";  shift 2 ;;
    --prev)    PREV="$2";    shift 2 ;;
    --date)    DATE="$2";    shift 2 ;;
    *) die "unknown option $1 (use --version X.Y.Z --commit <sha> --prev releases/<old>)" ;;
  esac
done
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--version must look like 1.6.0"
[[ -n "$COMMIT" ]] || die "--commit is required (the fs-cp commit to release)"
[[ -n "$PREV" && -f "$PREV/INSTALL-GUIDE.md" ]] || die "--prev must be the previous release folder (has INSTALL-GUIDE.md)"

ROOT="$(git rev-parse --show-toplevel)"; cd "$ROOT"
git cat-file -e "${COMMIT}^{commit}" 2>/dev/null || die "commit $COMMIT not found in $(basename "$ROOT")"
COMMIT="$(git rev-parse "$COMMIT")"
OUT="releases/$DATE"
SERVICES="cc-backend cc-frontend agent-desktop enrs-backend enrs-frontend nginx piper"

# 1. never reuse a version
for s in $SERVICES; do
  docker image inspect "omni/$s:$VERSION" >/dev/null 2>&1 && die "image omni/$s:$VERSION already exists: version $VERSION was used before. Pick a new version."
done
for t in releases/*/deploy/IMAGE_TAG; do
  [[ -f "$t" ]] && [[ "$(tr -d ' \r\n' < "$t")" == "$VERSION" ]] && die "release $(dirname "$(dirname "$t")") already uses version $VERSION."
done
[[ -e "$OUT" ]] && die "$OUT already exists (use --date for a second release on the same day)."
[[ -f deploy/.env ]] || die "deploy/.env (build arguments) is missing on this machine."

# 2. clean LF export
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
git -c core.autocrlf=false archive "$COMMIT" | tar x -C "$WORK"
bad=$(find "$WORK" -type f \( -name '*.sh' -o -name '*.js' -o -name '*.mjs' -o -name '*.yml' -o -name '*.yaml' -o -name '*.lua' -o -name 'Dockerfile' -o -name '*.conf' -o -name '*.sql' \) -exec grep -l $'\r' {} + 2>/dev/null || true)
[[ -z "$bad" ]] || die "files with Windows line endings in $COMMIT: $(echo "$bad" | sed "s#$WORK/##" | head -5 | tr '\n' ' ')"
say "export of ${COMMIT:0:8} is LF-only."

# 3. build with labels
CREATED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cp deploy/.env "$WORK/deploy/.env"
{
  echo "services:"
  for s in $SERVICES; do
    printf '  %s:\n    build:\n      labels:\n' "$s"
    printf '        org.opencontainers.image.version: "%s"\n        org.opencontainers.image.revision: "%s"\n        org.opencontainers.image.created: "%s"\n' "$VERSION" "$COMMIT" "$CREATED"
  done
} > "$WORK/deploy/release-labels.yml"
export CC_BACKEND_IMAGE="omni/cc-backend:$VERSION" CC_FRONTEND_IMAGE="omni/cc-frontend:$VERSION" \
       AGENT_IMAGE="omni/agent-desktop:$VERSION" ENRS_BACKEND_IMAGE="omni/enrs-backend:$VERSION" \
       ENRS_FRONTEND_IMAGE="omni/enrs-frontend:$VERSION" NGINX_IMAGE="omni/nginx:$VERSION" PIPER_IMAGE="omni/piper:$VERSION"
say "building $SERVICES (version $VERSION) ..."
( cd "$WORK/deploy" && docker compose -f docker-compose.yml -f release-labels.yml build --no-cache $SERVICES ) >"$WORK/build.log" 2>&1 \
  || { tail -30 "$WORK/build.log"; die "docker build failed (log above)."; }
for s in $SERVICES; do
  [[ "$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "omni/$s:$VERSION")" == "$COMMIT" ]] \
    || die "omni/$s:$VERSION has no revision label."
done

# 4. folder
mkdir -p "$OUT"/{images,checksums,freeswitch/lua}
cp -r "$WORK/deploy" "$OUT/deploy"
rm -f "$OUT/deploy/.env" "$OUT/deploy/release-labels.yml" "$OUT/deploy/DEPLOYMENT-GUIDE.md" "$OUT/deploy/DEPLOYMENT_GUIDE.md" \
      "$OUT/deploy/FUTURE_IMPROVEMENTS.md" "$OUT/deploy/PHASE5_REPORT.md" "$OUT/deploy/docker-compose.yml.bkp"
printf '%s\n' "$VERSION" > "$OUT/deploy/IMAGE_TAG"
cp "$WORK"/fs-cc/freeswitch/scripts/*.lua "$OUT/freeswitch/lua/"
for f in ens_blast_trigger ens_playback_handler ers_conference_bridge; do
  src=$(find "$WORK/fs-enrs/Lua-scripts" -name "$f.lua" | head -1); [[ -n "$src" ]] || die "$f.lua not found in fs-enrs/Lua-scripts"
  cp "$src" "$OUT/freeswitch/lua/"
done
[[ -f "$PREV/freeswitch/lua/INTERNAL_API.md" ]] && cp "$PREV/freeswitch/lua/INTERNAL_API.md" "$OUT/freeswitch/lua/"
cp -r "$PREV/freeswitch/sounds" "$PREV/freeswitch/templates" "$OUT/freeswitch/"
cp -r "$PREV/piper-models" "$PREV/reference" "$OUT/"
for g in INSTALL-GUIDE.md UPGRADE-EXISTING-SERVER.md README-FIRST.txt RELEASE-MANIFEST.txt; do
  [[ -f "$PREV/$g" ]] && cp "$PREV/$g" "$OUT/$g.FROM-PREVIOUS-EDIT-ME"
done

say "saving images ..."
for s in $SERVICES; do docker save "omni/$s:$VERSION" | gzip -6 > "$OUT/images/omni-$s-$VERSION.tar.gz"; done
for b in postgres:16-alpine redis:7-alpine; do
  docker image inspect "$b" >/dev/null 2>&1 || die "base image $b is not on this machine."
  docker save "$b" | gzip -6 > "$OUT/images/${b%%:*}-${b#*:}.tar.gz"
done

# 5. ids, checksums, checks
{
  echo "Release $DATE — image version $VERSION — fs-cp $COMMIT — built $CREATED"
  for s in $SERVICES; do printf '  %-28s %s\n' "omni/$s:$VERSION" "$(docker image inspect -f '{{.Id}}' "omni/$s:$VERSION")"; done
  for b in postgres:16-alpine redis:7-alpine; do printf '  %-28s %s\n' "$b" "$(docker image inspect -f '{{.Id}}' "$b")"; done
  echo "Check on the server: sudo docker image inspect -f '{{.Id}} {{index .Config.Labels \"org.opencontainers.image.revision\"}}' omni/cc-backend:$VERSION"
} > "$OUT/images/IMAGE-IDS.txt"

( cd "$OUT" && find . -type f ! -path './checksums/*' ! -name '*.FROM-PREVIOUS-EDIT-ME' | sed 's#^\./##' | LC_ALL=C sort | while read -r f; do sha256sum "$f"; done > checksums/SHA256SUMS )
( cd "$OUT" && sha256sum -c --quiet checksums/SHA256SUMS ) || die "checksum self-check failed."
n=0; while read -r s; do bash -n "$s" || n=$((n+1)); done < <(find "$OUT/deploy" -name '*.sh'); [[ $n == 0 ]] || die "$n deploy scripts fail bash -n."
id1=$(docker image inspect -f '{{.Id}}' "omni/nginx:$VERSION"); docker rmi "omni/nginx:$VERSION" >/dev/null
docker load -i "$OUT/images/omni-nginx-$VERSION.tar.gz" >/dev/null
[[ "$(docker image inspect -f '{{.Id}}' "omni/nginx:$VERSION")" == "$id1" ]] || die "docker load round trip changed the nginx image ID."

say "DONE: $OUT ($(du -sh "$OUT" | cut -f1)). Checksums written BEFORE the guide edits:"
say "  1. edit the *.FROM-PREVIOUS-EDIT-ME guides for $VERSION and rename them,"
say "  2. re-run: (cd $OUT && find . -type f ! -path './checksums/*' | sed 's#^\./##' | LC_ALL=C sort | xargs sha256sum > checksums/SHA256SUMS)"
say "  3. run the upgrade test (FS-ENGINEERING/evidence/fscp-release-2026-12-12-upgrade/run.sh) against this folder."
