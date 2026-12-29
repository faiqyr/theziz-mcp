import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildRegistryIndex,
  loadComponents,
  loadCategories,
  loadExtensionManifests,
  loadSkills,
  parseSkillMarkdown,
  EXTENSIONS_DIR,
} from '../scripts/registry-core.mjs';
import {
  validateRegistryExtension,
  validateRegistryIndex,
} from '../shared/schemas/validate.mjs';
import { validateRegistry } from '../scripts/validate-registry.mjs';
import { ensureExtensionManifests, stubForComponent } from '../scripts/sync-registry-index.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ── 1. repo state: real manifests all validate ── */

test('registry: extension manifests are exactly the real packages (1:1 parity)', () => {
  const components = loadComponents();
  const manifests = loadExtensionManifests();
  assert.equal(manifests.length, components.size, 'every packages/*/component.json needs exactly one manifest');
  const componentIds = new Set(components.keys());
  const bound = new Set(manifests.map((m) => m.data.componentId).filter(Boolean));
  assert.deepEqual([...bound].sort(), [...componentIds].sort());
});

test('registry: every committed extension manifest validates', () => {
  const components = loadComponents();
  const categories = loadCategories();
  const skills = new Set(
    fs.readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })
      .filter((d) => d.isDirectory()).map((d) => d.name),
  );
  const ctx = {
    componentIds: new Set(components.keys()),
    categorySlugs: new Set(categories.keys()),
    skillSlugs: skills,
  };
  for (const { file, data } of loadExtensionManifests()) {
    const check = validateRegistryExtension(data, ctx);
    assert.ok(check.ok, `${file}: ${check.errors.join('; ')}`);
  }
});

test('registry: office.* manifests bind to real component.json ids', () => {
  const components = loadComponents();
  for (const id of ['office.word', 'office.excel', 'office.powerpoint']) {
    assert.ok(components.has(id), `missing component.json for ${id}`);
    const file = path.join(EXTENSIONS_DIR, `${id}.json`);
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(m.componentId, id);
    assert.equal(m.status, 'published');
    assert.equal(m.distributionPolicy, 'available');
    assert.equal(m.trustTier, 'verified');
  }
});

test('registry: no placeholder seeds remain', () => {
  const files = fs.readdirSync(EXTENSIONS_DIR).filter((f) => f.endsWith('.json'));
  for (const gone of ['arxiv', 'zotero', 'github', 'canva', 'custom-remote-mcp', 'office.pdf', 'perplexity']) {
    assert.ok(!files.includes(`${gone}.json`), `${gone}.json should have been removed`);
  }
});

/* ── 2. index generation ── */

test('index: contains exactly the real packages + real skills', () => {
  const { index } = buildRegistryIndex();
  const ids = index.items.map((i) => i.id).sort();
  const components = loadComponents();
  const skills = loadSkills();
  const expected = [
    ...[...components.keys()].sort(),
    ...[...skills.keys()].sort(),
  ];
  assert.deepEqual(ids, expected);
});

test('index: item shape mirrors RegistryCatalogItem contract', () => {
  const { index } = buildRegistryIndex();
  const word = index.items.find((i) => i.id === 'office.word');
  assert.equal(word.kind, 'plugin');
  assert.equal(word.extensionType, 'plugin');
  assert.equal(word.componentId, 'office.word');
  assert.equal(word.latestVersion, '1.3.0'); // from component.json, not duplicated
  assert.equal(word.distributionPolicy, 'available');
  assert.equal(word.trustTier, 'verified');
  // OTA components must NOT carry binary integrity fields in the index.
  assert.equal(word.sha256, undefined);
  assert.equal(word.assetUrl, undefined);
  assert.equal(word.sizeBytes, undefined);

  const skill = index.items.find((i) => i.id === 'thesis-abstract-reviewer');
  assert.equal(skill.kind, 'skill');
  assert.equal(skill.commandSlug, 'thesis-abstract-reviewer');
  assert.equal(skill.latestVersion, '1.0.0');
});

test('index: categories resolve slug -> display name', () => {
  const { index } = buildRegistryIndex();
  const word = index.items.find((i) => i.id === 'office.word');
  assert.deepEqual(word.category, { slug: 'office', name: 'Office' });
  const slugs = index.categories.map((c) => c.slug).sort();
  assert.deepEqual(slugs, ['academic-writing', 'office']);
});

test('index: validateRegistryIndex accepts generated output', () => {
  const { index } = buildRegistryIndex();
  const check = validateRegistryIndex(index);
  assert.ok(check.ok, check.errors.join('; '));
});

test('index: committed registry/index.json is fresh and parity-clean', () => {
  const report = validateRegistry();
  assert.ok(report.ok, [...report.errors, ...report.warnings].join('\n'));
});

/* ── 3. sync:registry ── */

test('sync: every component already registered (dry-run creates nothing)', () => {
  const parity = ensureExtensionManifests({ dryRun: true });
  assert.deepEqual(parity.created, []);
  assert.equal(parity.existing.length, parity.components);
  assert.deepEqual(parity.orphans, []);
});

