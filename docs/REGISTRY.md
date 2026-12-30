# Theziz Extension Registry

`theziz-mcp` is the **Git single source of truth** for the Theziz extension
catalog (plugins, connectors, skills). **There is no Supabase (or any other)
database in this architecture** â€” GitHub is the only source of truth and
GitHub Releases the only binary distribution channel:

```
this repo (registry/**, skills/**, internal_plugins/**)
   â”‚  push to default branch
   â–¼
startup-theziz  (formerly referenced as "theziz-startup")
   â”‚  reads raw files / GitHub API, caches + ETag revalidation,
   â”‚  serves the public registry API to theziz-desktop
   â–¼
theziz-desktop  (consumes https://theziz.my.id â€” never talks to GitHub directly)
```

Naming note: older docs/comments may say `theziz-startup`; the current
service is **`startup-theziz`** â€” same component, renamed.

```
<plugin>/.theziz-plugin/plugin.json <id>.json   per-extension catalog manifest (metadata SoT)
.theziz-plugin/marketplace.json categories        category slug -> {name, kind, sortOrder}
dist/catalog/marketplace.json             GENERATED public catalog (committed)
<plugin>/skills/<slug>/SKILL.md          skill packages (frontmatter = manifest)
internal_plugins/<pkg>/component.json   OTA component manifests (version/tools/changelog)
dist/manifest.json + .sig       SIGNED release catalog (binary integrity SoT)
```

## Sources of truth â€” no duplication

| Data | Source of truth |
|---|---|
| Catalog metadata (name, desc, icon, category, status, policy, auth, capabilities) | `<plugin>/.theziz-plugin/plugin.json <id>.json` |
| Skill content + frontmatter | `<plugin>/skills/<slug>/SKILL.md` |
| OTA component version/tools/changelog | `internal_plugins/<pkg>/component.json` |
| Binary integrity (sha256, size, assetUrl) | signed `dist/manifest.json` release asset â€” **never** duplicated into `registry/` |
| Non-OTA binaries (`package` block) | `<plugin>/.theziz-plugin/plugin.json <id>.json` â†’ `package{url,sha256,sizeBytes,format}` |

`dist/catalog/marketplace.json` is **generated** by `npm run registry:index` and must
be committed. CI fails if it is stale (`npm run validate:registry`).

### 1:1 parity rule

The registry mirrors **only real implementations** â€” no seed placeholders:

- Every `internal_plugins/<pkg>/component.json` MUST have a matching
  `<plugin>/.theziz-plugin/plugin.json <id>.json` (`componentId`-bound). `npm run
  sync:registry` creates missing stubs and regenerates the index â€” adding
  N packages then syncing grows the catalog automatically.
- `<plugin>/skills/<slug>/SKILL.md` packages are auto-included; no manifest needed.
- Sync NEVER overwrites existing manifests (Admin edits +
  `metadataLocked: true` preserved) and never resurrects `deletedAt`
  entries.
- `npm run validate:registry` (= `audit:registry`) fails on: missing
  packageâ†’manifest registration, orphan `componentId`s, published official
  plugins with no `internal_plugins/` backing (unless `extensionType:
  "remote-mcp"` or a `package` block), indexâ†”manifest mismatches, secret
  patterns, and insecure `http://` URLs.

## Public catalog

`dist/catalog/marketplace.json` contains ONLY `status: "published"` items, shaped
exactly like the consumer `RegistryCatalogItem` contract
(`kind`, `id`, `slug`, `name`, `description`, `iconUrl`, `category`,
`trustTier`, `author`, `sourceType`, `sourceRepo`, `latestVersion`,
`releaseDate`, `distributionPolicy`, `distributionMode`, `extensionType`,
`componentId`, `commandSlug`) plus computed ecosystem fields
(`ownership`, `installPolicy`, `lifecycleStatus`, `effectivePermissions`,
normalized `dependencies`) and optional marketplace/bundle fields
(`tagline`, `longDescription`, `categories`, `links`, `security`,
`compatibility`, `connection`, `auth`, â€¦) when the manifest declares them.

Fetch without credentials:

```
https://raw.githubusercontent.com/faiqyr/theziz-mcp/<default-branch>/dist/catalog/marketplace.json
```

Raw URLs support ETag revalidation. `startup-theziz` caches this file (and
the per-extension manifests) behind its public API â€” it is a **cache/ETag
layer, not a database of record**; GitHub remains authoritative and a sync
is always a re-read of this repo. `theziz-desktop` keeps consuming
`https://theziz.my.id` â€” it never talks to GitHub directly.

## Extension manifest (`<plugin>/.theziz-plugin/plugin.json <id>.json`)

Required: `id`, `kind` (`plugin`|`skill`), `slug`, `name`, `status`.

