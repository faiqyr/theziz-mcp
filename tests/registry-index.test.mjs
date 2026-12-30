import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildRegistryIndex,
  loadComponents,
  loadCategories,
  loadPluginManifests,
  loadSkills,
  parseSkillMarkdown,
} from '../scripts/registry-core.mjs';
import {
  validateRegistryExtension,
  validateRegistryIndex,
} from '../schemas/validate.mjs';
import { validateRegistry } from '../scripts/validate-registry.mjs';
import { ensurePluginManifests, stubForComponent } from '../scripts/sync-registry-index.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/* â”€â”€ 1. repo state: real manifests all validate â”€â”€ */

test('registry: every component.json has a plugin.json (1:1 parity)', () => {
  const components = loadComponents();
  const manifests = loadPluginManifests();
  const componentIds = new Set(components.keys());
  const bound = new Set(manifests.map((m) => m.data.componentId).filter(Boolean));
  for (const id of componentIds) {
    assert.ok(bound.has(id), `missing plugin.json bound to componentId ${id}`);
  }
  assert.ok(manifests.length >= componentIds.size);
});

test('registry: every committed plugin.json validates', () => {
  const components = loadComponents();
  const categories = loadCategories();
  const skills = new Set(loadSkills().keys());
  const manifests = loadPluginManifests();
  const ctx = {
    componentIds: new Set(components.keys()),
    categorySlugs: new Set(categories.keys()),
    skillSlugs: skills,
    registryIds: new Set([...manifests.map((m) => m.data?.id ?? m.data?.legacyId).filter(Boolean), ...skills]),
  };
  for (const { file, data } of manifests) {
    const check = validateRegistryExtension(data, ctx);
    assert.ok(check.ok, `${file}: ${check.errors.join('; ')}`);
  }
});

test('registry: office.* plugins bind to real component.json ids', () => {
  const components = loadComponents();
  const manifests = loadPluginManifests();
  for (const id of ['office.word', 'office.excel', 'office.powerpoint']) {
    assert.ok(components.has(id), `missing component.json for ${id}`);
    const m = manifests.find((x) => x.data.componentId === id || x.data.id === id || x.data.legacyId === id);
    assert.ok(m, `missing plugin.json for ${id}`);
    assert.equal(m.data.componentId, id);
    assert.ok(['draft', 'published', 'unpublished', 'archived'].includes(m.data.status), `${id} bad status`);
    assert.equal(m.data.distributionPolicy, 'available');
    assert.equal(m.data.trustTier, 'verified');
  }
});

test('registry: no placeholder seeds remain', () => {
  const ids = new Set(loadPluginManifests().map((m) => m.data?.id ?? m.data?.legacyId));
  for (const gone of ['arxiv', 'zotero', 'github', 'canva', 'custom-remote-mcp', 'office.pdf', 'perplexity', 'deep-research', 'github-connector', 'research-assistant', 'figma-assistant']) {
    assert.ok(!ids.has(gone), `${gone} should not exist`);
  }
});

/* â”€â”€ 2. index generation â”€â”€ */

test('index: contains exactly the published packages + real skills', () => {
  const { index } = buildRegistryIndex();
  const ids = index.items.map((i) => i.id).sort();
  const components = loadComponents();
  const skills = loadSkills();
  // Expected = published extension manifests + skills/ packages not already
  // covered by a manifest. Publication state is admin-managed, so derive it.
  const manifests = loadPluginManifests();
  const extIds = new Set(manifests.map((m) => m.data?.id ?? m.data?.legacyId).filter(Boolean));
  const publishedExt = manifests
    .filter((m) => m.data?.status === 'published' && !m.data?.deletedAt)
    .map((m) => m.data.id ?? m.data.legacyId);
  const coveredSkills = extIds;
  const expected = [
    ...publishedExt,
    ...[...skills.keys()].filter((s) => !coveredSkills.has(s) && !extIds.has(s)),
  ].sort();
  // Every published componentId-bound manifest must appear; components whose
  // manifest is unpublished are legitimately absent from the public index.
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
  assert.deepEqual(word.category, { slug: 'office', name: 'Office & Dokumen' });
  const slugs = index.categories.map((c) => c.slug).sort();
  assert.deepEqual(slugs, [
    'academic-writing', 'data-code', 'design-media', 'office', 'productivity', 'research',
  ]);
});

test('index: distributionMode derived for every published item', () => {
  const { index } = buildRegistryIndex();
  for (const it of index.items) {
    assert.ok(it.distributionMode, `${it.id} missing distributionMode`);
  }
  assert.equal(index.items.find((i) => i.id === 'office.word').distributionMode, 'ota-component');
  assert.equal(index.items.find((i) => i.id === 'thesis-abstract-reviewer').distributionMode, 'skill-package');
});

