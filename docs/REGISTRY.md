# Theziz Extension Registry

`theziz-mcp` is the **Git single source of truth** for the Theziz extension
catalog (plugins, connectors, skills). **There is no Supabase (or any other)
database in this architecture** — GitHub is the only source of truth and
GitHub Releases the only binary distribution channel:

```
this repo (registry/**, skills/**, packages/**)
   │  push to default branch
   ▼
startup-theziz  (formerly referenced as "theziz-startup")
   │  reads raw files / GitHub API, caches + ETag revalidation,
   │  serves the public registry API to theziz-desktop
   ▼
theziz-desktop  (consumes https://theziz.my.id — never talks to GitHub directly)
```

Naming note: older docs/comments may say `theziz-startup`; the current
service is **`startup-theziz`** — same component, renamed.

```
registry/extensions/<id>.json   per-extension catalog manifest (metadata SoT)
registry/categories.json        category slug -> {name, kind, sortOrder}
registry/index.json             GENERATED public catalog (committed)
skills/<slug>/SKILL.md          skill packages (frontmatter = manifest)
packages/<pkg>/component.json   OTA component manifests (version/tools/changelog)
dist/manifest.json + .sig       SIGNED release catalog (binary integrity SoT)
```

## Sources of truth — no duplication

| Data | Source of truth |
|---|---|
| Catalog metadata (name, desc, icon, category, status, policy, auth, capabilities) | `registry/extensions/<id>.json` |
| Skill content + frontmatter | `skills/<slug>/SKILL.md` |
| OTA component version/tools/changelog | `packages/<pkg>/component.json` |
| Binary integrity (sha256, size, assetUrl) | signed `dist/manifest.json` release asset — **never** duplicated into `registry/` |
| Non-OTA binaries (`package` block) | `registry/extensions/<id>.json` → `package{url,sha256,sizeBytes,format}` |

`registry/index.json` is **generated** by `npm run registry:index` and must
be committed. CI fails if it is stale (`npm run validate:registry`).

### 1:1 parity rule

The registry mirrors **only real implementations** — no seed placeholders:

- Every `packages/<pkg>/component.json` MUST have a matching
  `registry/extensions/<id>.json` (`componentId`-bound). `npm run
  sync:registry` creates missing stubs and regenerates the index — adding
  N packages then syncing grows the catalog automatically.
- `skills/<slug>/SKILL.md` packages are auto-included; no manifest needed.
- Sync NEVER overwrites existing manifests (Admin edits +
  `metadataLocked: true` preserved) and never resurrects `deletedAt`
  entries.
- `npm run validate:registry` (= `audit:registry`) fails on: missing
  package→manifest registration, orphan `componentId`s, published official
  plugins with no `packages/` backing (unless `extensionType:
  "remote-mcp"` or a `package` block), index↔manifest mismatches, secret
  patterns, and insecure `http://` URLs.

## Public catalog

`registry/index.json` contains ONLY `status: "published"` items, shaped
exactly like the consumer `RegistryCatalogItem` contract
(`kind`, `id`, `slug`, `name`, `description`, `iconUrl`, `category`,
`trustTier`, `author`, `sourceType`, `sourceRepo`, `latestVersion`,
`releaseDate`, `distributionPolicy`, `distributionMode`, `extensionType`,
`componentId`, `commandSlug`) plus optional marketplace/bundle fields
(`tagline`, `longDescription`, `categories`, `links`, `security`,
`compatibility`, `connection`, `auth`, …) when the manifest declares them.

Fetch without credentials:

```
https://raw.githubusercontent.com/faiqyr/theziz-mcp/<default-branch>/registry/index.json
```

Raw URLs support ETag revalidation. `startup-theziz` caches this file (and
the per-extension manifests) behind its public API — it is a **cache/ETag
layer, not a database of record**; GitHub remains authoritative and a sync
is always a re-read of this repo. `theziz-desktop` keeps consuming
`https://theziz.my.id` — it never talks to GitHub directly.

## Extension manifest (`registry/extensions/<id>.json`)

