/**
 * Dependency-free JSON validation helpers for `component.json` and
 * `manifest.json`. Mirrors shared/schemas/*.schema.json so consumers can
 * validate without pulling in a JSON-Schema engine.
 */

const ID_RE = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;
const REGISTRY_ID_RE = /^(?!.*\.\.)[a-z0-9][a-z0-9._-]{0,127}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ZIP_RE = /^[A-Za-z0-9._-]+\.zip$/;
const ASSET_URL_RE =
  /^https:\/\/github\.com\/faiqyr\/theziz-mcp\/releases\/download\/[^/\s]+\/[^/\s]+\.zip$/;
/* Non-OTA package URLs: any GitHub release asset on any repo (registry-level,
   repo-agnostic — unlike the OTA manifest which is pinned to this repo). */
const PACKAGE_URL_RE =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/download\/[^/\s]+\/[^/\s]+$/;

const REGISTRY_KINDS = new Set(["plugin", "skill"]);
const EXTENSION_TYPES = new Set(["connector", "builtin", "plugin", "remote-mcp"]);
const STATUSES = new Set(["draft", "published", "unpublished", "archived"]);
const POLICIES = new Set(["available", "required", "hidden"]);
const TRUST_TIERS = new Set(["verified", "community"]);
const SOURCE_TYPES = new Set(["builtin", "official", "community", "github", "user"]);
const AUTH_METHODS = new Set([
  "oauth2", "api-key", "bearer", "bot-token", "local",
  "connection-string", "self-hosted", "user-supplied", "builtin", "none",
]);
const PACKAGE_FORMATS = new Set(["zip", "tar.gz", "tgz", "skill-dir"]);

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function reqString(obj, key, errors, { pattern, allowEmpty = false } = {}) {
  const v = obj[key];
  if (typeof v !== "string" || (!allowEmpty && v.length === 0)) {
    errors.push(`${key}: must be a non-empty string`);
    return;
  }
  if (pattern && !pattern.test(v)) errors.push(`${key}: invalid format (${v})`);
}

/** Validate a parsed `component.json` object. Returns { ok, errors }. */
export function validateComponentJson(data) {
  const errors = [];
  if (!isPlainObject(data)) return { ok: false, errors: ["component.json must be an object"] };

  reqString(data, "id", errors, { pattern: ID_RE });
  reqString(data, "name", errors);
  reqString(data, "version", errors, { pattern: SEMVER_RE });
  if (data.apiVersion !== 1) errors.push("apiVersion: must be 1");
  reqString(data, "platform", errors);
  reqString(data, "architecture", errors);
  reqString(data, "entry", errors, { pattern: /^[A-Za-z0-9._-]+$/ });

  return { ok: errors.length === 0, errors };
}

/** Validate a parsed release `manifest.json` object. Returns { ok, errors }. */
export function validateReleaseManifest(data) {
  const errors = [];
  if (!isPlainObject(data)) return { ok: false, errors: ["manifest.json must be an object"] };

  reqString(data, "catalogTag", errors);
  reqString(data, "generatedAt", errors);
  if (typeof data.generatedAt === "string" && Number.isNaN(Date.parse(data.generatedAt))) {
    errors.push("generatedAt: must be a valid ISO-8601 timestamp");
  }

  if (!Array.isArray(data.components)) {
    errors.push("components: must be an array");
  } else {
    data.components.forEach((c, i) => {
      const at = `components[${i}]`;
      if (!isPlainObject(c)) {
        errors.push(`${at}: must be an object`);
        return;
      }
      const push = (m) => errors.push(`${at}: ${m}`);
      if (typeof c.id !== "string" || !ID_RE.test(c.id)) push("id: invalid component id");
      if (typeof c.name !== "string" || c.name.length === 0) push("name: must be a non-empty string");
      if (typeof c.version !== "string" || !SEMVER_RE.test(c.version)) push("version: invalid semver");
      if (typeof c.platform !== "string" || c.platform.length === 0) push("platform: required");
      if (typeof c.architecture !== "string" || c.architecture.length === 0) push("architecture: required");
      if (typeof c.zipFile !== "string" || !ZIP_RE.test(c.zipFile)) push("zipFile: invalid file name");
      if (typeof c.sha256 !== "string" || !SHA256_RE.test(c.sha256)) push("sha256: must be 64 lowercase hex chars");
      if (!Number.isInteger(c.size) || c.size < 0) push("size: must be a non-negative integer (bytes)");
      // Additive aliases consumed by theziz-startup; must stay consistent.
      if (c.apiVersion !== undefined && (!Number.isInteger(c.apiVersion) || c.apiVersion < 1)) {
        push("apiVersion: must be an integer >= 1");
      }
      if (c.arch !== undefined && c.arch !== c.architecture) {
        push("arch: must equal architecture");
      }
      if (c.sizeBytes !== undefined && c.sizeBytes !== c.size) {
        push("sizeBytes: must equal size");
      }
      if (typeof c.assetUrl !== "string" || !ASSET_URL_RE.test(c.assetUrl)) {
        push("assetUrl: must be an immutable GitHub release download URL for this repo");
      } else if (c.assetUrl.includes("/releases/latest/download/") || /\/download\/latest\//.test(c.assetUrl)) {
        push("assetUrl: releases/latest/download/ and a 'latest' tag segment are forbidden — use an immutable tag");
      }
    });
  }

  return { ok: errors.length === 0, errors };
}

