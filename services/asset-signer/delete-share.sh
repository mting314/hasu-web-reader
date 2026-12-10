#!/usr/bin/env bash
# Take shared clips down (share.mjs): delete a share's clip and thumbnail from the public share bucket
# and leave a "removed" tombstone as its meta, so its link shows "This clip was removed" (no video)
# instead of a broken embed. The signer re-reads meta at most 10 minutes later, and the clip files had
# a 1-hour Cache-Control, so a takedown is complete within the hour (Discord's own copy of an embed
# it already showed is out of our hands).
#
#   services/asset-signer/delete-share.sh [--reason TEXT] <id or link>...
#   services/asset-signer/delete-share.sh --list [N]     # the N most recent shares (default 20)
#
# A link can be any form people paste: …/live.html?live=…&t=…&clip=<id>, …/s/<id>, or the bare id.
set -euo pipefail

PROJECT="${GCP_PROJECT:-future-name-201021}"
SHARE_BUCKET="${HASU_SHARE_BUCKET:-hasu-web-reader-share}"
STAGING_BUCKET="${HASU_SHARE_STAGING_BUCKET:-${SHARE_BUCKET}-staging}"

if [[ "${1:-}" == "--list" ]]; then
  n="${2:-20}"
  # newest first: creation time, id, then the meta's live / time / title
  gcloud storage ls -l "gs://${SHARE_BUCKET}/s/*.json" --project="$PROJECT" \
    | awk '$1 ~ /^[0-9]+$/ {print $2, $3}' | sort -r | head -n "$n" \
    | while read -r created url; do
        meta="$(gcloud storage cat "$url" --project="$PROJECT" 2>/dev/null || echo '{}')"
        id="$(basename "$url" .json)"
        printf '%s  %s  %s\n' "$created" "$id" "$(printf '%s' "$meta" | python3 -c 'import json,sys
m=json.load(sys.stdin); print(m.get("status","?"), m.get("live",""), m.get("t",""), m.get("title",""))')"
      done
  exit 0
fi

reason=""
if [[ "${1:-}" == "--reason" ]]; then
  reason="${2:?--reason needs text}"
  shift 2
fi
[[ $# -gt 0 ]] || { sed -n '2,13p' "$0"; exit 1; }

for arg in "$@"; do
  id="$(printf '%s' "$arg" | sed -E 's/.*[?&]clip=([A-Za-z0-9]{10}).*/\1/; s#.*/s/([A-Za-z0-9]{10}).*#\1#')"
  if [[ ! "$id" =~ ^[A-Za-z0-9]{10}$ ]]; then
    echo "skip: no share id in '$arg'" >&2
    continue
  fi
  before="$(gcloud storage cat "gs://${SHARE_BUCKET}/s/${id}.json" --project="$PROJECT" 2>/dev/null || echo '')"
  if [[ -z "$before" ]]; then
    echo "skip: no share ${id}" >&2
    continue
  fi
  echo "${id}: ${before}"
  for ext in mp4 webm jpg; do
    gcloud storage rm "gs://${SHARE_BUCKET}/s/${id}.${ext}" --project="$PROJECT" --quiet >/dev/null 2>&1 || true
  done
  gcloud storage rm "gs://${STAGING_BUCKET}/u/${id}.*" --project="$PROJECT" --quiet >/dev/null 2>&1 || true
  # the tombstone keeps where it pointed, for the record, but nothing the share page would show
  printf '%s' "$before" | python3 -c '
import json, sys, datetime
m = json.load(sys.stdin)
print(json.dumps({"status": "removed", "removedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
                  "reason": sys.argv[1], "live": m.get("live"), "t": m.get("t"), "created": m.get("created")}))' "$reason" \
    | gcloud storage cp - "gs://${SHARE_BUCKET}/s/${id}.json" --project="$PROJECT" \
        --content-type=application/json --cache-control=no-cache >/dev/null
  echo "${id}: removed"
done
