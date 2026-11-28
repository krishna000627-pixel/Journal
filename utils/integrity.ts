/**
 * Content-integrity helpers for backup verification.
 *
 * Pure enough to unit-test with a mocked digest function; production
 * uses expo-crypto SHA-256 over the base64 payload of each media file.
 */

import * as Crypto from 'expo-crypto';

/** SHA-256 hex digest of a UTF-8 / base64 string payload. */
export async function sha256Hex(payload: string): Promise<string> {
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, payload);
}

/**
 * Filesystem-safe snapshot folder name from an ISO timestamp.
 * Example: 2026-08-01T15-50-12Z
 */
export function buildSnapshotFolderName(date: Date = new Date()): string {
  return date
    .toISOString()
    .replace(/:/g, '-')
    .replace(/\.\d{3}Z$/, 'Z');
}

/** True when a folder name looks like one of our timestamped snapshots. */
export function isSnapshotFolderName(name: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/.test(name);
}
