/**
 * Dependency-free JSON validation helpers for `component.json` and
 * `manifest.json`. Mirrors shared/schemas/*.schema.json so consumers can
 * validate without pulling in a JSON-Schema engine.
 */

const ID_RE = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ZIP_RE = /^[A-Za-z0-9._-]+\.zip$/;
const ASSET_URL_RE =
  /^https:\/\/github\.com\/faiqyr\/theziz-mcp\/releases\/download\/[^/\s]+\/[^/\s]+\.zip$/;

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
