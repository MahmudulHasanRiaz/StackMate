/**
 * Optional backup-file password encryption (Boss decision 2026-12-08:
 * yes, optional, default off, UI strongly suggests it).
 *
 * Format: one JSON header line, then AES-256-GCM ciphertext bytes:
 *   { format:"stackmate-backup-encrypted", version:1,
 *     kdf:"PBKDF2-SHA256", iterations:210000,
 *     salt:"<base64 16B>", iv:"<base64 12B>" }\n<ciphertext>
 * The plaintext is the complete NDJSON backup file. A forgotten
 * password makes the backup unrestorable — that is why encryption
 * is opt-in and the UI warns about it.
 */
import { AppError } from "../../shared/errors.ts";

export const ENCRYPTED_BACKUP_FORMAT = "stackmate-backup-encrypted";
const PBKDF2_ITERATIONS = 210_000;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deriveKey(
  password: string,
  salt: Uint8Array,
  iterations: number
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export function isEncryptedBackup(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.slice(0, 128));
  return head.includes(ENCRYPTED_BACKUP_FORMAT);
}

export async function encryptBackupBytes(
  plaintext: Uint8Array,
  password: string
): Promise<Uint8Array> {
  if (!password) {
    throw new AppError(
      "VALIDATION_ERROR",
      "A backup password is required when encryption is enabled.",
      422
    );
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, PBKDF2_ITERATIONS);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      plaintext as BufferSource
    )
  );
  const header = new TextEncoder().encode(
    JSON.stringify({
      format: ENCRYPTED_BACKUP_FORMAT,
      version: 1,
      kdf: "PBKDF2-SHA256",
      iterations: PBKDF2_ITERATIONS,
      salt: toBase64(salt),
      iv: toBase64(iv),
    }) + "\n"
  );
  const out = new Uint8Array(header.length + ciphertext.length);
  out.set(header, 0);
  out.set(ciphertext, header.length);
  return out;
}

/**
 * Decrypt if the file is encrypted; pass plain files through.
 * Wrong/missing password → clear 422, database untouched.
 */
export async function decryptBackupBytes(
  bytes: Uint8Array,
  password: string | null | undefined
): Promise<Uint8Array> {
  if (!isEncryptedBackup(bytes)) return bytes;
  if (!password) {
    throw new AppError(
      "VALIDATION_ERROR",
      "This backup is password-encrypted. Enter the backup password to restore it.",
      422
    );
  }
  const newline = bytes.indexOf(0x0a);
  if (newline < 0) {
    throw new AppError("VALIDATION_ERROR", "Encrypted backup file is corrupt.", 422);
  }
  let header: {
    format: string;
    version: number;
    iterations: number;
    salt: string;
    iv: string;
  };
  try {
    header = JSON.parse(new TextDecoder().decode(bytes.slice(0, newline)));
  } catch {
    throw new AppError("VALIDATION_ERROR", "Encrypted backup file is corrupt.", 422);
  }
  if (header.format !== ENCRYPTED_BACKUP_FORMAT || header.version !== 1) {
    throw new AppError(
      "VALIDATION_ERROR",
      "Unsupported encrypted backup format version.",
      422
    );
  }
  try {
    const key = await deriveKey(
      password,
      fromBase64(header.salt),
      header.iterations || PBKDF2_ITERATIONS
    );
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(header.iv) as BufferSource },
      key,
      bytes.slice(newline + 1) as BufferSource
    );
    return new Uint8Array(plaintext);
  } catch {
    throw new AppError(
      "VALIDATION_ERROR",
      "Could not decrypt the backup — wrong password or corrupt file. Database untouched.",
      422
    );
  }
}