- `status`: `draft` | `published` | `unpublished` | `archived`.
  Only `published` enters `index.json`. `archived`/`unpublished` are
  excluded entirely (consumers must not offer them for new installs).
- `lifecycleStatus` (per-version, additive): `draft` | `submitted` |
  `in_review` | `approved` | `published` | `suspended` | `revoked` |
  `deprecated`. It maps onto legacy `status` via
  `lifecycleToLegacyStatus()` â€” `published`/`deprecated`â†’`published`;
  `draft`/`submitted`/`in_review`/`approved`â†’`draft`;
  `suspended`/`revoked`â†’`unpublished`. When both fields are present they
  MUST agree or validation fails.
- `ownership`: `internal` | `external` (fallback: `sourceType`
  `official`/`builtin`â†’`internal`, else `external`).
- `installPolicy`: `bundled` | `optional` (default `optional`; `revoked`
  always wins over `bundled`).
- `supersededBy`: required when `lifecycleStatus: "deprecated"`.
- `license`: SPDX id; **required and must permit redistribution** when
  `ownership: "external"` â€” proprietary / all-rights-reserved /
  non-commercial / `LicenseRef-*` licenses are rejected.
- `externalRuntimeType`: `skill` | `remote-mcp-https` | `local-component`.
  For `ownership: "external"` only `skill` and `remote-mcp-https` (public
  HTTPS endpoint) are allowed â€” local executables and stdio MCP are
  rejected.
- `revocation`: `{reason, severity: critical|security|policy, revokedAt}`
  â€” required when `lifecycleStatus: "revoked"`.
- `statusHistory`: audit log `[{status, actor, at, reason}]`; consecutive
  transitions must satisfy the state machine and the last entry must
  match `lifecycleStatus`.
- `toolHints`: MCP tool metadata `[{name (<=64 chars), title, 
  readOnlyHint|destructiveHint}]`.
- `distributionPolicy`: `available` | `required` | `hidden`.
- `extensionType` (required when `kind=plugin`): `connector` | `builtin` | `plugin`.
- `componentId`: binds to `internal_plugins/*/component.json` id (e.g. `office.word`).
  Version/changelog then come from that file â€” do NOT repeat them.
- `version`: explicit semver, required for published metadata-only entries
  (connectors, reserved entries) that have no `componentId`.
- `auth.method`: `oauth2|api-key|bearer|bot-token|local|connection-string|
  self-hosted|user-supplied|builtin|none` â€” public contract only; user
  credentials are NEVER stored here.
- `configSchema`: JSON-Schema for user-supplied config field NAMES/types.
- `package`: optional non-OTA binary `{url,sha256,sizeBytes,format,
  fileName?,signature?,signingKeyId?}`. **Forbidden** on `componentId`-bound
  OTA entries â€” their integrity lives in the signed release manifest.
- `permissions`, `capabilities`, `dependencies`, `tags`, `homepageUrl`,
  `publishedAt`, `updatedAt` â€” all optional, informational.

### `distributionMode` (optional, additive)

Explicit distribution channel for the entry. When omitted the generator
derives it deterministically (`deriveDistributionMode` in
`scripts/registry-core.mjs`) and emits the result into `index.json`:

| Manifest shape | Derived `distributionMode` |
|---|---|
| `kind: "skill"` (with or without extension manifest) | `skill-package` |
| `componentId` bound to `internal_plugins/*/component.json` | `ota-component` |
| `extensionType: "builtin"` or `sourceType: "builtin"` | `builtin` |
| `extensionType: "remote-mcp"` or `connection.mode: "remote-mcp"` | `remote-mcp` |
| `package{...}` block present | `github-package` |
| anything else | field omitted â€” set it explicitly |

An explicit `distributionMode` always wins over derivation. The five modes:
`builtin` (ships inside the app), `ota-component` (signed ZIP via GitHub
Release + `manifest.json`), `github-package` (standalone tarball/zip on a
GitHub Release, `package{}` block), `remote-mcp` (hosted MCP endpoint,
`connection{}`), `skill-package` (`<plugin>/skills/<slug>/SKILL.md`).

### Connector metadata (`connection`, `auth`)

```json
"connection": { "mode": "remote-mcp", "transport": "streamable-http",
                "endpoint": "https://mcp.example.com/rpc", "interactive": true },
"auth": { "method": "oauth", "scopes": ["read"], "docsUrl": "https://â€¦" }
```

- `connection.mode`: `remote-mcp` | `local-mcp` | `api`.
- `endpoint` must be a valid `https://` URL for `remote-mcp`/`api`
  (required there). `http://` and localhost/private IPs are rejected unless
  `connection.dev: true` is set explicitly for development.
