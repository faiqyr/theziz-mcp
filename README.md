# theziz-mcp

Public release distribution repo for **Theziz Office Components** â€” a
dual-mode monorepo where every package under `internal_plugins/` ships BOTH:

1. a **built-in OTA component** for Theziz Desktop (signed `manifest.json` +
   `manifest.sig` + `dist/components/*.zip`), and
2. a **standalone MCP server over stdio** installable per-package from the
   terminal (`dist/npm/*.tgz`, ready for `npm publish` / `npx`).

Components: `office.word`, `office.excel`, `office.powerpoint`.

## Repository layout

```
theziz-mcp/
â”œâ”€â”€ internal_plugins/                  # Component sources â€” one folder per component
â”‚   â”œâ”€â”€ word/                  #   office.word
â”‚   â”‚   â”œâ”€â”€ component.json     #     OTA manifest (id/version/expectedTools/tools)
â”‚   â”‚   â”œâ”€â”€ package.json       #     theziz-word-mcp (bin -> dist/mcp.cjs)
â”‚   â”‚   â””â”€â”€ src/
â”‚   â”‚       â”œâ”€â”€ tools.ts       #       single source: tool defs + handlers
â”‚   â”‚       â”œâ”€â”€ index.ts       #       -> dist/index.cjs (Desktop component)
â”‚   â”‚       â”œâ”€â”€ mcp.ts         #       -> dist/mcp.cjs   (MCP stdio server)
â”‚   â”‚       â”œâ”€â”€ docx.ts        #       real OOXML implementation
â”‚   â”‚       â””â”€â”€ com.ts         #       COM adapter stub (unimplemented)
â”‚   â”œâ”€â”€ excel/                 #   office.excel (real XLSX via JSZip)
â”‚   â”‚   â””â”€â”€ src/xlsx.ts        #     workbook/worksheet/styles/sharedStrings OOXML
â”‚   â””â”€â”€ powerpoint/            #   office.powerpoint (real PPTX via JSZip)
â”‚       â””â”€â”€ src/pptx.ts        #     full part set: masters, layouts, notes, media
â”œâ”€â”€ registry/                  #   Extension catalog (public metadata)
â”‚   â”œâ”€â”€ index.json             #     GENERATED public catalog â€” published items only
â”‚   â”œâ”€â”€ categories.json        #     category slugs for the catalog
â”‚   â””â”€â”€ extensions/<id>.json   #     per-extension manifest (metadata source of truth)
â”œâ”€â”€ skills/                    #   Official agent skills (SKILL.md packages, auto-synced)
â”œâ”€â”€ docs/REGISTRY.md           #   Registry architecture, schema, admin/desktop contracts
â”œâ”€â”€ shared/
â”‚   â”œâ”€â”€ schemas/               #   component.json + manifest.json + registry validators
â”‚   â””â”€â”€ types/                 #   shared TypeScript contract types
â”œâ”€â”€ scripts/                   #   build / package / pack / manifest / sign / registry
â”œâ”€â”€ tests/                     #   node --test unit + live MCP stdio tests
â”œâ”€â”€ dist/                      #   build output (gitignored)
â”‚   â”œâ”€â”€ components/*.zip       #     OTA component ZIPs for Theziz Desktop
â”‚   â”œâ”€â”€ npm/*.tgz              #     standalone per-package MCP tarballs
â”‚   â”œâ”€â”€ manifest.json          #     signed release catalog
â”‚   â””â”€â”€ manifest.sig           #     raw Ed25519 signature (64 bytes)
â”œâ”€â”€ .keys/                     #   office-update-private.pem (gitignored â€” NEVER commit)
â”œâ”€â”€ office-update-public.pem   #   Ed25519 public key embedded in theziz-desktop
â”œâ”€â”€ .github/workflows/test.yml #   CI: test + build + package + audit (no secrets)
â””â”€â”€ .github/workflows/release.yml # Release: verify job + signed publish job
```

### Why components live under `internal_plugins/`

This repo is a **monorepo distribution channel**, not an application. Each
office component is an independent release artifact with its own
`component.json`, semver, and changelog, but they share one build pipeline,
signing key, release manifest, AND the same tool implementations power both
distribution modes. Keeping them under `internal_plugins/<name>/` lets
`scripts/build-components.mjs`, `package-components.mjs`,
`pack-mcp.mjs`, and `generate-manifest.mjs` discover and iterate over every
component uniformly (`internal_plugins/*` npm workspaces) without flattening
unrelated components into the repo root.

### Implementation status (honest)

