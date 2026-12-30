# TheZiz Skills

Official skill packages for Theziz Desktop, synced into the
`startup-theziz` registry by the GitHub Sync job.

## Layout

```
skills/
  README.md                  <- this file (not synced as a skill)
  <slug>/
    SKILL.md                 <- required: YAML frontmatter + markdown body
    <optional assets>        <- templates, references, scripts, images
```

## Conventions

- One skill per top-level directory: `<plugin>/skills/<slug>/SKILL.md`.
- `<slug>` must match `^[a-z0-9][a-z0-9-]{0,63}$` — lowercase letters,
  digits, and hyphens only (no underscores, dots, or uppercase). This is
  the exact regex the startup GitHub Sync applies (`SKILL_DIR_RE`), so any
  other name would be silently skipped.
- `SKILL.md` is capped at **512 KB** and must start with a YAML
  frontmatter block (`---` ... `---`).
- Required frontmatter fields:

  | Field         | Type   | Notes                                              |
  |---------------|--------|----------------------------------------------------|
  | `name`        | string | Clean command slug `^[a-z0-9][a-z0-9-]{0,63}$`     |
  | `description` | string | One-line summary shown in the registry/desktop     |
  | `version`     | string | Semver, e.g. `1.0.0`                               |
  | `category`    | string | Registry category slug (e.g. `academic-writing`)   |
  | `commandSlug` | string | Slash-command slug the desktop invokes             |

- Never commit secrets or key material: no `.env*`, `*.pem`, `*.key`,
  `*.p12`, `*.pfx`, `id_*` files, symlinks, or path-traversal entries.

## Sync boundary

plugin skills/ is consumed **only** by the `startup-theziz` GitHub Sync
(`<plugin>/skills/<slug>/SKILL.md` -> served registry catalog via cache/ETag; there
is no Supabase DB in this architecture). It is
completely separate from the Office OTA channel: plugin skills/ files are never
included in `dist/components/*.zip`, never referenced by `manifest.json`,
and never signed by `sign-manifest.mjs`. `component-updater.ts` in
theziz-desktop is unaffected.

## Validation

Run the audit locally or in CI:

```sh
npm run audit:skills
```

The audit (`scripts/audit-skills.mjs`) enforces the rules above for every
`<plugin>/skills/<slug>/` folder and fails CI on violations.
