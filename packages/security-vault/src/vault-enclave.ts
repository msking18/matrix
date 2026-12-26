/**
 * @fileoverview Zero-trust cryptographic enclave for API key encryption at rest
 * and ephemeral non-pooled Buffer decryption in memory (Layer 1 & Layer 2).
 *
 * Security invariants:
 * - Master key is derived via HKDF-SHA256 from caller-supplied secret or OS machine entropy.
 * - All secrets at rest use AES-256-GCM with a fresh 12-byte IV and 16-byte auth tag.
 * - Decrypted plaintext exists only inside `Buffer.allocUnsafeSlow` during `withEphemeralSecret`
 *   and is unconditionally zero-filled in a `finally` block.
 */

import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { arch, hostname, platform, userInfo } from 'node:os';

const ENVELOPE_VERSION = 1;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEADER_BYTES = 1 + IV_BYTES + AUTH_TAG_BYTES;
const HKDF_INFO = 'matrix.security-vault.aes256gcm.v1';
const DEFAULT_SALT = 'matrix.security-vault.salt.v1';

/**
 * Cryptographic enclave managing AES-256-GCM sealing and ephemeral unsealing
 * of provider API keys without retaining long-lived plaintext in JS strings.
 */
export class VaultEnclave {
  private readonly derivedKey: Buffer;
  private destroyed = false;

  /**
   * Creates a new `VaultEnclave` instance with a 32-byte HKDF-derived key.
   *
   * @param masterSecret Optional caller-provided master secret; falls back to OS machine entropy.
   * @param salt Optional domain-separation salt for key derivation.
   */
  constructor(masterSecret?: string | Uint8Array, salt?: string | Uint8Array) {
    const ikm = masterSecret !== undefined
      ? Buffer.from(masterSecret)
      : VaultEnclave.buildMachineEntropy();
    if (ikm.byteLength === 0) {
      throw new Error('VaultEnclave masterSecret cannot be empty');
    }

    const saltBuf = Buffer.from(salt ?? DEFAULT_SALT);
    try {
      const rawKey = hkdfSync('sha256', ikm, saltBuf, HKDF_INFO, KEY_BYTES);
      const rawView = Buffer.from(rawKey);
      try {
        this.derivedKey = Buffer.allocUnsafeSlow(KEY_BYTES);
        rawView.copy(this.derivedKey);
      } finally {
        rawView.fill(0);
      }
    } finally {
      ikm.fill(0);
      saltBuf.fill(0);
    }
  }

  private static buildMachineEntropy(): Buffer {
    const identity = [
      hostname(),
      userInfo().username,
      platform(),
      arch(),
    ].join('|');
    return Buffer.from(identity, 'utf8');
  }

  /**
   * Encrypts a plaintext API key using AES-256-GCM into a versioned binary envelope:
   * `[version(1) | iv(12) | authTag(16) | ciphertext(...)]`.
   * Temporary plaintext buffers are zeroed immediately after encryption.
   *
   * @param plaintextSecret Raw provider API key to seal.
   * @returns Sealed binary envelope suitable for SQLite BLOB storage.
   */
  encryptSecret(plaintextSecret: string): Uint8Array {
    if (plaintextSecret.length === 0) {
      throw new Error('Cannot encrypt an empty secret');
    }

    const byteLen = Buffer.byteLength(plaintextSecret, 'utf8');
    const plainBuf = Buffer.allocUnsafeSlow(byteLen);
    plainBuf.write(plaintextSecret, 'utf8');
    try {
      return this.encryptSecretBuffer(plainBuf);
    } finally {
      plainBuf.fill(0);
    }
  }

  /**
   * Encrypts raw secret bytes directly via AES-256-GCM without creating an
   * intermediate JS string, suitable for zero-copy vault migration.
   */
  encryptSecretBuffer(plainBuf: Uint8Array): Uint8Array {
    if (this.destroyed) {
      throw new Error('VaultEnclave has been destroyed');
    }
    if (plainBuf.byteLength === 0) {
      throw new Error('Cannot encrypt an empty secret');
    }

    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.derivedKey, iv, {
      authTagLength: AUTH_TAG_BYTES,
    });

