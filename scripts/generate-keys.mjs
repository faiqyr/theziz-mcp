#!/usr/bin/env node
/**
 * generate-keys.mjs
 *
 * Generates an Ed25519 keypair for signing dist/manifest.json:
 *   .keys/office-update-private.pem   â€” PRIVATE. Gitignored. Keep offline /
 *                                       outside the repo for releases.
 *   office-update-public.pem          â€” PUBLIC. Safe to embed in
 *                                       theziz-desktop for verification.
 *
 * Sign with:  node scripts/sign-manifest.mjs
 * Verify with: crypto.verify(null, rawManifestBytes, publicKeyPem, sigBuffer)
 *              (identical to `openssl pkeyutl -verify -rawin`)
 */
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEYS_DIR = join(ROOT, ".keys");
const PRIVATE_PATH = join(KEYS_DIR, "office-update-private.pem");
const PUBLIC_PATH = join(ROOT, "office-update-public.pem");

export function generateKeys({ force = false } = {}) {
  if (existsSync(PRIVATE_PATH) && !force) {
    console.log(`[keys] private key already exists at ${PRIVATE_PATH} (use --force to rotate)`);
    return { privatePath: PRIVATE_PATH, publicPath: PUBLIC_PATH, rotated: false };
  }

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const publicPem = publicKey.export({ type: "spki", format: "pem" });

  mkdirSync(KEYS_DIR, { recursive: true });
  writeFileSync(PRIVATE_PATH, privatePem, { mode: 0o600 });
  try {
    chmodSync(PRIVATE_PATH, 0o600);
  } catch {
    // chmod is a no-op on some Windows filesystems; .keys/ is gitignored anyway.
  }
  writeFileSync(PUBLIC_PATH, publicPem);

  console.log(`[keys] wrote private key -> ${PRIVATE_PATH}`);
  console.log(`[keys] wrote public key  -> ${PUBLIC_PATH} (commit this one)`);
  return { privatePath: PRIVATE_PATH, publicPath: PUBLIC_PATH, rotated: true };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  generateKeys({ force: process.argv.includes("--force") });
}
