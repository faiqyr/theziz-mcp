# theziz-mcp

Public release distribution repo for **Theziz Office Components** — a
dual-mode monorepo where every package under `packages/` ships BOTH:

1. a **built-in OTA component** for Theziz Desktop (signed `manifest.json` +
   `manifest.sig` + `dist/components/*.zip`), and
2. a **standalone MCP server over stdio** installable per-package from the
   terminal (`dist/npm/*.tgz`, ready for `npm publish` / `npx`).

Components: `office.word`, `office.excel`, `office.powerpoint`.

## Repository layout

```
theziz-mcp/
├── packages/                  # Component sources — one folder per component
│   ├── word/                  #   office.word
│   │   ├── component.json     #     OTA manifest (id/version/expectedTools/tools)
│   │   ├── package.json       #     theziz-word-mcp (bin -> dist/mcp.cjs)
│   │   └── src/
│   │       ├── tools.ts       #       single source: tool defs + handlers
│   │       ├── index.ts       #       -> dist/index.cjs (Desktop component)
│   │       ├── mcp.ts         #       -> dist/mcp.cjs   (MCP stdio server)
│   │       ├── docx.ts        #       real OOXML implementation
│   │       └── com.ts         #       COM adapter stub (unimplemented)
│   ├── excel/                 #   office.excel (real XLSX via JSZip)
│   │   └── src/xlsx.ts        #     workbook/worksheet/styles/sharedStrings OOXML
│   └── powerpoint/            #   office.powerpoint (real PPTX via JSZip)
│       └── src/pptx.ts        #     full part set: masters, layouts, notes, media
├── registry/                  #   Extension catalog (public metadata)
│   ├── index.json             #     GENERATED public catalog — published items only
│   ├── categories.json        #     category slugs for the catalog
│   └── extensions/<id>.json   #     per-extension manifest (metadata source of truth)
├── skills/                    #   Official agent skills (SKILL.md packages, auto-synced)
├── docs/REGISTRY.md           #   Registry architecture, schema, admin/desktop contracts
├── shared/
│   ├── schemas/               #   component.json + manifest.json + registry validators
│   └── types/                 #   shared TypeScript contract types
├── scripts/                   #   build / package / pack / manifest / sign / registry
├── tests/                     #   node --test unit + live MCP stdio tests
├── dist/                      #   build output (gitignored)
│   ├── components/*.zip       #     OTA component ZIPs for Theziz Desktop
│   ├── npm/*.tgz              #     standalone per-package MCP tarballs
│   ├── manifest.json          #     signed release catalog
│   └── manifest.sig           #     raw Ed25519 signature (64 bytes)
├── .keys/                     #   office-update-private.pem (gitignored — NEVER commit)
├── office-update-public.pem   #   Ed25519 public key embedded in theziz-desktop
├── .github/workflows/test.yml #   CI: test + build + package + audit (no secrets)
└── .github/workflows/release.yml # Release: verify job + signed publish job
```

### Why components live under `packages/`

This repo is a **monorepo distribution channel**, not an application. Each
office component is an independent release artifact with its own
`component.json`, semver, and changelog, but they share one build pipeline,
signing key, release manifest, AND the same tool implementations power both
distribution modes. Keeping them under `packages/<name>/` lets
`scripts/build-components.mjs`, `package-components.mjs`,
`pack-mcp.mjs`, and `generate-manifest.mjs` discover and iterate over every
component uniformly (`packages/*` npm workspaces) without flattening
unrelated components into the repo root.

### Implementation status (honest)

