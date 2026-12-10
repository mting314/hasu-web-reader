#!/usr/bin/env bash
# Deploy hasu-admin, the private monitoring site (server.mjs), to Cloud Run (project future-name-201021).
# Its service account can read logs, metrics and the share counter, and manage the two share buckets
# (for takedowns); nothing else, and no access to the asset bucket.
set -euo pipefail

PROJECT="${GCP_PROJECT:-future-name-201021}"
REGION="${GCP_REGION:-us-central1}"
SERVICE="${CLOUD_RUN_SERVICE:-hasu-admin}"
SHARE_BUCKET="${HASU_SHARE_BUCKET:-hasu-web-reader-share}"
STAGING_BUCKET="${HASU_SHARE_STAGING_BUCKET:-${SHARE_BUCKET}-staging}"
FIRESTORE_DB="${FIRESTORE_DB:-hasu-share}"
SECRET_NAME="${SESSION_SECRET_NAME:-hasu-admin-session-key}"
SA_NAME="hasu-admin"
SA_EMAIL="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"
DIR="$(cd "$(dirname "$0")" && pwd)"

if ! gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$SA_NAME" --project="$PROJECT" --display-name="Hasu admin site (read-only + share takedowns)"
fi

# the session cookie's HMAC key: made once; rotating it (a new version) signs everyone out
if ! gcloud secrets describe "$SECRET_NAME" --project="$PROJECT" >/dev/null 2>&1; then
  openssl rand -hex 32 | gcloud secrets create "$SECRET_NAME" --project="$PROJECT" --replication-policy=automatic --data-file=- >/dev/null
fi
gcloud secrets add-iam-policy-binding "$SECRET_NAME" --project="$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" --role="roles/secretmanager.secretAccessor" >/dev/null

for role in roles/logging.viewer roles/monitoring.viewer; do
  gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:${SA_EMAIL}" --role="$role" --condition=None >/dev/null
done
# the share counter's database only
gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/datastore.viewer" \
  --condition="expression=resource.name==\"projects/${PROJECT}/databases/${FIRESTORE_DB}\",title=hasu-share-db-only,description=Share counter database only" >/dev/null
# takedowns delete clips and write tombstones (services/asset-signer/delete-share.sh does the same)
for bucket in "$SHARE_BUCKET" "$STAGING_BUCKET"; do
  gcloud storage buckets add-iam-policy-binding "gs://${bucket}" --project="$PROJECT" \
    --member="serviceAccount:${SA_EMAIL}" --role="roles/storage.objectAdmin" >/dev/null
done

# --allow-unauthenticated: the site does its own sign-in (Sign in with Google + ALLOWED_EMAILS), so
# it works from a phone; every /api route checks the session
gcloud run deploy "$SERVICE" \
  --project="$PROJECT" \
  --region="$REGION" \
  --source="$DIR" \
  --service-account="$SA_EMAIL" \
  --allow-unauthenticated \
  --cpu=1 \
  --memory=256Mi \
  --concurrency=40 \
  --max-instances=1 \
  --env-vars-file="${DIR}/env.yaml" \
  --set-secrets="SESSION_SECRET=${SECRET_NAME}:latest"