- `auth.method`: `oauth2|oauth|api-key|bearer|bot-token|local|
  connection-string|self-hosted|user-supplied|provider-defined|builtin|none`.
  `auth.scopes` lists required OAuth-style scopes. **Never** store tokens or
  user credentials â€” public contract only.

### Plugin bundles (Claude-style)

A `kind: "plugin"` manifest may bundle several deliverables:

- `hasConnector: true` + `connection{}` â€” ships an MCP/connector.
- `hasSkills: true` + `skillPaths: ["<plugin>/skills/<slug>", â€¦]` â€” bundles existing
  plugin skills/ packages. Every path must match `<plugin>/skills/<slug>[/sub/path]`,
  exist in the repo, and be traversal-free (`..`, absolute paths rejected).
- `components: ["<registry-id>", â€¦]` â€” references other catalog entries
  bundled under this plugin (must resolve, no self-reference).

### Marketplace metadata (all optional)

`tagline`, `longDescription`, `notice`, `categories` (multi-tag slugs â€”
each must exist in `categories.json`), `workflowTags`, `tryPrompts`,
`showcase: [{caption, imageUrl}]` (https only), `relatedIds` (must resolve
to real registry ids, no self-reference), `featuredRank`,
`links: {website, docs, support, privacyPolicy}` (http/https only â€”
`javascript:`/`data:` rejected), `security: {egressDomains, scanStatus}`,
`compatibility: {minDesktopVersion, platforms, arch, apiVersion}`,
`license`, `listedAt`. All are passed through verbatim into
`dist/catalog/marketplace.json` items when present.

Validate locally: `npm run validate:registry` (also runs in CI via
`.github/workflows/validate-registry.yml` on any registry-touching change).

### Lifecycle state machine (per version)

Implemented in `shared/schemas/validate.mjs`
(`canTransitionLifecycle`, `lifecycleToLegacyStatus`) and enforced on
`statusHistory` transitions:

```
draft -> submitted -> in_review -> approved -> published
in_review -> draft            (revision before release, same semver ok)
published -> suspended | revoked | deprecated
suspended -> in_review | revoked   (resume REQUIRES re-review; any byte
                                    change after suspension needs a NEW
                                    semver â€” published versions are immutable)
revoked   -> (terminal, no outgoing transitions)
deprecated -> revoked        (late-found vulnerability)
```

`published -> revoked` is the fast path for malware/data-theft and is
always allowed. A `revoked` entry never appears in `items[]`; it is
reported in the top-level `revoked[]` array of `index.json` so clients
can hard-block it.

### Dependency graph

`dependencies` accepts `"id"`, `"id@^1.0.0"`, or `{id, range?, optional?}`
(normalized by `normalizeDependency`/`normalizeDependencies`). The audit
(`npm run validate:registry`) fails on:

- dependency ids not present in the catalog (extensions or plugin skills/),
- circular dependencies (A â†’ B â†’ A), reported as an explicit cycle path.

`effectivePermissions` is computed automatically at index build time as
the sorted unique union of `permissions` across the item and all
transitive dependencies â€” never edit it by hand.

## Catalog-level release fields (`index.json`)

| Field | Meaning |
|---|---|
| `sequence` | Monotonic integer â‰¥ 1. Bumps **only** when catalog content changes (fingerprint of items/categories/revoked/expiresAt/keyId). Never decreases; deterministic across repeated `sync:registry` runs. |
| `expiresAt` | Optional ISO-8601 catalog expiry, set at release time via `--expires-at` / `EXPIRES_AT`. Omit for a non-expiring catalog. |
| `keyId` | Optional id of the active Ed25519/catalog signing key (`--key-id` / `REGISTRY_KEY_ID`, e.g. `"primary"`). Public identifier only â€” private keys never live in this repo. |
| `revoked` | Deterministic array sorted by `id` then `version` of `{id, version, reason, severity, revokedAt}` for every `lifecycleStatus: "revoked"` entry. |

### Anti-404 release ordering (OTA + catalog)

When shipping a component release, the order is mandatory:

1. Build deterministic ZIPs (`npm run build && npm run package`).
2. Compute SHA-256 + sign `manifest.json` (Ed25519 â†’ `manifest.sig`).
3. Upload ZIPs + `manifest.json` + `manifest.sig` to the GitHub Release.
4. Verify `HEAD`/`GET` on every `assetUrl` returns HTTP 200.
5. **Only then** regenerate `dist/catalog/marketplace.json` â€” `sequence` bumps and
   `expiresAt` is refreshed for the new catalog release.

Desktop clients must use the **direct release download URLs**
(`releases/download/<tag>/<asset>`) â€” never `api.github.com` polling.