    const encryptedHead = cipher.update(plainBuf);
    const encryptedTail = cipher.final();
    const authTag = cipher.getAuthTag();
    const totalLen = HEADER_BYTES + encryptedHead.length + encryptedTail.length;
    const envelope = new Uint8Array(totalLen);

    envelope[0] = ENVELOPE_VERSION;
    envelope.set(iv, 1);
    envelope.set(authTag, 1 + IV_BYTES);
    envelope.set(encryptedHead, HEADER_BYTES);
    envelope.set(encryptedTail, HEADER_BYTES + encryptedHead.length);
    return envelope;
  }

  private unsealToSlowBuffer(encryptedBlob: Uint8Array): Buffer {
    if (this.destroyed) {
      throw new Error('VaultEnclave has been destroyed');
    }
    if (encryptedBlob.byteLength <= HEADER_BYTES) {
      throw new Error('Encrypted secret envelope is truncated or invalid');
    }
    if (encryptedBlob[0] !== ENVELOPE_VERSION) {
      throw new Error(`Unsupported vault envelope version: ${String(encryptedBlob[0])}`);
    }

    const iv = encryptedBlob.subarray(1, 1 + IV_BYTES);
    const authTag = encryptedBlob.subarray(1 + IV_BYTES, HEADER_BYTES);
    const ciphertext = encryptedBlob.subarray(HEADER_BYTES);

    const decipher = createDecipheriv('aes-256-gcm', this.derivedKey, iv, {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAuthTag(authTag);

    let part1: Buffer | undefined;
    let part2: Buffer | undefined;
    try {
      part1 = decipher.update(ciphertext);
      part2 = decipher.final();
      const secretBuffer = Buffer.allocUnsafeSlow(part1.length + part2.length);
      part1.copy(secretBuffer, 0);
      part2.copy(secretBuffer, part1.length);
      return secretBuffer;
    } finally {
      part1?.fill(0);
      part2?.fill(0);
    }
  }

  /**
   * Temporarily decrypts a sealed envelope into a non-pooled `Buffer.allocUnsafeSlow`
   * buffer, executes `fn`, and unconditionally zeroes the buffer in `finally`.
   */
  async withEphemeralSecret<T>(
    encryptedBlob: Uint8Array,
    fn: (secretBuffer: Buffer) => Promise<T> | T,
  ): Promise<T> {
    const secretBuffer = this.unsealToSlowBuffer(encryptedBlob);
    try {
      return await fn(secretBuffer);
    } finally {
      secretBuffer.fill(0);
    }
  }

  /**
   * Synchronous counterpart to `withEphemeralSecret` for transactional migrations.
   */
  withEphemeralSecretSync<T>(
    encryptedBlob: Uint8Array,
    fn: (secretBuffer: Buffer) => T,
  ): T {
    const secretBuffer = this.unsealToSlowBuffer(encryptedBlob);
    try {
      return fn(secretBuffer);
    } finally {
      secretBuffer.fill(0);
    }
  }

  /**
   * Returns true if `encryptedBlob` decrypts cleanly under this enclave's key.
   */
  canDecryptSync(encryptedBlob: Uint8Array): boolean {
    try {
      return this.withEphemeralSecretSync(encryptedBlob, () => true);
    } catch {
      return false;
    }
  }

  /**
   * Constructs a v1 legacy enclave keyed by deterministic OS machine entropy
   * strictly for one-time migration into an OS Keychain-backed v2 enclave.
   */
  static createLegacyMachineEnclave(salt?: string | Uint8Array): VaultEnclave {
    return new VaultEnclave(VaultEnclave.buildMachineEntropy(), salt);
  }

  /**
   * Zeroes the enclave's derived master key in memory upon shutdown.
   */
  destroy(): void {
    this.destroyed = true;
    this.derivedKey.fill(0);
  }
}

/**
 * Extracts a safe, non-reversible display suffix hint (e.g., `...9f2a`)
 * for UI key identification without exposing secret material.
 *
 * @param plaintextSecret Raw provider API key.
 * @returns Masked 4-character suffix hint.
 */
export function extractKeyHint(plaintextSecret: string): string {
  const trimmed = plaintextSecret.trim();
  if (trimmed.length === 0) {
    return '...';
  }
  return `...${trimmed.slice(-4)}`;
}
