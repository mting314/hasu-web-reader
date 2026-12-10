# Monitoring hasu-web-reader

Two things watch the deployed site, both in project `future-name-201021`:

- **`hasu-admin`**, a private site at `https://hasu-admin-278890546984.us-central1.run.app`
  (`services/admin/`), for looking at things: share-link health, the shared-clip gallery with
  takedowns, which lives people open, the signer's traffic, bucket sizes.
- **Cloud Monitoring** (`services/monitoring/setup.sh`): two log-based metrics, the
  `hasu-web-reader` dashboard and four email alerts, for being told when something breaks.

Both read the same sources: the signer's request logs (Cloud Run writes one per request) and the
structured share-link logs from `services/asset-signer/share.mjs` (`jsonPayload.event` =
`share-create`, `share-done`, `share-mux`, `share-client-failure`, …).

## The admin site (`services/admin/`)

| Tab | Shows | From |
| --- | --- | --- |
| Overview | today's shares against the daily cap; per day: clips published, refusals, server failures, browser failures; refusals by reason; browser failures by step and browser; reCAPTCHA scores; median publish time and clip size; lives opened per day and the most opened lives (localhost traffic left out); the signer's requests by status class, p95 latency and instances; bucket sizes | share logs and signer request logs (Logging API), Cloud Run and Cloud Storage metrics (Monitoring API), the share counter in Firestore `hasu-share` |
| Shares | every shared clip, newest first: the clip and thumbnail, live, time, size, cast, and its share and viewer links. **Take down** does what `services/asset-signer/delete-share.sh` does (deletes the clip and thumbnail, leaves a `removed` tombstone with the reason and who removed it) | `gs://hasu-web-reader-share` |
| Events | the signer's share warnings and errors (or everything) over 1–30 days, each expandable to its full JSON, plus every sign-in and takedown on this site | Logging API |

The overview is cached for 2 minutes and the share list for 1. Lives opened counts the signer's
requests for `live/<id>/index.json`, i.e. viewer loads, split by the page's host.

**Sign-in.** The page uses Sign in with Google (Google Identity Services). The server checks the ID
token itself (`auth.mjs`): RS256 against Google's published keys, audience = `GOOGLE_CLIENT_ID`,
issuer, expiry, a verified email on `ALLOWED_EMAILS`. It then sets its own session cookie (HMAC-signed
with `SESSION_SECRET`, HttpOnly, Secure, SameSite=Strict, 7 days). Every `/api` route checks the
session and that its email is still on the allowlist, so removing an address and redeploying ends its
sessions. Rotating the secret (`gcloud secrets versions add hasu-admin-session-key`, then redeploy)
signs everyone out. Requests that change something (sign-in, takedowns) must be JSON from the site's
own origin. Sign-ins (and refused ones) and takedowns are logged as `admin-login` / `admin-takedown`.

**The OAuth client** `278890546984-3e0brrdu8jb6137ku04u54vp9cu0m0jj.apps.googleusercontent.com`
(made by hand on 2026-12-10: Google has no API for standard OAuth clients). It's a Web application
client under *Google Auth Platform → Clients* in `future-name-201021`, with Authorized JavaScript
origins `https://hasu-admin-278890546984.us-central1.run.app`,
`https://hasu-admin-g6hnlr7cca-uc.a.run.app` (Cloud Run's two URLs) and `http://localhost:8090`
(local runs), and no redirect URIs. Its ID is public and lives in `services/admin/env.yaml`
(`GOOGLE_CLIENT_ID`).

A project has one branding / consent screen, and this project's belongs to another of the user's
apps, so Google's sign-in popup shows that app's name. Don't change that branding or its audience to
suit this site: the other app depends on it. Whether the audience is Testing or In production, the
allowlist is what keeps others out: Google may sign anyone in, but the server refuses any email not
on `ALLOWED_EMAILS`. Only the default `openid email profile` scopes are used, so nothing needs Google's
verification. A separate project would only change the popup's name (and the account is at its
project quota).

**Deploying:** `services/admin/deploy.sh`. It creates the `hasu-admin` service account and the
`hasu-admin-session-key` secret if they're missing, and grants the account only:
`logging.viewer` and `monitoring.viewer` on the project, `datastore.viewer` on the `hasu-share`
database (an IAM condition), `storage.objectAdmin` on the two share buckets (takedowns), and access
to its secret. Cloud Run: 256 MiB, max 1 instance, scales to zero, public ingress (the site does its
own sign-in so it works from a phone).

**Local run:** `node services/admin/server.mjs` with `GCP_ACCESS_TOKEN=$(gcloud auth print-access-token)`,
`SESSION_SECRET=$(openssl rand -hex 32)`, `ALLOWED_EMAILS=<you>`, `PORT=8090` and `ADMIN_DEV_LOGIN=1`
(a "Dev sign-in" button that skips Google; it only exists when `NODE_ENV` isn't `production`, which
the image sets, and only on localhost). Behind this Mac's sandbox proxy, add `NODE_USE_ENV_PROXY=1`.
Tests: `node services/admin/server.test.mjs`.

## Cloud Monitoring (`services/monitoring/`)

`services/monitoring/setup.sh [email]` creates or updates everything by name (safe to re-run):

- Log-based metrics `hasu_share_events` (labels `event`, `outcome`, `status`) and `hasu_live_opens`
  (labels `live`, `site` = the page's host). They count from when they were created.
- The dashboard **hasu-web-reader** (`dashboard.json`): share events per hour, lives opened per day,
  signer requests, p95 latency and instances, hasu bucket sizes, and a panel of share warnings.
- Alerts, emailed to the given address (default: the gcloud account):

| Alert | Fires when |
| --- | --- |
| hasu share: server failure | any share ERROR (ffmpeg mux, GCS, Firestore, reCAPTCHA, signing); at most one email an hour |
| hasu share: daily cap reached | a create is refused for the daily cap; at most one every 6 hours |
| hasu signer: 5xx errors | more than 20 5xx responses in 5 minutes |
| hasu share: browser failures | more than 10 `share-client-failure`s in an hour |

Edit the files in `metrics/`, `policies/` or `dashboard.json` and re-run the script; the dashboard
is replaced, policies are patched. The project also has an older alert, "ll-bot VM down", which the
script leaves alone.

## Not covered yet

- **Spend.** Billing data isn't exported, so neither the site nor the dashboard shows cost; the
  budget alert (120/150/200% of last month) is the only cost signal. Turning on billing export to
  BigQuery would let the site chart spend, from that day on.
- ll-bot, ll-predictions, ll-commit and ll-export run in the same project but aren't on the site.