| Package | Real working tools | Stubs |
| ------- | ------------------ | ----- |
| `office.word` | `create_docx` (typed blocks: headings, lists, tables, page breaks, page setup), `read_docx` (paragraph/table-aware), `edit_docx_sections` (cross-run replace, safe append before any `sectPr`), `export_formatted_thesis` (academic defaults: TNR 12pt, 1.5 spacing, A4, configurable margins) â€” pure OOXML via bundled JSZip, **no Microsoft Word needed** | `word_com_status` only *reports* COM availability (always `false`); the COM/live-Word adapter in `src/com.ts` is **not implemented** |
| `office.excel` | `create_xlsx` (multi-sheet, header styling, cell formats, number formats, freeze panes, formulas with JS-computed cached values), `read_xlsx` (sharedStrings/inlineStr/numeric/bool/formula cells, sheet select, row/col limits), `update_formulas` (surgical cell upsert, fullCalcOnLoad), `build_summary_sheet` (COUNT/COUNTA/SUM/AVERAGE/MIN/MAX formulas + cached values) â€” pure OOXML, **no Excel needed** | chart authoring not implemented; formula cached values cover the safe subset only (Excel recalculates the rest via `fullCalcOnLoad`) |
| `office.powerpoint` | `create_pptx` (title/section/bullets/two_column/table/blank layouts, shapes, palette, speaker notes, PNG/JPEG images), `read_pptx` (sldIdLst order, texts, notes), `update_slide_content` (cross-run replace, title/bullets/notes, add/remove slides), `export_defense_deck` (8-slide academic defense template) â€” pure OOXML, **no PowerPoint needed** | chart parts not implemented |

## Component manifest (`component.json`)

Each `internal_plugins/<name>/component.json` describes one shippable component:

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

- `expectedTools` â€” array of tool-name strings the component must implement.
- `tools` â€” OpenAI-style `{type:"function",function:{name,description,parameters}}`
  definitions the host can advertise directly.
- `changelog` â€” release notes bullets for this component version.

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

### 2. Standalone via Terminal â€” install ONLY the MCP you need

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
(`npm publish` inside `internal_plugins/<name>`) for short `npx -y theziz-word-mcp`
usage â€” the `bin`/`files`/`engines` fields are already configured.

> **Word vs live Word:** the built-in Word tools operate on `.docx` files
> directly via OOXML â€” they do **not** launch or require Microsoft Word.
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

- `--tag=<git-tag>` â€” GitHub release tag used in `assetUrl`s (default: `catalog-YYYYMMDD`, or `CATALOG_TAG` env)
- `--catalog-version=<v>` â€” user-facing catalog version (default: the tag, or `CATALOG_VERSION` env)
- `--min-app-version=<v>` â€” minimum theziz-desktop version (default `1.0.0`, or `MIN_APP_VERSION` env)

Components whose ZIP is byte-identical to the previous `dist/manifest.json`
keep their previous `assetUrl`, so old release assets are never invalidated.
Delete `dist/manifest.json` before a fresh release if no prior manifest was
actually published.

## Cutting a release (e.g. `v1.0.4`)

Releases are automated by `.github/workflows/release.yml` â€” see
**[RELEASING.md](RELEASING.md)** for the full runbook (secrets setup, dry-run,
rollback). In short:

1. Bump the component version in `internal_plugins/<name>/component.json` (and its
   `package.json`) and update its `changelog`.
2. Commit, push, and merge to `main` so CI is green.
3. Push an umbrella cumulative tag: `git tag v1.1.0 && git push origin v1.1.0`.
   The `verify` job runs all gates and refuses to overwrite an existing
   release; the `publish` job signs `manifest.json` in-memory from the
   `OFFICE_UPDATE_PRIVATE_KEY` secret, re-verifies it, and uploads the assets.

Manual fallback (no tag push): Actions â†’ **release** â†’ Run workflow with
`tag` + `dry_run: false`.

The `assetUrl`s in the manifest are immutable and must match the release
tag exactly; the `.tgz` filenames embed the component version, so keep
`package.json` versions in sync with `component.json`.

## Extension registry (catalog for startup-theziz + theziz-desktop)

This repo is also the **git-backed source of truth** for the public
extension catalog consumed by the Web Admin and Theziz Desktop:

- `<plugin>/.theziz-plugin/plugin.json <id>.json` â€” per-extension manifest (name,
  description, icon, category, status, policy, auth contract, package ref).
- `<plugin>/skills/<slug>/SKILL.md` â€” skill packages, auto-included in the catalog.
- `dist/catalog/marketplace.json` â€” **generated** public catalog (`npm run
  registry:index`, committed). Contains only `status: "published"` items
  in the exact `RegistryCatalogItem` shape the consumers already use,
  plus a resolved `distributionMode` (`builtin` | `ota-component` |
  `github-package` | `remote-mcp` | `skill-package`) and optional
  connector/marketplace metadata (`connection`, `auth`, `links`,
  `security`, `compatibility`, `skillPaths`, â€¦).
- `npm run validate:registry` â€” schema/cross-reference/freshness gate
  (CI: `validate-registry.yml`).

No binary hashes are duplicated into the registry for OTA components â€”
those stay exclusively in the signed `dist/manifest.json`. Full details:
**[docs/REGISTRY.md](docs/REGISTRY.md)**.

## Signing keys

- `office-update-public.pem` â€” committed; embed this in `theziz-desktop`.
- `.keys/office-update-private.pem` â€” **gitignored, never commit.** Used by
  `npm run sign` as a local fallback. In CI the same key is supplied via the
  `OFFICE_UPDATE_PRIVATE_KEY` secret (PEM or base64) and processed in memory;
  `OFFICE_UPDATE_PRIVATE_KEY_PATH` / `OFFICE_UPDATE_PUBLIC_KEY` env vars are
  also supported. See `scripts/sign-manifest.mjs --verify`. If the key is
  missing, STOP and confirm before rotating â€” the public key must stay in
  sync with the desktop app.

Verify a signature (Node):

```js
crypto.verify(null, manifestRawBytes, publicKeyPem, sigBuffer)
```