| Package | Real working tools | Stubs |
| ------- | ------------------ | ----- |
| `office.word` | `create_docx` (typed blocks: headings, lists, tables, page breaks, page setup), `read_docx` (paragraph/table-aware), `edit_docx_sections` (cross-run replace, safe append before any `sectPr`), `export_formatted_thesis` (academic defaults: TNR 12pt, 1.5 spacing, A4, configurable margins) — pure OOXML via bundled JSZip, **no Microsoft Word needed** | `word_com_status` only *reports* COM availability (always `false`); the COM/live-Word adapter in `src/com.ts` is **not implemented** |
| `office.excel` | `create_xlsx` (multi-sheet, header styling, cell formats, number formats, freeze panes, formulas with JS-computed cached values), `read_xlsx` (sharedStrings/inlineStr/numeric/bool/formula cells, sheet select, row/col limits), `update_formulas` (surgical cell upsert, fullCalcOnLoad), `build_summary_sheet` (COUNT/COUNTA/SUM/AVERAGE/MIN/MAX formulas + cached values) — pure OOXML, **no Excel needed** | chart authoring not implemented; formula cached values cover the safe subset only (Excel recalculates the rest via `fullCalcOnLoad`) |
| `office.powerpoint` | `create_pptx` (title/section/bullets/two_column/table/blank layouts, shapes, palette, speaker notes, PNG/JPEG images), `read_pptx` (sldIdLst order, texts, notes), `update_slide_content` (cross-run replace, title/bullets/notes, add/remove slides), `export_defense_deck` (8-slide academic defense template) — pure OOXML, **no PowerPoint needed** | chart parts not implemented |

## Component manifest (`component.json`)

Each `packages/<name>/component.json` describes one shippable component:

