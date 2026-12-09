# hasu-web-reader — notes for agents

The full project notes (ground rules, where the game's assets come from, how they're exported,
the game's code) are in [CLAUDE.md](CLAUDE.md). Read it before starting work.

- **The asset server is documented in [`docs/asset-server.md`](docs/asset-server.md):** the
  `gs://hasu-web-reader-assets` bucket and how it's organized, access, downloading and uploading,
  the `hasu-asset-signer` Cloud Run service, and how the app loads `/assets/` URLs. Keep it
  current: when you add or reorganize bucket folders, change the signer's config or IAM, or change
  the upload scripts or `src/remoteAssets.ts`, update the doc in the same change.