test('sync: stubForComponent produces a valid published manifest', () => {
  const comp = loadComponents().get('office.word');
  const stub = stubForComponent(comp);
  const check = validateRegistryExtension(stub, {
    componentIds: new Set(loadComponents().keys()),
    categorySlugs: new Set(),
    skillSlugs: new Set(),
  });
  assert.ok(check.ok, check.errors.join('; '));
  assert.equal(stub.componentId, 'office.word');
  assert.equal(stub.status, 'published');
  assert.equal(stub.extensionType, 'plugin');
  assert.equal(stub.category, 'office');
});

/* ── 4. schema edge cases ── */

const VALID = {
  id: 'test-ext', kind: 'plugin', slug: 'test-ext', name: 'Test',
  status: 'published', extensionType: 'connector', version: '1.0.0',
};

test('schema: rejects bad id, missing status, OTA package block', () => {
  const ctx = { componentIds: new Set(['office.word']), categorySlugs: new Set(), skillSlugs: new Set() };
  assert.equal(validateRegistryExtension({ ...VALID, id: 'Bad ID!' }, ctx).ok, false);
  assert.equal(validateRegistryExtension({ ...VALID, id: 'a..b' }, ctx).ok, false);
  const noStatus = { ...VALID }; delete noStatus.status;
  assert.equal(validateRegistryExtension(noStatus, ctx).ok, false);
  // OTA-bound entries cannot smuggle a package block (integrity lives in manifest.json)
  const ota = { ...VALID, componentId: 'office.word', package: { url: 'https://github.com/o/r/releases/download/v1/x.zip', sha256: 'a'.repeat(64), sizeBytes: 1, format: 'zip' } };
  assert.equal(validateRegistryExtension(ota, ctx).ok, false);
  // unknown componentId rejected
  assert.equal(validateRegistryExtension({ ...VALID, componentId: 'office.nope' }, ctx).ok, false);
  // connector without version rejected when published
  const noVer = { ...VALID }; delete noVer.version;
  assert.equal(validateRegistryExtension(noVer, ctx).ok, false);
});

test('schema: unpublished entries may omit version', () => {
  const ctx = { componentIds: new Set(), categorySlugs: new Set(), skillSlugs: new Set() };
  const draft = { ...VALID, status: 'unpublished' };
  delete draft.version;
  const check = validateRegistryExtension(draft, ctx);
  assert.ok(check.ok, check.errors.join('; '));
});

test('schema: remote-mcp extension type accepted; metadataLocked/deletedAt validated', () => {
  const ctx = { componentIds: new Set(), categorySlugs: new Set(), skillSlugs: new Set() };
  const remote = { ...VALID, extensionType: 'remote-mcp' };
  assert.ok(validateRegistryExtension(remote, ctx).ok);
  const locked = { ...VALID, metadataLocked: true };
  assert.ok(validateRegistryExtension(locked, ctx).ok);
  const badLock = { ...VALID, metadataLocked: 'yes' };
  assert.equal(validateRegistryExtension(badLock, ctx).ok, false);
  const deleted = { ...VALID, deletedAt: '2025-01-01T00:00:00Z' };
  assert.ok(validateRegistryExtension(deleted, ctx).ok);
  const badDeleted = { ...VALID, deletedAt: 'not-a-date' };
  assert.equal(validateRegistryExtension(badDeleted, ctx).ok, false);
});

test('schema: non-OTA package block validates format rules', () => {
  const ctx = { componentIds: new Set(), categorySlugs: new Set(), skillSlugs: new Set() };
  const ok = {
    ...VALID,
    package: {
      url: 'https://github.com/faiqyr/other-repo/releases/download/v1.0.0/bundle.zip',
      sha256: 'b'.repeat(64), sizeBytes: 1234, format: 'zip',
    },
  };
  assert.ok(validateRegistryExtension(ok, ctx).ok);
  const badSha = { ...ok, package: { ...ok.package, sha256: 'xyz' } };
  assert.equal(validateRegistryExtension(badSha, ctx).ok, false);
  const badUrl = { ...ok, package: { ...ok.package, url: 'https://evil.example.com/x.zip' } };
  assert.equal(validateRegistryExtension(badUrl, ctx).ok, false);
});

/* ── 5. skill parsing ── */

test('skills: SKILL.md frontmatter parses with required fields', () => {
  const p = path.join(ROOT, 'skills', 'thesis-abstract-reviewer', 'SKILL.md');
  const { frontmatter } = parseSkillMarkdown(fs.readFileSync(p, 'utf8'));
  assert.equal(frontmatter.name, 'thesis-abstract-reviewer');
  assert.equal(frontmatter.commandSlug, 'thesis-abstract-reviewer');
  assert.match(frontmatter.version, /^\d+\.\d+\.\d+/);
  assert.ok(frontmatter.description.length > 10);
});