Required: `id`, `kind` (`plugin`|`skill`), `slug`, `name`, `status`.

- `status`: `draft` | `published` | `unpublished` | `archived`.
  Only `published` enters `index.json`. `archived`/`unpublished` are
  excluded entirely (consumers must not offer them for new installs).
- `distributionPolicy`: `available` | `required` | `hidden`.
- `extensionType` (required when `kind=plugin`): `connector` | `builtin` | `plugin`.
- `componentId`: binds to `packages/*/component.json` id (e.g. `office.word`).
  Version/changelog then come from that file — do NOT repeat them.
- `version`: explicit semver, required for published metadata-only entries
  (connectors, reserved entries) that have no `componentId`.
- `auth.method`: `oauth2|api-key|bearer|bot-token|local|connection-string|
  self-hosted|user-supplied|builtin|none` — public contract only; user
  credentials are NEVER stored here.
- `configSchema`: JSON-Schema for user-supplied config field NAMES/types.
- `package`: optional non-OTA binary `{url,sha256,sizeBytes,format,
  fileName?,signature?,signingKeyId?}`. **Forbidden** on `componentId`-bound
  OTA entries — their integrity lives in the signed release manifest.
- `permissions`, `capabilities`, `dependencies`, `tags`, `homepageUrl`,
  `publishedAt`, `updatedAt` — all optional, informational.

### `distributionMode` (optional, additive)

Explicit distribution channel for the entry. When omitted the generator
derives it deterministically (`deriveDistributionMode` in
`scripts/registry-core.mjs`) and emits the result into `index.json`:

| Manifest shape | Derived `distributionMode` |
|---|---|
| `kind: "skill"` (with or without extension manifest) | `skill-package` |
| `componentId` bound to `packages/*/component.json` | `ota-component` |
| `extensionType: "builtin"` or `sourceType: "builtin"` | `builtin` |
| `extensionType: "remote-mcp"` or `connection.mode: "remote-mcp"` | `remote-mcp` |
| `package{...}` block present | `github-package` |
| anything else | field omitted — set it explicitly |

An explicit `distributionMode` always wins over derivation. The five modes:
`builtin` (ships inside the app), `ota-component` (signed ZIP via GitHub
Release + `manifest.json`), `github-package` (standalone tarball/zip on a
GitHub Release, `package{}` block), `remote-mcp` (hosted MCP endpoint,
`connection{}`), `skill-package` (`skills/<slug>/SKILL.md`).

### Connector metadata (`connection`, `auth`)

```json
"connection": { "mode": "remote-mcp", "transport": "streamable-http",
                "endpoint": "https://mcp.example.com/rpc", "interactive": true },
"auth": { "method": "oauth", "scopes": ["read"], "docsUrl": "https://…" }
```

- `connection.mode`: `remote-mcp` | `local-mcp` | `api`.
- `endpoint` must be a valid `https://` URL for `remote-mcp`/`api`
  (required there). `http://` and localhost/private IPs are rejected unless
  `connection.dev: true` is set explicitly for development.
- `auth.method`: `oauth2|oauth|api-key|bearer|bot-token|local|
  connection-string|self-hosted|user-supplied|provider-defined|builtin|none`.
  `auth.scopes` lists required OAuth-style scopes. **Never** store tokens or
  user credentials — public contract only.

### Plugin bundles (Claude-style)

A `kind: "plugin"` manifest may bundle several deliverables:

- `hasConnector: true` + `connection{}` — ships an MCP/connector.
- `hasSkills: true` + `skillPaths: ["skills/<slug>", …]` — bundles existing
  `skills/` packages. Every path must match `skills/<slug>[/sub/path]`,
  exist in the repo, and be traversal-free (`..`, absolute paths rejected).
- `components: ["<registry-id>", …]` — references other catalog entries
  bundled under this plugin (must resolve, no self-reference).

### Marketplace metadata (all optional)

