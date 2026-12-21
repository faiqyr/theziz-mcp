# theziz-mcp

Public release distribution repo for **Theziz Office Components** — the signed,
versioned catalog that Theziz Desktop uses to detect and install component
updates (`office.word`, `office.excel`, `office.powerpoint`, ...).

## Repository layout

```
theziz-mcp/
├── packages/                  # Component sources — one folder per component
│   ├── word/                  #   office.word  (component.json, src/, dist/)
│   ├── excel/                 #   office.excel
│   └── powerpoint/            #   office.powerpoint
├── shared/
│   ├── schemas/               #   component.json + manifest.json validators
│   └── types/                 #   shared TypeScript contract types
├── scripts/                   #   build / package / manifest / sign pipeline
├── tests/                     #   node --test unit tests
├── dist/                      #   build output (gitignored): components/*.zip,
│                              #   manifest.json, manifest.sig
├── .keys/                     #   office-update-private.pem (gitignored — NEVER commit)
├── office-update-public.pem   #   Ed25519 public key embedded in theziz-desktop
└── .github/workflows/test.yml #   CI: npm ci && npm test && npm run build
```

### Why components live under `packages/`

This repo is a **monorepo distribution channel**, not an application. Each
office component is an independent release artifact with its own
`component.json`, semver, and changelog, but they share one build pipeline,
signing key, and release manifest. Keeping them under `packages/<name>/`
lets `scripts/build-components.mjs`, `package-components.mjs`, and
`generate-manifest.mjs` discover and iterate over every component uniformly
(`packages/*` npm workspaces) without flattening unrelated components into
the repo root.

## Component manifest (`component.json`)

Each `packages/<name>/component.json` describes one shippable component:

```json
{
  "id": "office.word",
  "name": "TheZiz Word",
  "version": "1.2.1",
  "apiVersion": 1,
  "platform": "win32",
  "architecture": "x64",
  "entry": "index.cjs",
  "expectedTools": ["create_docx", "read_docx", "edit_docx_sections", "export_formatted_thesis", "word_com_status"],
  "tools": [{ "type": "function", "function": { "name": "...", "description": "...", "parameters": {} } }],
  "changelog": ["..."]
}
```

`entry` must be a flat file name inside the ZIP (no path separators).
Optional fields, all copied verbatim into the component's release-manifest
entry so the updater can health-check without downloading the ZIP:

- `expectedTools` — array of tool-name strings the component must implement.
- `tools` — OpenAI-style `{type:"function",function:{name,description,parameters}}`
  definitions the host can advertise directly.
- `changelog` — release notes bullets for this component version.

## Release pipeline

```powershell
npm ci
npm run release   # build + package + manifest + sign
```

Individual steps:

| Command           | What it does                                                        |
| ----------------- | ------------------------------------------------------------------- |
| `npm run build`   | esbuild-bundles `packages/*/src/index.ts` -> `packages/*/dist/index.cjs` |
| `npm run package` | Writes `dist/components/<id>-<version>-<platform>-<arch>.zip` (component.json + index.cjs + LICENSES/) |
| `npm run manifest`| Writes `dist/manifest.json` with real SHA-256/size and immutable tagged `assetUrl`s |
| `npm run sign`    | Signs the exact raw bytes of `dist/manifest.json` -> `dist/manifest.sig` (raw Ed25519, 64 bytes) |

`generate-manifest.mjs` options:

- `--tag=<git-tag>` — GitHub release tag used in `assetUrl`s (default: `catalog-YYYYMMDD`, or `CATALOG_TAG` env)
- `--catalog-version=<v>` — user-facing catalog version (default: the tag, or `CATALOG_VERSION` env)
- `--min-app-version=<v>` — minimum theziz-desktop version (default `1.0.0`, or `MIN_APP_VERSION` env)

Components whose ZIP is byte-identical to the previous `dist/manifest.json`
keep their previous `assetUrl`, so old release assets are never invalidated.
Delete `dist/manifest.json` before a fresh release if no prior manifest was
actually published.

## Cutting a release (e.g. `v1.0.1`)

1. Bump the component version in `packages/<name>/component.json` (and its
   `package.json`) and update its `changelog`.
2. Commit and push so CI is green.
3. Generate artifacts locally:

   ```powershell
   npm ci
   Remove-Item dist\manifest.json -ErrorAction SilentlyContinue   # fresh catalog
   npm run build
   npm run package
   npm run manifest -- --tag=v1.0.1 --catalog-version=1.0.1 --min-app-version=1.0.0
   npm run sign
   ```

4. Create the GitHub release **`v1.0.1`** (Latest, not Draft/Pre-release) and
   upload **all** files from `dist/components/` plus `dist/manifest.json` and
   `dist/manifest.sig`. The `assetUrl`s in the manifest are immutable and must
   match the release tag exactly.

## Signing keys

- `office-update-public.pem` — committed; embed this in `theziz-desktop`.
- `.keys/office-update-private.pem` — **gitignored, never commit.** Used by
  `npm run sign`. If missing, STOP and confirm before rotating keys — the
  public key must stay in sync with the desktop app.

Verify a signature (Node):

```js
crypto.verify(null, manifestRawBytes, publicKeyPem, sigBuffer)
```