```json
{
  "id": "office.word",
  "name": "TheZiz Word",
  "version": "1.3.0",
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

## Two ways to install

### 1. Built-in in Theziz Desktop (no terminal / no Node required)

The desktop updater reads the signed `manifest.json` + `manifest.sig` from
the latest GitHub Release and downloads the matching `dist/components/*.zip`.

```
Plugins -> <Word / Excel / PowerPoint> -> Check for updates -> Update
```

Requires Theziz Desktop `>= minAppVersion` (`1.0.0`). The updater verifies
the Ed25519 signature against the embedded `office-update-public.pem`,
checks SHA-256 + size, then installs `component.json` + `index.cjs`.

### 2. Standalone via Terminal — install ONLY the MCP you need

Each package is an independent npm tarball with **zero runtime
dependencies** (everything is bundled into `dist/mcp.cjs`). Requires only
Node.js >= 18 on the host.

**Global install from a GitHub Release (no npm account needed):**

```powershell
npm install -g https://github.com/faiqyr/theziz-mcp/releases/download/v1.0.4/theziz-word-mcp-1.2.2.tgz
theziz-word-mcp
```

Swap `theziz-word-mcp-1.2.2.tgz` for `theziz-excel-mcp-1.0.0.tgz` or
`theziz-powerpoint-mcp-1.0.0.tgz` to install only that component.

**MCP client config (Claude Desktop, Cursor, VS Code, Codex, or Theziz
`Add custom connector -> Local MCP (stdio)`):**

```json
{
  "mcpServers": {
    "theziz-word": {
      "command": "npx",
      "args": ["-y", "https://github.com/faiqyr/theziz-mcp/releases/download/v1.0.4/theziz-word-mcp-1.2.2.tgz"]
    }
  }
}
```

**Future:** each package can be published individually to npmjs.com
(`npm publish` inside `packages/<name>`) for short `npx -y theziz-word-mcp`
usage — the `bin`/`files`/`engines` fields are already configured.

> **Word vs live Word:** the built-in Word tools operate on `.docx` files
> directly via OOXML — they do **not** launch or require Microsoft Word.
> `word_com_status` exists only to probe a future COM adapter; it currently
> always reports `available: false`.

## Release pipeline

```powershell
npm ci
npm run release   # build + package(OTA zips) + pack:mcp(tgz) + manifest + sign
```

Individual steps:

| Command           | What it does                                                                          |
| ----------------- | ------------------------------------------------------------------------------------- |
| `npm run build`   | esbuild-bundles `src/index.ts` -> `dist/index.cjs` AND `src/mcp.ts` -> `dist/mcp.cjs` (shebang) per package |
| `npm run package` | Writes `dist/components/<id>-<version>-<platform>-<arch>.zip` (component.json + index.cjs + LICENSES/) |
| `npm run pack:mcp`| `npm pack` each package -> `dist/npm/theziz-<name>-mcp-<version>.tgz`                   |
| `npm run manifest`| Writes `dist/manifest.json` with real SHA-256/size, immutable tagged `assetUrl`s, and additive `apiVersion`/`arch`/`sizeBytes` aliases |
| `npm run audit:packages` | Static audit of every OTA ZIP: path safety, forbidden files/secrets, size caps, component.json validity, MCP tool parity, SHA-256/size vs manifest |
| `npm run sign`    | Signs the exact raw bytes of `dist/manifest.json` -> `dist/manifest.sig` (raw Ed25519, 64 bytes) |

`generate-manifest.mjs` options:

- `--tag=<git-tag>` — GitHub release tag used in `assetUrl`s (default: `catalog-YYYYMMDD`, or `CATALOG_TAG` env)
- `--catalog-version=<v>` — user-facing catalog version (default: the tag, or `CATALOG_VERSION` env)
- `--min-app-version=<v>` — minimum theziz-desktop version (default `1.0.0`, or `MIN_APP_VERSION` env)

Components whose ZIP is byte-identical to the previous `dist/manifest.json`
keep their previous `assetUrl`, so old release assets are never invalidated.
Delete `dist/manifest.json` before a fresh release if no prior manifest was
actually published.

## Cutting a release (e.g. `v1.0.4`)

Releases are automated by `.github/workflows/release.yml` — see
**[RELEASING.md](RELEASING.md)** for the full runbook (secrets setup, dry-run,
rollback). In short:

1. Bump the component version in `packages/<name>/component.json` (and its
   `package.json`) and update its `changelog`.
2. Commit, push, and merge to `main` so CI is green.
3. Push an umbrella cumulative tag: `git tag v1.1.0 && git push origin v1.1.0`.
   The `verify` job runs all gates and refuses to overwrite an existing
   release; the `publish` job signs `manifest.json` in-memory from the
   `OFFICE_UPDATE_PRIVATE_KEY` secret, re-verifies it, and uploads the assets.

Manual fallback (no tag push): Actions → **release** → Run workflow with
`tag` + `dry_run: false`.

The `assetUrl`s in the manifest are immutable and must match the release
tag exactly; the `.tgz` filenames embed the component version, so keep
`package.json` versions in sync with `component.json`.

## Extension registry (catalog for startup-theziz + theziz-desktop)

This repo is also the **git-backed source of truth** for the public
extension catalog consumed by the Web Admin and Theziz Desktop:

- `registry/extensions/<id>.json` — per-extension manifest (name,
  description, icon, category, status, policy, auth contract, package ref).
- `skills/<slug>/SKILL.md` — skill packages, auto-included in the catalog.
- `registry/index.json` — **generated** public catalog (`npm run
  registry:index`, committed). Contains only `status: "published"` items
  in the exact `RegistryCatalogItem` shape the consumers already use,
  plus a resolved `distributionMode` (`builtin` | `ota-component` |
  `github-package` | `remote-mcp` | `skill-package`) and optional
  connector/marketplace metadata (`connection`, `auth`, `links`,
  `security`, `compatibility`, `skillPaths`, …).
- `npm run validate:registry` — schema/cross-reference/freshness gate
  (CI: `validate-registry.yml`).

No binary hashes are duplicated into the registry for OTA components —
those stay exclusively in the signed `dist/manifest.json`. Full details:
**[docs/REGISTRY.md](docs/REGISTRY.md)**.

## Signing keys

- `office-update-public.pem` — committed; embed this in `theziz-desktop`.
- `.keys/office-update-private.pem` — **gitignored, never commit.** Used by
  `npm run sign` as a local fallback. In CI the same key is supplied via the
  `OFFICE_UPDATE_PRIVATE_KEY` secret (PEM or base64) and processed in memory;
  `OFFICE_UPDATE_PRIVATE_KEY_PATH` / `OFFICE_UPDATE_PUBLIC_KEY` env vars are
  also supported. See `scripts/sign-manifest.mjs --verify`. If the key is
  missing, STOP and confirm before rotating — the public key must stay in
  sync with the desktop app.

Verify a signature (Node):

```js
crypto.verify(null, manifestRawBytes, publicKeyPem, sigBuffer)
```
