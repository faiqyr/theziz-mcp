#!/usr/bin/env node
/**
 * registry-core.mjs
 *
 * Shared, dependency-free core for the Theziz Extension Registry:
 *
 *   registry/extensions/<id>.json   per-extension catalog manifests
 *   registry/categories.json        category slug -> display name/kind map
 *   skills/<slug>/SKILL.md          skill packages (frontmatter = manifest)
 *   packages/<pkg>/component.json   OTA component manifests (id/version/tools)
 *
 * `buildRegistryIndex()` merges all sources into the PUBLIC catalog shape
 * consumed by theziz-startup (GitHub Sync / admin API) and mirrored to
 * theziz-desktop. Only status:'published' extension manifests and valid
 * skills/ packages are emitted â€” drafts, unpublished and archived entries
 * never reach the public index.
 *
 * Binary integrity fields (sha256/assetUrl/sizeBytes) are intentionally NOT
 * duplicated here for OTA components: they live exclusively in the signed
 * dist/manifest.json release artifact. Non-OTA `package` blocks are passed
 * through verbatim for future use.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  validateRegistryExtension, validateComponentJson, normalizeDependency,
  canTransitionLifecycle, lifecycleToLegacyStatus, LIFECYCLE_STATUSES,
} from "../schemas/validate.mjs";

export { canTransitionLifecycle, lifecycleToLegacyStatus, LIFECYCLE_STATUSES };

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const INTERNAL_PLUGINS_DIR = join(ROOT, "internal_plugins");
export const EXTERNAL_PLUGINS_DIR = join(ROOT, "external_plugins");
export const MARKETPLACE_PATH = join(ROOT, ".theziz-plugin", "marketplace.json");
export const CATALOG_PATH = join(ROOT, "dist", "catalog", "marketplace.json");
export const PLUGIN_MANIFEST_RE = join(".theziz-plugin", "plugin.json");

export const REGISTRY_SCHEMA_VERSION = 1;
export const REGISTRY_ID_RE = /^(?!.*\.\.)[a-z0-9][a-z0-9._-]{0,127}$/;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** All internal_plugins/<pkg>/component.json manifests -> Map<id, componentJson>. */
export function loadComponents() {
  const map = new Map();
  if (!existsSync(INTERNAL_PLUGINS_DIR)) return map;
  for (const scope of ["internal_plugins", "external_plugins"]) {
    const base = join(ROOT, scope);
    if (!existsSync(base)) continue;
    for (const d of readdirSync(base, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const p = join(base, d.name, "component.json");
      if (!existsSync(p)) continue;
      const c = readJson(p);
      const check = validateComponentJson(c);
      if (check.ok) map.set(c.id, c);
    }
  }
  return map;
}

/** .theziz-plugin/marketplace.json categories -> Map<slug, {...}>. */
export function loadCategories() {
  const map = new Map();
  if (!existsSync(MARKETPLACE_PATH)) return map;
  const doc = readJson(MARKETPLACE_PATH);
  for (const c of doc.categories ?? []) {
    if (c && typeof c.slug === "string") map.set(c.slug, c);
  }
  return map;
}

function* pluginDirs() {
  for (const scope of ["internal_plugins", "external_plugins"]) {
    const base = join(ROOT, scope);
    if (!existsSync(base)) continue;
    for (const d of readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (d.isDirectory()) yield { scope, dir: join(base, d.name), name: d.name };
    }
  }
}

/** All <scope>/<plugin>/.theziz-plugin/plugin.json -> [{ file, dir, data }]. */
export function loadPluginManifests() {
  const out = [];
  for (const { scope, dir, name } of pluginDirs()) {
    const p = join(dir, ".theziz-plugin", "plugin.json");
    if (!existsSync(p)) continue;
    out.push({ file: `${scope}/${name}/.theziz-plugin/plugin.json`, dir, data: readJson(p) });
  }
  return out;
}

/** Parse one SKILL.md -> { frontmatter, body } or throws. */
export function parseSkillMarkdown(text) {
  const m = text.match(FRONTMATTER_RE);
  if (!m) throw new Error("missing YAML frontmatter");
  const fm = parseYaml(m[1]);
  if (!fm || typeof fm !== "object" || Array.isArray(fm)) {
    throw new Error("frontmatter is not a YAML mapping");
  }
  return { frontmatter: fm, body: m[2] ?? "" };
}

/** All valid skills/<slug>/SKILL.md -> Map<slug, {frontmatter, body, sha256, bytes}>. */
export function loadSkills() {
  const map = new Map();
  for (const { dir } of pluginDirs()) {
    const skillsRoot = join(dir, "skills");
    if (!existsSync(skillsRoot)) continue;
    for (const d of readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const p = join(skillsRoot, d.name, "SKILL.md");
      if (!existsSync(p)) continue;
      const text = readFileSync(p, "utf8");
      try {
        const { frontmatter, body } = parseSkillMarkdown(text);
        map.set(d.name, {
          slug: d.name,
          dir: join(skillsRoot, d.name),
          frontmatter,
          body,
          sha256: createHash("sha256").update(text, "utf8").digest("hex"),
          bytes: Buffer.byteLength(text, "utf8"),
        });
      } catch {
        /* invalid SKILL.md — validation layer reports it; index skips it */
      }
    }
  }
  return map;
}

function categoryFor(manifest, categories) {
  const slug = manifest.category ?? null;
  if (!slug) return null;
  const cat = categories.get(slug);
  return {
    slug,
    name: manifest.categoryName ?? cat?.name ?? slug,
  };
}

/**
 * Resolve the effective distributionMode for an extension manifest.
 * Explicit `distributionMode` wins; otherwise derive from the existing
 * contract fields (documented in docs/REGISTRY.md):
 *   kind=skill                        -> skill-package
 *   componentId bound to packages/    -> ota-component
 *   extensionType=builtin             -> builtin
 *   extensionType/connection remote-mcp -> remote-mcp
 *   package{} block                   -> github-package
 * Returns undefined when underdetermined (field omitted from index).
 */
export function deriveDistributionMode(data, componentIds = new Set()) {
  if (typeof data.distributionMode === "string") return data.distributionMode;
  if (data.kind === "skill") return "skill-package";
  if (data.componentId && componentIds.has(data.componentId)) return "ota-component";
  if (data.extensionType === "remote-mcp" || data.connection?.mode === "remote-mcp") {
    return "remote-mcp";
  }
  if (data.extensionType === "builtin" || data.sourceType === "builtin") return "builtin";
  if (data.package) return "github-package";
  return undefined;
}

/** Optional catalog fields copied verbatim from manifest -> index item. */
const PASSTHROUGH_FIELDS = [
  "tagline", "longDescription", "notice", "categories", "workflowTags",
  "tryPrompts", "showcase", "relatedIds", "featuredRank", "links",
  "security", "compatibility", "license", "listedAt",
  "hasConnector", "hasSkills", "skillPaths", "components",
  "connection", "auth", "minDesktopVersion", "supportedPlatforms",
  "externalRuntimeType", "toolHints",
];

/** Normalize a manifest's raw dependencies -> sorted unique {id,range?,optional?}[]. */
export function normalizeDependencies(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const d of raw) {
    const n = normalizeDependency(d);
    if (!n) continue;
    const key = `${n.id}@${n.range ?? ""}@${n.optional ? 1 : 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(n);
  }
  out.sort((a, b) => a.id.localeCompare(b.id) || (a.range ?? "").localeCompare(b.range ?? ""));
  return out;
}

/**
 * Analyze the dependency graph over extension manifests.
 * entries: [{ id, dependencies }] (raw dependency arrays are normalized).
 * knownIds: Set of all catalog ids (extensions + skills).
 * Returns { missing: [{id, dependency}], cycles: string[][] }.
 */
export function analyzeDependencyGraph(entries, knownIds) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const missing = [];
  const adj = new Map();
  for (const e of entries) {
    const deps = normalizeDependencies(e.dependencies).map((d) => d.id);
    adj.set(e.id, deps);
    for (const dep of deps) {
      if (!knownIds.has(dep)) missing.push({ id: e.id, dependency: dep });
    }
  }
  // Iterative-ish DFS cycle detection (graph is small; recursion is fine).
  const cycles = [];
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map([...byId.keys()].map((k) => [k, WHITE]));
  const stack = [];
  const visit = (id) => {
    color.set(id, GRAY);
    stack.push(id);
    for (const dep of adj.get(id) ?? []) {
      if (!byId.has(dep)) continue; // missing deps reported separately
      if (color.get(dep) === GRAY) {
        const idx = stack.indexOf(dep);
        cycles.push(stack.slice(idx).concat(dep));
      } else if (color.get(dep) === WHITE) {
        visit(dep);
      }
    }
    stack.pop();
    color.set(id, BLACK);
  };
  for (const id of byId.keys()) if (color.get(id) === WHITE) visit(id);
  // Deduplicate cycles (same rotation may be found once per entry point).
  const uniq = new Map();
  for (const c of cycles) {
    const key = c.slice(0, -1).join(">");
    uniq.set(key, c);
  }
  return { missing, cycles: [...uniq.values()] };
}

/**
 * Recursive union of `permissions` across an item and its transitive
 * dependencies. Deterministic: sorted unique array. `byId` maps catalog
 * id -> manifest data (extension manifests only; skills carry none).
 */
export function computeEffectivePermissions(rootId, byId) {
  const out = new Set();
  const seen = new Set();
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const m = byId.get(id);
    if (!m) return;
    for (const p of m.permissions ?? []) {
      if (typeof p === "string" && p.length > 0) out.add(p);
    }
    for (const d of normalizeDependencies(m.dependencies)) visit(d.id);
  };
  visit(rootId);
  return [...out].sort();
}

/** Fallback ownership when a manifest does not declare it explicitly. */
export function deriveOwnership(data) {
  if (data.ownership === "internal" || data.ownership === "external") return data.ownership;
  return data.sourceType === "official" || data.sourceType === "builtin" ? "internal" : "external";
}

/** Collect revoked entries {id, version, reason, severity, revokedAt} sorted by id,version. */
function collectRevoked(extensions, components) {
  const out = [];
  for (const { data } of extensions) {
    const isRevoked = data?.lifecycleStatus === "revoked" || data?.revocation;
    if (!isRevoked) continue;
    const comp = data.componentId ? components.get(data.componentId) : null;
    out.push({
      id: data.id,
      version: comp?.version ?? data.version ?? null,
      reason: data.revocation?.reason ?? null,
      severity: data.revocation?.severity ?? null,
      revokedAt: data.revocation?.revokedAt ?? null,
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id) || String(a.version ?? "").localeCompare(String(b.version ?? "")));
  return out;
}

/**
 * Fingerprint of the catalog content used for `sequence` monotonicity.
 * Excludes volatile fields (generatedAt, registryVersion, sequence itself).
 */
export function catalogFingerprint(index) {
  return JSON.stringify({
    items: index.items,
    categories: index.categories,
    revoked: index.revoked ?? [],
    expiresAt: index.expiresAt ?? null,
    keyId: index.keyId ?? null,
  });
}

/**
 * Build the public registry index.
 * Returns { index, report } â€” report lists skipped/invalid sources for
 * diagnostics (never silently dropped without a trace).
 */
export function buildRegistryIndex({ now = new Date(), expiresAt, keyId, prevIndex } = {}) {
  const components = loadComponents();
  const categories = loadCategories();
  const extensions = loadPluginManifests();
  const skills = loadSkills();

  const componentIds = new Set(components.keys());
  const skillSlugs = new Set(skills.keys());
  // Registry-wide id space for relatedIds/components cross-references:
  // extension ids + skills/ slugs (both are public catalog ids).
  const registryIds = new Set([
    ...extensions.map((m) => m.data?.id).filter(Boolean),
    ...skillSlugs,
  ]);
  const ctx = { componentIds, categorySlugs: new Set(categories.keys()), skillSlugs, registryIds };

  // Manifest lookup for dependency graph + effectivePermissions.
  const manifestById = new Map();
  for (const { data } of extensions) {
    if (data && typeof data.id === "string") manifestById.set(data.id, data);
  }

  const items = [];
  const report = { extensions: [], skills: [], warnings: [] };

  // â”€â”€ registry/extensions/*.json â”€â”€
  const seenIds = new Set();
  for (const { file, data } of extensions) {
    const check = validateRegistryExtension(data, ctx);
    const entry = { file, id: data?.id ?? file, ok: check.ok, errors: check.errors };
    report.extensions.push(entry);
    if (!check.ok) {
      report.warnings.push(`${file}: ${check.errors.join("; ")}`);
      continue;
    }
    // Soft-deleted entries never reach the public catalog.
    if (data.deletedAt) {
      report.warnings.push(`${file}: skipped (deletedAt=${data.deletedAt})`);
      continue;
    }
    if (seenIds.has(data.id)) {
      report.warnings.push(`${file}: duplicate registry id "${data.id}"`);
      continue;
    }
    seenIds.add(data.id);

    // Only published entries reach the public catalog.
    if (data.status !== "published") continue;

    const kind = data.kind;
    const item = {
      kind,
      id: data.id,
      slug: data.slug,
      name: data.name,
      description: data.description ?? null,
      iconUrl: data.iconUrl ?? null,
      category: categoryFor(data, categories),
      trustTier: data.trustTier ?? "community",
      author: data.author ?? null,
      sourceType: data.sourceType ?? "official",
      sourceRepo: data.sourceRepo ?? null,
      latestVersion: null,
      releaseDate: null,
      distributionPolicy: data.distributionPolicy ?? "available",
    };

    if (kind === "plugin") {
      item.extensionType = data.extensionType;
      item.componentId = data.componentId ?? null;
      // Version source priority: bound OTA component.json > explicit manifest version.
      const comp = data.componentId ? components.get(data.componentId) : null;
      item.latestVersion = comp?.version ?? data.version ?? null;
      if (comp?.changelog) item.changelog = comp.changelog;
      else if (data.changelog) item.changelog = data.changelog;
    } else {
      // kind === 'skill' â€” prefer the skills/ package when present.
      const sk = skills.get(data.id) ?? skills.get(data.slug);
      const fm = sk?.frontmatter ?? {};
      item.commandSlug = data.commandSlug ?? fm.commandSlug ?? data.slug;
      item.latestVersion = typeof fm.version === "string" && SEMVER_RE.test(fm.version)
        ? fm.version
        : (data.version ?? null);
      item.description = item.description ?? (typeof fm.description === "string" ? fm.description : null);
      item.name = data.name || fm.name || data.slug;
    }

    // Pass through optional public metadata consumers may use.
    if (data.homepageUrl) item.homepageUrl = data.homepageUrl;
    if (data.permissions?.length) item.permissions = data.permissions;
    if (data.package) item.package = data.package;
    if (data.publishedAt) item.publishedAt = data.publishedAt;

    // Effective distribution mode (explicit or derived â€” see deriveDistributionMode).
    const mode = deriveDistributionMode(data, componentIds);
    if (mode) item.distributionMode = mode;

    // Marketplace / bundle / connector optional metadata (validated upstream).
    for (const f of PASSTHROUGH_FIELDS) {
      if (data[f] !== undefined) item[f] = data[f];
    }

    // â”€â”€ Ecosystem contract fields (computed, deterministic) â”€â”€
    item.ownership = deriveOwnership(data);
    item.installPolicy = data.installPolicy ?? "optional";
    const lc = data.lifecycleStatus ??
      (data.status === "published" ? "published" : undefined);
    if (lc) item.lifecycleStatus = lc;
    if (data.supersededBy) item.supersededBy = data.supersededBy;
    const normDeps = normalizeDependencies(data.dependencies);
    if (normDeps.length) item.dependencies = normDeps;
    item.effectivePermissions = computeEffectivePermissions(data.id, manifestById);

    items.push(item);
    report.extensions[report.extensions.length - 1].published = true;
  }

  // â”€â”€ skills/ packages without an explicit extension manifest â”€â”€
  // Skills are their own manifest (SKILL.md frontmatter) â€” same semantics as
  // the startup GitHub Sync: presence on the default branch = published.
  for (const [slug, sk] of skills) {
    if (seenIds.has(slug)) continue; // explicit manifest already emitted
    const fm = sk.frontmatter;
    const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : slug;
    const version = typeof fm.version === "string" && SEMVER_RE.test(fm.version) ? fm.version : null;
    items.push({
      kind: "skill",
      id: slug,
      slug,
      name,
      description: typeof fm.description === "string" ? fm.description : null,
      iconUrl: typeof fm.iconUrl === "string" ? fm.iconUrl : null,
      category: fm.category
        ? { slug: String(fm.category), name: categories.get(String(fm.category))?.name ?? String(fm.category) }
        : null,
      trustTier: "community",
      author: typeof fm.author === "string" ? fm.author : "Theziz",
      sourceType: "github",
      sourceRepo: "faiqyr/theziz-mcp",
      latestVersion: version,
      releaseDate: null,
      distributionPolicy: "available",
      distributionMode: "skill-package",
      ownership: "internal",
      installPolicy: "optional",
      lifecycleStatus: "published",
      effectivePermissions: [],
      commandSlug: typeof fm.commandSlug === "string" ? fm.commandSlug : slug,
    });
    report.skills.push({ slug, version, ok: true });
  }

  items.sort((a, b) => a.id.localeCompare(b.id));

  const index = {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    registryVersion: `registry-${now.toISOString().slice(0, 10)}`,
    items,
    categories: [...categories.values()]
      .map((c) => ({
        slug: c.slug,
        name: c.name,
        kind: c.kind ?? "plugin",
        description: c.description ?? null,
        icon: c.icon ?? null,
        sortOrder: typeof c.sortOrder === "number" ? c.sortOrder : 0,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder || a.slug.localeCompare(b.slug)),
    revoked: collectRevoked(extensions, components),
  };

  // Release-managed catalog fields (all optional/additive).
  if (expiresAt !== undefined && expiresAt !== null) index.expiresAt = expiresAt;
  if (keyId !== undefined && keyId !== null) index.keyId = keyId;

  // Monotonic `sequence`: increments ONLY when catalog content changes.
  // Deterministic â€” running the generator twice on unchanged sources keeps
  // the previous sequence (sync:registry --check stays byte-stable).
  const prevSeq = Number.isInteger(prevIndex?.sequence) ? prevIndex.sequence : 0;
  const changed = !prevIndex || catalogFingerprint(prevIndex) !== catalogFingerprint(index);
  index.sequence = changed ? prevSeq + 1 : prevSeq || 1;

  return { index, report };
}
