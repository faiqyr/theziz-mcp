#!/usr/bin/env node
/**
 * validate-registry.mjs
 *
 * Full registry validation gate — run locally and in CI before any
 * registry change is considered publishable:
 *
 *   1. registry/categories.json parses and has unique slugs.
 *   2. Every registry/extensions/*.json passes validateRegistryExtension
 *      with cross-reference context (componentIds, category slugs, skill slugs).
 *   3. skills/ audit (reuses audit-skills rules: slug, frontmatter, secrets).
 *   4. Cross-checks: unique registry ids, no id collisions between
 *      extensions and skills/ packages, componentId bindings resolve.
 *   5. registry/index.json exists, validates, and is up-to-date
 *      (regenerated in-memory and compared, ignoring generatedAt).
 *
 * Usage: node scripts/validate-registry.mjs [--skills-dir=DIR] [--extensions-dir=DIR]
 * Exit 1 on any error; warnings do not fail the run.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildRegistryIndex, loadComponents, loadCategories, loadExtensionManifests,
  loadSkills, REGISTRY_DIR, EXTENSIONS_DIR, CATEGORIES_PATH, INDEX_PATH,
  SKILLS_DIR, ROOT,
} from "./registry-core.mjs";
import { validateRegistryExtension, validateRegistryIndex } from "../shared/schemas/validate.mjs";
import { auditSkills } from "./audit-skills.mjs";
import { ensureExtensionManifests } from "./sync-registry-index.mjs";

function argValue(argv, name) {
  const arg = argv.find((a) => a.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3) : undefined;
}

export function validateRegistry({ skillsDir, extensionsDir } = {}) {
  const errors = [];
  const warnings = [];

  const components = loadComponents();
  const categories = loadCategories();
  const extensions = loadExtensionManifests();
  const skills = loadSkills();
  const componentIds = new Set(components.keys());
  const skillSlugs = new Set(skills.keys());
  const categorySlugs = new Set(categories.keys());
  const registryIds = new Set([
    ...extensions.map((m) => m.data?.id).filter(Boolean),
    ...skillSlugs,
  ]);
  const ctx = { componentIds, categorySlugs, skillSlugs, registryIds };

  // ── 1. extension manifests ──
  const seenIds = new Map(); // id -> file
  for (const { file, data } of extensions) {
    const check = validateRegistryExtension(data, ctx);
    for (const e of check.errors) errors.push(`registry/extensions/${file}: ${e}`);
    const id = data?.id;
    if (typeof id === "string" && REGISTRY_ID_RE_SAFE.test(id)) {
      if (seenIds.has(id)) {
        errors.push(`registry id "${id}" defined twice: ${seenIds.get(id)} and ${file}`);
      } else {
        seenIds.set(id, file);
      }
      if (skillSlugs.has(id)) {
        warnings.push(`registry id "${id}" also exists as a skills/ package — manifest wins`);
      }
    }
  }

  // ── 2. categories referenced must exist ──
  for (const { file, data } of extensions) {
    if (typeof data?.category === "string" && data.category && !categorySlugs.has(data.category)) {
      errors.push(`registry/extensions/${file}: unknown category "${data.category}" (see registry/categories.json)`);
    }
    // skillPaths entries must point at real files/dirs inside the repo.
    if (Array.isArray(data?.skillPaths)) {
      for (const p of data.skillPaths) {
        if (typeof p === "string" && p.startsWith("skills/") && !existsSync(join(ROOT, p))) {
          errors.push(`registry/extensions/${file}: skillPaths "${p}" does not exist in the repo`);
        }
      }
    }
    // componentId-bound manifests must not carry a contradicting version —
    // the bound packages/*/component.json is the version source of truth.
    if (data?.componentId && typeof data.version === "string" && components.has(data.componentId)) {
      const compVersion = components.get(data.componentId).version;
      if (compVersion && data.version !== compVersion) {
        errors.push(
          `registry/extensions/${file}: version "${data.version}" contradicts ` +
          `packages component.json "${compVersion}" for ${data.componentId} — remove the manifest version field`
        );
      }
    }
  }

  // ── 3. skills audit (existing rules) ──
  const skillReport = auditSkills({ skillsDir });
  for (const e of skillReport.errors) errors.push(e);
  for (const w of skillReport.warnings) warnings.push(w);

  // ── 3b. secret / unsafe-content scan on extension manifests ──
  const SECRET_RE =
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[_-]?key|secret|token|password)["'\s]*[:=]["'\s]*[A-Za-z0-9_\-]{20,}/i;
  const INSECURE_URL_RE = /"(?:homepageUrl|iconUrl|url)"\s*:\s*"http:\/\/(?!localhost|127\.0\.0\.1)/;
  for (const { file } of extensions) {
    const raw = readFileSync(join(EXTENSIONS_DIR, file), "utf8");
    if (SECRET_RE.test(raw)) errors.push(`registry/extensions/${file}: possible secret material`);
    if (INSECURE_URL_RE.test(raw)) errors.push(`registry/extensions/${file}: insecure http:// URL (https or localhost only)`);
  }

  // ── 3c. 1:1 parity — every packages/*/component.json must be registered ──
  const parity = ensureExtensionManifests({ dryRun: true });
  for (const id of parity.created) {
    errors.push(`packages component "${id}" has no registry/extensions manifest — run \`npm run sync:registry\``);
  }
  for (const o of parity.orphans) {
    warnings.push(`orphan manifest (componentId has no package): ${o}`);
  }

  // ── 3d. no phantom official plugins ──
  // A published kind=plugin with sourceType official/builtin must be backed
  // by a real implementation: a packages/ component, a `package` block, or an
  // explicit remote-mcp extension type. Everything else is a seed placeholder.
  for (const { file, data } of extensions) {
    if (
      data?.kind === "plugin" &&
      (data.sourceType === "official" || data.sourceType === "builtin") &&
      data.status === "published" &&
      data.extensionType !== "remote-mcp" &&
      !data.package
    ) {
      const backed = data.componentId && components.has(data.componentId);
      if (!backed) {
        errors.push(
          `registry/extensions/${file}: published official plugin "${data.id}" has no packages/ implementation ` +
          `(set componentId, a package block, or extensionType "remote-mcp")`
        );
      }
    }
  }

  // ── 4. index freshness + source parity ──
  const { index } = buildRegistryIndex();
  const idxCheck = validateRegistryIndex(index);
  for (const e of idxCheck.errors) errors.push(`generated index: ${e}`);

  if (!existsSync(INDEX_PATH)) {
    errors.push("registry/index.json missing — run `npm run registry:index`");
  } else {
    let current;
    try {
      current = JSON.parse(readFileSync(INDEX_PATH, "utf8"));
    } catch (e) {
      errors.push(`registry/index.json is not valid JSON: ${e.message}`);
    }
    if (current) {
      const curCheck = validateRegistryIndex(current);
      for (const e of curCheck.errors) errors.push(`registry/index.json: ${e}`);
      const strip = (o) => JSON.stringify({ ...o, generatedAt: "" });
      if (strip(current) !== strip(index)) {
        errors.push("registry/index.json is STALE — run `npm run registry:index` and commit the result");
      }
      // Explicit source parity on the COMMITTED index: every plugin item must
      // trace to a registry/extensions manifest; every skill item to skills/.
      const extById = new Map(extensions.map((m) => [m.data?.id, m]));
      for (const it of current.items ?? []) {
        if (it.kind === "plugin") {
          const m = extById.get(it.id);
          if (!m) {
            errors.push(`index item "${it.id}": no registry/extensions manifest`);
          } else if (m.data.status !== "published" || m.data.deletedAt) {
            errors.push(`index item "${it.id}": manifest is not published (status=${m.data.status})`);
          }
        } else if (it.kind === "skill" && !skillSlugs.has(it.id) && !skillSlugs.has(it.commandSlug)) {
          errors.push(`index item "${it.id}": no skills/${it.id}/SKILL.md package`);
        }
      }
      // ...and the reverse: every published manifest must appear in the index.
      for (const { data } of extensions) {
        if (data?.status === "published" && !data.deletedAt) {
          const inIndex = (current.items ?? []).some((it) => it.id === data.id);
          if (!inIndex) errors.push(`published manifest "${data.id}" missing from index.json`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, counts: {
    extensions: extensions.length,
    published: index.items.filter((i) => i.kind === "plugin").length,
    skills: index.items.filter((i) => i.kind === "skill").length,
  } };
}

const REGISTRY_ID_RE_SAFE = /^(?!.*\.\.)[a-z0-9][a-z0-9._-]{0,127}$/;

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  try {
    const report = validateRegistry({
      skillsDir: argValue(process.argv, "skills-dir") ?? SKILLS_DIR,
    });
    for (const w of report.warnings) console.warn(`[validate:registry] WARN ${w}`);
    for (const e of report.errors) console.error(`[validate:registry] FAIL ${e}`);
    if (!report.ok) process.exit(1);
    console.log(
      `[validate:registry] OK — ${report.counts.extensions} extension manifest(s), ` +
      `${report.counts.published} published plugin/connector(s), ${report.counts.skills} skill(s) in index`
    );
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}