function optString(obj, key, errors, { pattern, nullable = true } = {}) {
  const v = obj[key];
  if (v === undefined) return;
  if (v === null) {
    if (!nullable) errors.push(`${key}: must not be null`);
    return;
  }
  if (typeof v !== "string" || v.length === 0) {
    errors.push(`${key}: must be a non-empty string`);
    return;
  }
  if (pattern && !pattern.test(v)) errors.push(`${key}: invalid format (${v})`);
}

function optStringArray(obj, key, errors) {
  const v = obj[key];
  if (v === undefined) return;
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string")) {
    errors.push(`${key}: must be an array of strings`);
  }
}

/**
 * Validate one registry/extensions/<id>.json manifest.
 * `ctx` supplies cross-reference data resolved by the caller:
 *   { componentIds: Set<string>, categorySlugs: Set<string>, skillSlugs: Set<string> }
 * Returns { ok, errors }.
 */
export function validateRegistryExtension(data, ctx = {}) {
  const errors = [];
  if (!isPlainObject(data)) return { ok: false, errors: ["extension manifest must be an object"] };

  const push = (m) => errors.push(m);

  if (typeof data.id !== "string" || !REGISTRY_ID_RE.test(data.id)) {
    push(`id: invalid registry id`);
  }
  if (typeof data.kind !== "string" || !REGISTRY_KINDS.has(data.kind)) {
    push(`kind: must be one of ${[...REGISTRY_KINDS].join(", ")}`);
  }
  reqString(data, "slug", errors);
  reqString(data, "name", errors);

  optString(data, "description", errors, { nullable: true });
  optString(data, "iconUrl", errors);
  optString(data, "author", errors);
  optString(data, "homepageUrl", errors);
  optString(data, "category", errors);
  optString(data, "categoryName", errors);
  optString(data, "version", errors, { pattern: SEMVER_RE });
  optString(data, "minDesktopVersion", errors, { pattern: /^\d+\.\d+\.\d+/ });
  optStringArray(data, "tags", errors);
  optStringArray(data, "permissions", errors);
  optStringArray(data, "capabilities", errors);
  optStringArray(data, "supportedPlatforms", errors);

  if (data.trustTier !== undefined && !TRUST_TIERS.has(data.trustTier)) {
    push(`trustTier: must be one of ${[...TRUST_TIERS].join(", ")}`);
  }
  if (data.sourceType !== undefined && !SOURCE_TYPES.has(data.sourceType)) {
    push(`sourceType: must be one of ${[...SOURCE_TYPES].join(", ")}`);
  }
  if (data.extensionType !== undefined && !EXTENSION_TYPES.has(data.extensionType)) {
    push(`extensionType: must be one of ${[...EXTENSION_TYPES].join(", ")}`);
  }
  if (data.kind === "plugin" && data.extensionType === undefined) {
    push("extensionType: required when kind=plugin");
  }
  if (data.status !== undefined && !STATUSES.has(data.status)) {
    push(`status: must be one of ${[...STATUSES].join(", ")}`);
  }
  if (data.status === undefined) push("status: required");
  if (data.distributionPolicy !== undefined && !POLICIES.has(data.distributionPolicy)) {
    push(`distributionPolicy: must be one of ${[...POLICIES].join(", ")}`);
  }
  if (data.apiVersion !== undefined && (!Number.isInteger(data.apiVersion) || data.apiVersion < 1)) {
    push("apiVersion: must be an integer >= 1");
  }

  // componentId binding must point at a real packages/*/component.json id.
  if (data.componentId !== undefined && data.componentId !== null) {
    if (typeof data.componentId !== "string" || !ID_RE.test(data.componentId)) {
      push("componentId: must be a dotted component id (e.g. office.word)");
    } else if (ctx.componentIds && !ctx.componentIds.has(data.componentId)) {
      push(`componentId: "${data.componentId}" has no packages/*/component.json`);
    }
  }
  // OTA-bound entries must never carry a package block — binary integrity
  // lives exclusively in the signed release manifest.json.
  if (data.componentId && data.package) {
    push("package: forbidden on componentId-bound OTA entries (use the signed release manifest)");
  }
  // Metadata-only entries (no componentId, not a skills/ package) need an
  // explicit version so the catalog can report latestVersion.
  const isSkillPackage = data.kind === "skill" ||
    (typeof data.id === "string" && ctx.skillSlugs?.has(data.id));
  if (!data.componentId && !isSkillPackage && data.status === "published") {
    if (typeof data.version !== "string" || !SEMVER_RE.test(data.version)) {
      push("version: required for published metadata-only entries (no componentId)");
    }
  }

  if (data.dependencies !== undefined) {
    if (!Array.isArray(data.dependencies)) {
      push("dependencies: must be an array");
    } else {
      data.dependencies.forEach((d, i) => {
        if (!isPlainObject(d) || typeof d.id !== "string" || d.id.length === 0) {
          push(`dependencies[${i}]: must be an object with a non-empty id`);
        }
      });
    }
  }

  if (data.auth !== undefined) {
    if (!isPlainObject(data.auth)) {
      push("auth: must be an object");
    } else if (data.auth.method !== undefined && !AUTH_METHODS.has(data.auth.method)) {
      push(`auth.method: must be one of ${[...AUTH_METHODS].join(", ")}`);
    }
  }

  if (data.configSchema !== undefined && !isPlainObject(data.configSchema)) {
    push("configSchema: must be a JSON-Schema object");
  }

  if (data.package !== undefined) {
    const p = data.package;
    if (!isPlainObject(p)) {
      push("package: must be an object");
    } else {
      if (typeof p.url !== "string" || !PACKAGE_URL_RE.test(p.url)) {
        push("package.url: must be an immutable GitHub release download URL");
      }
      if (typeof p.sha256 !== "string" || !SHA256_RE.test(p.sha256)) {
        push("package.sha256: must be 64 lowercase hex chars");
      }
      if (!Number.isInteger(p.sizeBytes) || p.sizeBytes < 0) {
        push("package.sizeBytes: must be a non-negative integer");
      }
      if (!PACKAGE_FORMATS.has(p.format)) {
        push(`package.format: must be one of ${[...PACKAGE_FORMATS].join(", ")}`);
      }
    }
  }

  if (data.changelog !== undefined) {
    optStringArray(data, "changelog", errors);
  }
  optString(data, "publishedAt", errors);
  optString(data, "updatedAt", errors);
  optString(data, "deletedAt", errors);

  // Admin-managed flags: metadataLocked freezes catalog fields from sync
  // regeneration; deletedAt soft-deletes the entry (excluded from index).
  if (data.metadataLocked !== undefined && typeof data.metadataLocked !== "boolean") {
    push("metadataLocked: must be a boolean");
  }
  if (data.deletedAt !== undefined && data.deletedAt !== null) {
    if (typeof data.deletedAt !== "string" || Number.isNaN(Date.parse(data.deletedAt))) {
      push("deletedAt: must be an ISO-8601 timestamp string or null");
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Validate the generated public catalog registry/index.json. */
export function validateRegistryIndex(data) {
  const errors = [];
  if (!isPlainObject(data)) return { ok: false, errors: ["index.json must be an object"] };
  const push = (m) => errors.push(m);

  if (data.schemaVersion !== 1) push("schemaVersion: must be 1");
  reqString(data, "generatedAt", errors);
  if (typeof data.generatedAt === "string" && Number.isNaN(Date.parse(data.generatedAt))) {
    push("generatedAt: must be a valid ISO-8601 timestamp");
  }

  if (!Array.isArray(data.items)) {
    push("items: must be an array");
  } else {
    const seen = new Set();
    data.items.forEach((it, i) => {
      const at = `items[${i}]`;
      if (!isPlainObject(it)) { push(`${at}: must be an object`); return; }
      if (typeof it.id !== "string" || it.id.length === 0) push(`${at}.id: required`);
      else if (seen.has(it.id)) push(`${at}.id: duplicate "${it.id}"`);
      else seen.add(it.id);
      if (it.kind !== "plugin" && it.kind !== "skill") push(`${at}.kind: must be plugin|skill`);
      if (typeof it.name !== "string" || it.name.length === 0) push(`${at}.name: required`);
      if (typeof it.slug !== "string" || it.slug.length === 0) push(`${at}.slug: required`);
      if (it.extensionType !== undefined && !EXTENSION_TYPES.has(it.extensionType)) {
        push(`${at}.extensionType: invalid`);
      }
      if (it.distributionPolicy !== undefined && !POLICIES.has(it.distributionPolicy)) {
        push(`${at}.distributionPolicy: invalid`);
      }
    });
  }

  if (data.categories !== undefined) {
    if (!Array.isArray(data.categories)) {
      push("categories: must be an array");
    } else {
      data.categories.forEach((c, i) => {
        if (!isPlainObject(c) || typeof c.slug !== "string" || typeof c.name !== "string") {
          push(`categories[${i}]: must be {slug,name} objects`);
        }
      });
    }
  }

  return { ok: errors.length === 0, errors };
}
