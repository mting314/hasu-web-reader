#!/usr/bin/env bash
# Deploy the GCS V4 signed-URL redirect service to Cloud Run (project future-name-201021).
set -euo pipefail

PROJECT="${GCP_PROJECT:-future-name-201021}"
REGION="${GCP_REGION:-us-central1}"
SERVICE="${CLOUD_RUN_SERVICE:-hasu-asset-signer}"
BUCKET="${HASU_ASSET_BUCKET:-hasu-web-reader-assets}"
SECRET_NAME="${DEV_KEY_SECRET:-hasu-dev-access-key}"
SA_NAME="hasu-asset-signer"
SA_EMAIL="${SA_NAME}@${PROJECT}.iam.gserviceaccount.com"
DIR="$(cd "$(dirname "$0")" && pwd)"

if ! gcloud iam service-accounts describe "$SA_EMAIL" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$SA_NAME" \
    --project="$PROJECT" \
    --display-name="Hasu Web Reader GCS V4 URL Signer"
fi

# Least-privilege: read-only object access on the asset bucket (object admin only on the share bucket
# below), self signBlob, and dev-key secret.
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET}" \
  --project="$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectViewer" >/dev/null

# Shared viewer clips (share.mjs): a separate, public bucket, so the asset bucket stays private. The
# signer writes there (pending meta, ready meta) and signs the browser's PUT uploads.
SHARE_BUCKET="${HASU_SHARE_BUCKET:-hasu-web-reader-share}"
if ! gcloud storage buckets describe "gs://${SHARE_BUCKET}" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://${SHARE_BUCKET}" \
    --project="$PROJECT" \
    --location=US \
    --uniform-bucket-level-access
fi
# Any origin: a PUT needs a signed URL anyway (and GCS CORS origins can't wildcard localhost's port)
cat > "${TMPDIR:-/tmp}/share-cors.json" <<'JSON'
[{"origin": ["*"],
  "method": ["PUT", "GET", "HEAD"],
  "responseHeader": ["Content-Type", "Range", "x-goog-content-length-range"],
  "maxAgeSeconds": 3600}]
JSON
cat > "${TMPDIR:-/tmp}/share-lifecycle.json" <<'JSON'
{"rule": [{"action": {"type": "Delete"}, "condition": {"age": 365}}]}
JSON
gcloud storage buckets update "gs://${SHARE_BUCKET}" \
  --project="$PROJECT" \
  --cors-file="${TMPDIR:-/tmp}/share-cors.json" \
  --lifecycle-file="${TMPDIR:-/tmp}/share-lifecycle.json" >/dev/null
gcloud storage buckets add-iam-policy-binding "gs://${SHARE_BUCKET}" \
  --project="$PROJECT" \
  --member="allUsers" \
  --role="roles/storage.objectViewer" >/dev/null
gcloud storage buckets add-iam-policy-binding "gs://${SHARE_BUCKET}" \
  --project="$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectAdmin" >/dev/null

# Uploads land in a private staging bucket first and only checked clips are copied into the public one,
# so a refused or abandoned upload is never downloadable. Everything there (u/ uploads) is deleted
# after a day.
STAGING_BUCKET="${HASU_SHARE_STAGING_BUCKET:-${SHARE_BUCKET}-staging}"
if ! gcloud storage buckets describe "gs://${STAGING_BUCKET}" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://${STAGING_BUCKET}" \
    --project="$PROJECT" \
    --location=US \
    --uniform-bucket-level-access \
    --public-access-prevention
fi
cat > "${TMPDIR:-/tmp}/staging-lifecycle.json" <<'JSON'
{"rule": [{"action": {"type": "Delete"}, "condition": {"age": 1}}]}
JSON
gcloud storage buckets update "gs://${STAGING_BUCKET}" \
  --project="$PROJECT" \
  --cors-file="${TMPDIR:-/tmp}/share-cors.json" \
  --lifecycle-file="${TMPDIR:-/tmp}/staging-lifecycle.json" >/dev/null
gcloud storage buckets add-iam-policy-binding "gs://${STAGING_BUCKET}" \
  --project="$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectAdmin" >/dev/null

# Share abuse limits (share.mjs): the daily cap's counter lives in its own Firestore database, and
# creates carry a reCAPTCHA Enterprise token the signer scores. The site key is made once (by hand,
# public; it's RECAPTCHA_SITE_KEY in env.yaml and VITE_RECAPTCHA_SITE_KEY in the Pages workflow):
#   gcloud recaptcha keys create --web --integration-type=score \
#     --domains=mting314.github.io,localhost,127.0.0.1 --display-name="hasu-web-reader share"
FIRESTORE_DB="${HASU_FIRESTORE_DB:-hasu-share}"
gcloud services enable firestore.googleapis.com recaptchaenterprise.googleapis.com --project="$PROJECT" >/dev/null
if ! gcloud firestore databases describe --database="$FIRESTORE_DB" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud firestore databases create --database="$FIRESTORE_DB" --project="$PROJECT" \
    --location="$REGION" --type=firestore-native
fi
# old days' counter documents go by their expireAt
gcloud firestore fields ttls update expireAt --database="$FIRESTORE_DB" --project="$PROJECT" \
  --collection-group=shareQuota --enable-ttl --async >/dev/null
# Firestore access for this one database only (an IAM condition), and reCAPTCHA assessments
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/datastore.user" \
  --condition="expression=resource.name==\"projects/${PROJECT}/databases/${FIRESTORE_DB}\",title=hasu-share-db-only,description=Share counter database only" \
  --format=none
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/recaptchaenterprise.agent" \
  --condition=None \
  --format=none

gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --project="$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/iam.serviceAccountTokenCreator" >/dev/null

gcloud secrets add-iam-policy-binding "$SECRET_NAME" \
  --project="$PROJECT" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor" >/dev/null

gcloud run deploy "$SERVICE" \
  --project="$PROJECT" \
  --region="$REGION" \
  --source="$DIR" \
  --service-account="$SA_EMAIL" \
  --allow-unauthenticated \
  --cpu=1 \
  --memory=512Mi \
  --concurrency=250 \
  --max-instances=5 \
  --env-vars-file="${DIR}/env.yaml" \
  --set-secrets="DEV_ACCESS_KEY=${SECRET_NAME}:latest"
