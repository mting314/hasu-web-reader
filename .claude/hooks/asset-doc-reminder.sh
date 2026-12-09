#!/usr/bin/env bash
# PostToolUse hook: after an agent writes to the asset bucket, redeploys the signer, or edits the
# code that serves/loads assets, remind it to bring docs/asset-server.md up to date.
# Reads the hook payload (JSON) on stdin; prints a PostToolUse additionalContext JSON or nothing.
set -euo pipefail

payload="$(cat)"
tool="$(jq -r '.tool_name // empty' <<<"$payload")"
reason=""

case "$tool" in
  Bash)
    cmd="$(jq -r '.tool_input.command // empty' <<<"$payload")"
    # the scripts run as a command (start of a line or after ; & | ( , optionally behind VAR=x or
    # bash/sh), not merely named as a path in git diff, grep, etc.
    run='(^|[;&|(])[[:space:]]*([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*[[:space:]]+)*((bash|sh)[[:space:]]+)?[^[:space:];&|]*'
    if grep -Eq "${run}(upload_assets_gcs\.sh|update_store_manifest\.sh|asset-signer/deploy\.sh)" <<<"$cmd" \
      || grep -Eq 'gcloud run (deploy|services update)' <<<"$cmd"; then
      reason="ran an asset upload / signer deploy script"
    elif grep -Eq 'gcloud storage (rm|objects update|buckets update|buckets add-iam-policy-binding|buckets remove-iam-policy-binding)[^;&|]*gs://hasu-web-reader-assets' <<<"$cmd"; then
      reason="changed objects or settings in gs://hasu-web-reader-assets"
    # cp/mv/rsync whose destination (last argument of a command segment) is the bucket
    elif grep -Eq 'gcloud storage (cp|mv|rsync)[^;&|]*[[:space:]]gs://hasu-web-reader-assets[^[:space:];&|]*/?[[:space:]]*($|[;&|])' <<<"$cmd"; then
      reason="uploaded to gs://hasu-web-reader-assets"
    fi
    ;;
  Edit|Write|MultiEdit)
    file="$(jq -r '.tool_input.file_path // .tool_response.filePath // empty' <<<"$payload")"
    if grep -Eq '(services/asset-signer/|src/remoteAssets\.ts$|scripts/(upload_assets_gcs|update_store_manifest|upload_docs_media)\.sh$|scripts/(cache_episode_assets|update_asset_versions)\.py$|\.github/workflows/deploy-pages\.yml$)' <<<"$file"; then
      reason="edited ${file##*/hasu-web-reader/}"
    fi
    ;;
esac

[ -z "$reason" ] && exit 0

jq -n --arg r "$reason" '{
  hookSpecificOutput: {
    hookEventName: "PostToolUse",
    additionalContext: ("You just " + $r + ". docs/asset-server.md documents the asset bucket, the signer and how the app loads assets. Before finishing, check whether this change makes it out of date (new or removed top-level folders or folder layouts, object counts/sizes, signer env/prefixes/hosts, IAM, scripts, env vars) and update it if so; see its \"Keeping this doc current\" section. Skip this if nothing it describes changed.")
  }
}'