`tagline`, `longDescription`, `notice`, `categories` (multi-tag slugs —
each must exist in `categories.json`), `workflowTags`, `tryPrompts`,
`showcase: [{caption, imageUrl}]` (https only), `relatedIds` (must resolve
to real registry ids, no self-reference), `featuredRank`,
`links: {website, docs, support, privacyPolicy}` (http/https only —
`javascript:`/`data:` rejected), `security: {egressDomains, scanStatus}`,
`compatibility: {minDesktopVersion, platforms, arch, apiVersion}`,
`license`, `listedAt`. All are passed through verbatim into
`registry/index.json` items when present.

Validate locally: `npm run validate:registry` (also runs in CI via
`.github/workflows/validate-registry.yml` on any registry-touching change).

## Publishing workflows

### Plugin/connector (metadata)

1. Admin backend (startup-theziz) creates/updates
   `registry/extensions/<id>.json` via the GitHub Contents API
   (write token stays server-side only).
2. `status: "published"` + `distributionPolicy` decide catalog visibility.
3. `npm run registry:index` regenerates `index.json` (or let CI validate
   and commit the regenerated file).

### OTA component (office.*)

Unchanged existing flow: bump `packages/<pkg>/component.json` +
`package.json` version → tag `vX.Y.Z` → `release.yml` builds, signs
(manifest.json + manifest.sig), uploads ZIPs + tgz + manifest to the
GitHub Release. Registry metadata for the component lives in
`registry/extensions/<same-id>.json` with `componentId` set.

### Skill

Add `skills/<slug>/SKILL.md` (frontmatter: name, description, version,
category, commandSlug; optional iconUrl/author). It is auto-included in
`index.json` and synced by startup's GitHub Sync — no extension manifest
required unless you need status/policy overrides.

### Non-OTA package

Set `package{url,sha256,sizeBytes,format}` on the extension manifest.
URL must be an immutable `github.com/<owner>/<repo>/releases/download/<tag>/<asset>`
link; sha256 is 64 lowercase hex. Publish the GitHub Release asset FIRST,
then flip `status` to `published` — never publish a manifest pointing at
an asset that does not exist yet.

## Signing & integrity

- OTA: Ed25519 signature over raw `manifest.json` bytes → `manifest.sig`
  (64 bytes), verified against `office-update-public.pem`.
- Per-ZIP: SHA-256 + exact size inside the signed manifest.
- Non-OTA `package` blocks carry their own sha256 (+ optional signature /
  signingKeyId for future per-package signing).
- Private key: `OFFICE_UPDATE_PRIVATE_KEY` GitHub secret or
  `.keys/office-update-private.pem` (gitignored). Never commit it.

## Admin integration contract (startup-theziz)

- **Read**: GitHub Contents / Git Trees API on `registry/extensions/`,
  `registry/categories.json`, `registry/index.json`, `skills/`,
  `packages/*/component.json`; Releases API for `manifest.json`/`.sig`
  and assets. All reads already allowlisted in `githubSync.ts`.
- **Write** (backend only, `GITHUB_TOKEN` server-side): Contents API
  PUT/DELETE on `registry/extensions/<id>.json` for create/update/
  unpublish/archive; commits trigger `validate-registry.yml`.
- **No Supabase**: `startup-theziz` is a cache/ETag layer over this repo —
  there is no `plugins` table to sync into. Catalog state is derived from
  the committed manifests on every sync; `status`/`distributionPolicy`
  filtering happens at serve time.
- Map `status` → served status: `published`→`published`,
  `unpublished`→`unpublished`, `archived`→`archived`, `draft`→`draft`.
- `distributionPolicy` maps 1:1. `hidden` items stay in the served catalog
  payload but are filtered from the public listing.
- Serve `distributionMode` verbatim from `index.json` (already resolved
  by the generator — do not re-derive).

## Desktop integration contract (theziz-desktop)

No changes required — desktop consumes `https://theziz.my.id` registry
API. The index guarantees:

- Renames/metadata changes propagate on next sync (admin edits manifest →
  sync → API).
- `unpublished`/`archived`/`hidden` items disappear from the public
  catalog; already-installed items may show a Delisted badge.
- New `skills/` packages and `registry/extensions/` entries appear without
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