test('index: generation is deterministic for a fixed timestamp', async () => {
  const { indexJson } = await import('../scripts/generate-registry-index.mjs');
  const fixed = new Date('2026-01-01T00:00:00.000Z');
  const a = JSON.stringify(indexJson({ now: fixed }).index);
  const b = JSON.stringify(indexJson({ now: fixed }).index);
  assert.equal(a, b);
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

/* â”€â”€ 3. sync:registry â”€â”€ */

test('sync: every component already registered (dry-run creates nothing)', () => {
  const parity = ensurePluginManifests({ dryRun: true });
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

/* â”€â”€ 4. schema edge cases â”€â”€ */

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

/* â”€â”€ 4b. distributionMode / connector / bundle / marketplace fields â”€â”€ */

const RICH_CTX = {
  componentIds: new Set(['office.word']),
  categorySlugs: new Set(['office', 'academic-writing', 'research']),
  skillSlugs: new Set(['thesis-abstract-reviewer']),
  registryIds: new Set(['office.word', 'thesis-abstract-reviewer', 'test-ext']),
};

test('schema: hybrid plugin bundle (connector + skills + marketplace) validates', () => {
  const hybrid = {
    ...VALID,
    distributionMode: 'github-package',
    hasConnector: true,
    hasSkills: true,
    skillPaths: ['skills/thesis-abstract-reviewer', 'skills/thesis-abstract-reviewer/SKILL.md'],
    components: ['office.word'],
    connection: {
      mode: 'remote-mcp',
      transport: 'streamable-http',
      endpoint: 'https://mcp.example.com/rpc',
      interactive: true,
    },
    auth: { method: 'oauth', scopes: ['read'], docsUrl: 'https://example.com/docs' },
    tagline: 'All-in-one thesis toolkit',
    longDescription: 'Bundles Word OTA component, a remote MCP connector, and review skills.',
    categories: ['office', 'academic-writing'],
    workflowTags: ['thesis', 'review'],
    tryPrompts: ['Review my abstract'],
    showcase: [{ caption: 'Demo', imageUrl: 'https://example.com/img.png' }],
    relatedIds: ['office.word', 'thesis-abstract-reviewer'],
    featuredRank: 1,
    links: { website: 'https://example.com', docs: 'https://example.com/docs', privacyPolicy: 'https://example.com/privacy' },
    security: { egressDomains: ['api.example.com'], scanStatus: 'passed' },
    compatibility: { minDesktopVersion: '1.0.0', platforms: ['win32'], arch: ['x64'], apiVersion: 1 },
    license: 'MIT',
    listedAt: '2026-01-01T00:00:00Z',
  };
  const check = validateRegistryExtension(hybrid, RICH_CTX);
  assert.ok(check.ok, check.errors.join('; '));
});

test('schema: explicit distributionMode values all accepted', () => {
  for (const m of ['builtin', 'ota-component', 'github-package', 'remote-mcp', 'skill-package']) {
    const check = validateRegistryExtension({ ...VALID, distributionMode: m }, RICH_CTX);
    assert.ok(check.ok, `${m}: ${check.errors.join('; ')}`);
  }
  assert.equal(validateRegistryExtension({ ...VALID, distributionMode: 'sideways' }, RICH_CTX).ok, false);
});

test('schema: connection endpoint rules (https, no private hosts unless dev)', () => {
  const base = { ...VALID, extensionType: 'remote-mcp' };
  const good = { ...base, connection: { mode: 'remote-mcp', endpoint: 'https://mcp.example.com/rpc' } };
  assert.ok(validateRegistryExtension(good, RICH_CTX).ok);
  // missing endpoint for remote-mcp
  assert.equal(validateRegistryExtension({ ...base, connection: { mode: 'remote-mcp' } }, RICH_CTX).ok, false);
  // http endpoint rejected
  const http = { ...base, connection: { mode: 'remote-mcp', endpoint: 'http://mcp.example.com/rpc' } };
  assert.equal(validateRegistryExtension(http, RICH_CTX).ok, false);
  // private IP rejected for remote-mcp
  const priv = { ...base, connection: { mode: 'remote-mcp', endpoint: 'https://192.168.1.10/rpc' } };
  assert.equal(validateRegistryExtension(priv, RICH_CTX).ok, false);
  const local = { ...base, connection: { mode: 'remote-mcp', endpoint: 'https://localhost:8080/rpc' } };
  assert.equal(validateRegistryExtension(local, RICH_CTX).ok, false);
  // ...but allowed with explicit dev flag
  const dev = { ...base, connection: { mode: 'remote-mcp', endpoint: 'http://localhost:8080/rpc', dev: true } };
  assert.ok(validateRegistryExtension(dev, RICH_CTX).ok, JSON.stringify(validateRegistryExtension(dev, RICH_CTX).errors));
  // javascript:/data: schemes always rejected
  const js = { ...base, connection: { mode: 'remote-mcp', endpoint: 'javascript:alert(1)' } };
  assert.equal(validateRegistryExtension(js, RICH_CTX).ok, false);
  // local-mcp may omit endpoint (stdio command instead)
  const lm = { ...VALID, connection: { mode: 'local-mcp', transport: 'stdio' } };
  assert.ok(validateRegistryExtension(lm, RICH_CTX).ok);
});

test('schema: skillPaths rejects traversal and unknown skills', () => {
  const ok = { ...VALID, hasSkills: true, skillPaths: ['skills/thesis-abstract-reviewer'] };
  assert.ok(validateRegistryExtension(ok, RICH_CTX).ok);
  for (const bad of [
    'skills/../etc/passwd',
    'skills/thesis-abstract-reviewer/../../x',
    '/abs/path',
    'skills/NOPE',
    'other-dir/x',
  ]) {
    const res = validateRegistryExtension({ ...VALID, skillPaths: [bad] }, RICH_CTX);
    assert.equal(res.ok, false, `should reject ${bad}`);
  }
});

test('schema: relatedIds must resolve and links must be safe URLs', () => {
  const badRel = { ...VALID, relatedIds: ['does-not-exist'] };
  assert.equal(validateRegistryExtension(badRel, RICH_CTX).ok, false);
  const selfRel = { ...VALID, relatedIds: ['test-ext'] };
  assert.equal(validateRegistryExtension(selfRel, RICH_CTX).ok, false);
  const okRel = { ...VALID, relatedIds: ['office.word', 'thesis-abstract-reviewer'] };
  assert.ok(validateRegistryExtension(okRel, RICH_CTX).ok);
  const jsLink = { ...VALID, links: { website: 'javascript:alert(1)' } };
  assert.equal(validateRegistryExtension(jsLink, RICH_CTX).ok, false);
  const dataLink = { ...VALID, links: { docs: 'data:text/html,x' } };
  assert.equal(validateRegistryExtension(dataLink, RICH_CTX).ok, false);
  const okLinks = { ...VALID, links: { website: 'https://example.com', privacyPolicy: 'https://example.com/p' } };
  assert.ok(validateRegistryExtension(okLinks, RICH_CTX).ok);
});

test('schema: marketplace field shapes enforced', () => {
  assert.equal(validateRegistryExtension({ ...VALID, categories: ['nope'] }, RICH_CTX).ok, false);
  assert.equal(validateRegistryExtension({ ...VALID, showcase: [{ imageUrl: 'http://insecure.example.com/x.png' }] }, RICH_CTX).ok, false);
  assert.equal(validateRegistryExtension({ ...VALID, featuredRank: -1 }, RICH_CTX).ok, false);
  assert.equal(validateRegistryExtension({ ...VALID, listedAt: 'not-a-date' }, RICH_CTX).ok, false);
  assert.equal(validateRegistryExtension({ ...VALID, security: { scanStatus: 'bogus' } }, RICH_CTX).ok, false);
  const ok = {
    ...VALID,
    categories: ['office'],
    showcase: [{ caption: 'c', imageUrl: 'https://example.com/x.png' }],
    featuredRank: 0,
    listedAt: '2026-01-01T00:00:00Z',
    security: { egressDomains: ['api.example.com'], scanStatus: 'passed' },
    compatibility: { minDesktopVersion: '1.0.0', platforms: ['win32'], apiVersion: 1 },
  };
  const res = validateRegistryExtension(ok, RICH_CTX);
  assert.ok(res.ok, res.errors.join('; '));
});

test('schema: auth oauth/provider-defined + scopes accepted', () => {
  const a = { ...VALID, auth: { method: 'provider-defined', scopes: ['files.read'] } };
  assert.ok(validateRegistryExtension(a, RICH_CTX).ok);
  const b = { ...VALID, auth: { method: 'oauth', scopes: 'not-array' } };
  assert.equal(validateRegistryExtension(b, RICH_CTX).ok, false);
});

/* â”€â”€ 5. skill parsing â”€â”€ */

test('skills: SKILL.md frontmatter parses with required fields', () => {
  const p = path.join(ROOT, 'internal_plugins', 'thesis-abstract-reviewer', 'skills', 'thesis-abstract-reviewer', 'SKILL.md');
  const { frontmatter } = parseSkillMarkdown(fs.readFileSync(p, 'utf8'));
  assert.equal(frontmatter.name, 'thesis-abstract-reviewer');
  assert.equal(frontmatter.commandSlug, 'thesis-abstract-reviewer');
  assert.match(frontmatter.version, /^\d+\.\d+\.\d+/);
  assert.ok(frontmatter.description.length > 10);
});