`expiresAt` must be refreshed on a schedule (e.g. each catalog release or
quarterly) so catalogs never silently expire; Desktop should implement a
grace mode (treat recently-expired catalogs as valid for N days and warn)
fallback when `expiresAt` lapses.

## Publishing workflows

### Plugin/connector (metadata)

1. Admin backend (startup-theziz) creates/updates
   `<plugin>/.theziz-plugin/plugin.json <id>.json` via the GitHub Contents API
   (write token stays server-side only).
2. `status: "published"` + `distributionPolicy` decide catalog visibility.
3. `npm run registry:index` regenerates `index.json` (or let CI validate
   and commit the regenerated file).

### OTA component (office.*)

Unchanged existing flow: bump `internal_plugins/<pkg>/component.json` +
`package.json` version â†’ tag `vX.Y.Z` â†’ `release.yml` builds, signs
(manifest.json + manifest.sig), uploads ZIPs + tgz + manifest to the
GitHub Release. Registry metadata for the component lives in
`<plugin>/.theziz-plugin/plugin.json <same-id>.json` with `componentId` set.

### Skill

Add `<plugin>/skills/<slug>/SKILL.md` (frontmatter: name, description, version,
category, commandSlug; optional iconUrl/author). It is auto-included in
`index.json` and synced by startup's GitHub Sync â€” no extension manifest
required unless you need status/policy overrides.

### Non-OTA package

Set `package{url,sha256,sizeBytes,format}` on the extension manifest.
URL must be an immutable `github.com/<owner>/<repo>/releases/download/<tag>/<asset>`
link; sha256 is 64 lowercase hex. Publish the GitHub Release asset FIRST,
then flip `status` to `published` â€” never publish a manifest pointing at
an asset that does not exist yet.

## Signing & integrity

- OTA: Ed25519 signature over raw `manifest.json` bytes â†’ `manifest.sig`
  (64 bytes), verified against `office-update-public.pem`.
- Per-ZIP: SHA-256 + exact size inside the signed manifest.
- Non-OTA `package` blocks carry their own sha256 (+ optional signature /
  signingKeyId for future per-package signing).
- Private key: `OFFICE_UPDATE_PRIVATE_KEY` GitHub secret or
  `.keys/office-update-private.pem` (gitignored). Never commit it.

## Admin integration contract (startup-theziz)

- **Read**: GitHub Contents / Git Trees API on `<plugin>/.theziz-plugin/plugin.json `,
  `.theziz-plugin/marketplace.json categories`, `dist/catalog/marketplace.json`, plugin skills/,
  `internal_plugins/*/component.json`; Releases API for `manifest.json`/`.sig`
  and assets. All reads already allowlisted in `githubSync.ts`.
- **Write** (backend only, `GITHUB_TOKEN` server-side): Contents API
  PUT/DELETE on `<plugin>/.theziz-plugin/plugin.json <id>.json` for create/update/
  unpublish/archive; commits trigger `validate-registry.yml`.
- **No Supabase**: `startup-theziz` is a cache/ETag layer over this repo â€”
  there is no `plugins` table to sync into. Catalog state is derived from
  the committed manifests on every sync; `status`/`distributionPolicy`
  filtering happens at serve time.
- Map `status` â†’ served status: `published`â†’`published`,
  `unpublished`â†’`unpublished`, `archived`â†’`archived`, `draft`â†’`draft`.
- `distributionPolicy` maps 1:1. `hidden` items stay in the served catalog
  payload but are filtered from the public listing.
- Serve `distributionMode` verbatim from `index.json` (already resolved
  by the generator â€” do not re-derive).

## Desktop integration contract (theziz-desktop)

No changes required â€” desktop consumes `https://theziz.my.id` registry
API. The index guarantees:

- Renames/metadata changes propagate on next sync (admin edits manifest â†’
  sync â†’ API).
- `unpublished`/`archived`/`hidden` items disappear from the public
  catalog; already-installed items may show a Delisted badge.
- New plugin skills/ packages and `<plugin>/.theziz-plugin/plugin.json ` entries appear without
  a desktop rebuild.
- `componentId`-bound entries keep `Connected`/OAuth/install actions
  wired to the correct local component.

## Validation gates

`npm run validate:registry` checks: JSON syntax, schema, unique ids,
semver, category refs, componentId bindings, package-block rules,
skills audit, and index freshness. CI: `validate-registry.yml` (registry
paths) + `test.yml` (full suite incl. `npm test`).

## Versioning

- Extensions: semver in manifest (`version`) or bound `component.json`.
- Index: `registryVersion` = `registry-YYYY-MM-DD` of generation.
- OTA catalog: `catalogTag`/`catalogVersion` in signed manifest (unchanged).
- Old releases are never deleted; unchanged OTA ZIPs keep immutable
  `assetUrl`s via the cumulative manifest merge.
