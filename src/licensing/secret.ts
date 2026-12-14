import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { readFileSync } from 'fs';

const PREFIX = 'enc:v1:';
const KEY_FILE = '/run/secrets/evolution_license_key';
const AAD = Buffer.from('RuntimeConfig:api_key', 'utf8');

function loadKey(): Buffer {
  const path = process.env.EVOLUTION_LICENSE_ENCRYPTION_KEY_FILE || KEY_FILE;
  let hex: string;
  try {
    hex = readFileSync(path, 'utf8').trim();
  } catch {
    throw new Error(`License encryption key file is unavailable: ${path}`);
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('License encryption key file must contain exactly 32 bytes encoded as 64 hex characters');
  }
  return Buffer.from(hex, 'hex');
}

export function assertLicenseEncryptionKeyAvailable(): void {
  loadKey();
}

export function isEncryptedLicenseKey(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function encryptLicenseKey(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', loadKey(), iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const encodedParts = [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString('base64url'));
  return PREFIX + encodedParts.join(':');
}

export function decryptLicenseKey(value: string): string {
  if (!isEncryptedLicenseKey(value)) {
    throw new Error('License key is not encrypted');
  }
  const parts = value.slice(PREFIX.length).split(':');
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) {
    throw new Error('Encrypted license key has an invalid format');
  }
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, 'base64url'));
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error('Encrypted license key has an invalid format');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', loadKey(), iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('License decryption failed; check the encryption key file');
  }
}
