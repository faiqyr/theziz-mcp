# Releasing theziz-mcp

OTA ZIPs + npm tarballs + signed `manifest.json`/`manifest.sig` are published
as GitHub Release assets by `.github/workflows/release.yml`. This document is
the operator runbook.

## 1. One-time GitHub Secrets setup

Repo â†’ **Settings â†’ Secrets and variables â†’ Actions â†’ New repository secret**:

| Secret | Content |
|---|---|
| `OFFICE_UPDATE_PRIVATE_KEY` | Contents of `.keys/office-update-private.pem` â€” either the raw PEM text **or** its base64 encoding (`base64 -w0 .keys/office-update-private.pem`). The private key never touches disk in CI; `scripts/sign-manifest.mjs` loads it from the env var in memory only. |
| `OFFICE_UPDATE_PUBLIC_KEY` *(optional)* | Public key PEM/base64. If unset, the committed `office-update-public.pem` is used for re-verification â€” keep them in sync if you ever rotate keys. |

Never commit `.keys/` (gitignored) or paste the private key anywhere else.

## 2. Pre-release checklist

- [ ] Bump `version` in each changed `internal_plugins/<pkg>/package.json` **and**
      `component.json`; update `changelog`, `expectedTools`, `tools`.
- [ ] Spot-check generated DOCX/XLSX/PPTX by opening them in MS
      Word/Excel/PowerPoint on Windows (files under `%TEMP%\theziz-office-check\`
      are handy samples).
- [ ] `npm test` â€” all green.
- [ ] `npm run build && npm run package && npm run pack:mcp && npm run audit:packages` â€” clean.
- [ ] Merge the release branch into `main`.

## 3. Dry-run first (recommended)

GitHub â†’ **Actions â†’ release â†’ Run workflow**:

- `tag`: the intended tag, e.g. `v1.1.0`
- `dry_run`: **true** (default)

The `verify` job runs the full CI gate, builds deterministic artifacts, and
generates the cumulative manifest â€” but publishes nothing. Check the job log
for `[audit] OK` and the resolved tag.

## 4. Publishing a release

**Official path â€” push an umbrella cumulative tag:**

```bash
git checkout main
git tag v1.1.0
git push origin v1.1.0
```

The `verify` job re-runs every gate, refuses to proceed if the release already
exists, downloads the previous release's `manifest.json` so unchanged
components keep their immutable `assetUrl`/`sha256`/`size`, then the `publish`
job signs and uploads.

**Manual path â€” workflow_dispatch:** same as dry-run but `dry_run: false`.

### Expected assets on the release

- `office.word-<ver>-win32-x64.zip`, `office.excel-â€¦zip`, `office.powerpoint-â€¦zip` (OTA)
- `theziz-word-mcp-<ver>.tgz`, `theziz-excel-mcp-<ver>.tgz`, `theziz-powerpoint-mcp-<ver>.tgz` (npm)
- `manifest.json`, `manifest.sig`

Verify: `manifest.sig` must be exactly 64 bytes; the `publish` job already
re-verifies the signature and every ZIP's SHA-256/size before uploading.

## 5. Downstream integration

- **theziz-startup**: Admin â†’ GitHub â†’ **Sync now** â†’ review staged entries â†’
  **Publish**. Unchanged components keep their previous `assetUrl`.
- **theziz-desktop**: on update check it downloads the manifest, verifies
  `manifest.sig` (Ed25519) against the shipped public key, then each ZIP's
  SHA-256/size, health-checks `expectedTools` over MCP stdio, and falls back
  (rollback) to the previous version on any failure.

## 6. Rollback

Releases are immutable â€” **never delete or overwrite an old release**.

- Bad catalog: publish a new patch tag (`v1.1.1`) with corrected versions, or
  change the active version in the Admin Dashboard (theziz-startup) so clients
  stop selecting the bad entry.
- Bad signature/key: rotate the Ed25519 pair, update both GitHub secrets and
  `office-update-public.pem`, then re-release. Old manifests signed with the
  previous key must be superseded by a newly signed manifest.
