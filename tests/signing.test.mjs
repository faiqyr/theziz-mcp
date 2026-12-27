import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  signManifest,
  verifyManifestSignature,
  loadPrivateKeyPem,
  loadPublicKeyPem,
} from "../scripts/sign-manifest.mjs";

function ephemeralKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }),
    publicPem: publicKey.export({ type: "spki", format: "pem" }),
  };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "theziz-sign-"));
  const manifestBytes = Buffer.from(
    JSON.stringify({ catalogTag: "t", generatedAt: new Date().toISOString(), components: [] }) + "\n",
    "utf8"
  );
  const manifestPath = join(dir, "manifest.json");
  const sigPath = join(dir, "manifest.sig");
  writeFileSync(manifestPath, manifestBytes);
  return { dir, manifestPath, sigPath, manifestBytes };
}

test("signManifest produces a raw Ed25519 signature verifiable over exact bytes", () => {
  const { privatePem, publicPem } = ephemeralKeys();
  const { dir, manifestPath, sigPath, manifestBytes } = fixture();
  try {
    const { signatureBytes } = signManifest({ manifestPath, sigPath, keyPem: privatePem });
    assert.equal(signatureBytes, 64); // raw Ed25519 signature size

    const sig = readFileSync(sigPath);
    assert.equal(sig.length, 64);

    // Exact-bytes verification, same as theziz-desktop will do.
    assert.equal(verify(null, manifestBytes, publicPem, sig), true);

    // Tampering with a single byte must fail.
    const tampered = Buffer.from(manifestBytes);
    tampered[10] ^= 0xff;
    assert.equal(verify(null, tampered, publicPem, sig), false);

    // Cross-check with an independent crypto.sign call.
    assert.deepEqual(sig, sign(null, manifestBytes, privatePem));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadPrivateKeyPem resolves OFFICE_UPDATE_PRIVATE_KEY as inline PEM", () => {
  const { privatePem } = ephemeralKeys();
  const pem = loadPrivateKeyPem({ OFFICE_UPDATE_PRIVATE_KEY: privatePem });
  assert.equal(pem.trim(), privatePem.trim());
});

test("loadPrivateKeyPem resolves OFFICE_UPDATE_PRIVATE_KEY as base64-encoded PEM", () => {
  const { privatePem } = ephemeralKeys();
  const b64 = Buffer.from(privatePem, "utf8").toString("base64");
  const pem = loadPrivateKeyPem({ OFFICE_UPDATE_PRIVATE_KEY: b64 });
  assert.equal(pem.trim(), privatePem.trim());
});

test("signManifest via env key (PEM and base64) round-trips through verifyManifestSignature", () => {
  const { privatePem, publicPem } = ephemeralKeys();
  const b64 = Buffer.from(privatePem, "utf8").toString("base64");

  for (const keyMaterial of [privatePem, b64]) {
    const { dir, manifestPath, sigPath } = fixture();
    try {
      // Simulate CI: only env vars are set; no .keys/ fallback involved.
      const env = { OFFICE_UPDATE_PRIVATE_KEY: keyMaterial };
      const pem = loadPrivateKeyPem(env);
      signManifest({ manifestPath, sigPath, keyPem: pem });
      const ok = verifyManifestSignature({ manifestPath, sigPath, publicKeyPem: publicPem });
      assert.equal(ok, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("verifyManifestSignature rejects tampered manifest and wrong key", () => {
  const { privatePem, publicPem } = ephemeralKeys();
  const { dir, manifestPath, sigPath, manifestBytes } = fixture();
  try {
    signManifest({ manifestPath, sigPath, keyPem: privatePem });
    assert.equal(
      verifyManifestSignature({ manifestPath, sigPath, publicKeyPem: publicPem }),
      true
    );

    // Tampered manifest -> verify must be false (or throw), never true.
    const tampered = Buffer.from(manifestBytes);
    tampered[5] ^= 0x01;
    writeFileSync(manifestPath, tampered);
    assert.equal(
      verifyManifestSignature({ manifestPath, sigPath, publicKeyPem: publicPem }),
      false
    );
    writeFileSync(manifestPath, manifestBytes); // restore

    // Wrong key -> verify must be false.
    const other = ephemeralKeys();
    assert.equal(
      verifyManifestSignature({ manifestPath, sigPath, publicKeyPem: other.publicPem }),
      false
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadPublicKeyPem accepts OFFICE_UPDATE_PUBLIC_KEY as PEM or base64", () => {
  const { publicPem } = ephemeralKeys();
  const b64 = Buffer.from(publicPem, "utf8").toString("base64");
  assert.equal(loadPublicKeyPem({ OFFICE_UPDATE_PUBLIC_KEY: publicPem }).trim(), publicPem.trim());
  assert.equal(loadPublicKeyPem({ OFFICE_UPDATE_PUBLIC_KEY: b64 }).trim(), publicPem.trim());
});

test("loadPrivateKeyPem rejects malformed OFFICE_UPDATE_PRIVATE_KEY", () => {
  assert.throws(
    () => loadPrivateKeyPem({ OFFICE_UPDATE_PRIVATE_KEY: "not-a-key!!!" }),
    /not valid PEM\/base64-PEM/
  );
});
