/**
 * Backup format: pure serialization helpers.
 *
 * This module knows the on-disk shape of an exported journal — a folder
 * containing a top-level `manifest.json` and one sub-folder per entry
 * with `entry.json`, `content.md`, and `images/` + `audio/` media files.
 *
 * All functions in this file are pure (no I/O, no native deps) so they
 * can be unit-tested in plain Node.
 *
 * See `services/exportImport.ts` for the actual file writing/reading.
 *
 * Format v2 adds:
 * - `complete` marker on the manifest (written last → crash-safe detection)
 * - per-media `sha256` + `byteLength` for restore verification
 * - timestamped snapshot folders (handled by the I/O layer)
 */

import { JournalEntry } from '@/types/journal';
import { buildEntryFolderName } from '@/utils/slugify';
import { formatDurationMs } from '@/utils/time';

/** Bump when the on-disk format changes in an incompatible way. */
export const BACKUP_FORMAT_VERSION = 2;

/**
 * Expected relative media path → integrity metadata supplied by the I/O
 * layer. SAF may choose a different extension from the MIME type, so `file`
 * records the actual provider-created relative path when it differs.
 */
export type MediaIntegrityMap = Record<
  string,
  { sha256: string; byteLength: number; file?: string }
>;

/** Top-level manifest.json schema. */
export interface BackupManifest {
  version: number;
  exportedAt: string;
  appVersion: string;
  /**
   * Written only after every entry folder and media file is on disk.
   * Import refuses incomplete snapshots (missing or false).
   */
  complete: boolean;
  entryCount: number;
  mediaCount: number;
  entries: Array<{
    id: string;
    folderName: string;
  }>;
}

/** entry.json schema (one per entry folder). */
export interface BackupEntry {
  id: string;
  title: string;
  isBookmarked: boolean;
  createdAt: string;
  updatedAt: string;
  blocks: BackupBlock[];
}

/** Single content block in entry.json. Media blocks reference local files. */
export type BackupBlock =
  | { type: 'text'; content: string }
  | {
      type: 'image';
      file: string;
      sha256: string;
      byteLength: number;
      width?: number;
      height?: number;
    }
  | {
      type: 'audio';
      file: string;
      sha256: string;
      byteLength: number;
      duration: number;
      waveform: number[];
    };

const SAFE_MEDIA_PATH = /^(images|audio)\/[A-Za-z0-9._-]+$/;

/** Build the top-level manifest.json for a list of entries. */
export function buildManifest(
  entries: readonly JournalEntry[],
  appVersion: string,
  options?: { mediaCount?: number; complete?: boolean; exportedAt?: string }
): BackupManifest {
  return {
    version: BACKUP_FORMAT_VERSION,
    exportedAt: options?.exportedAt ?? new Date().toISOString(),
    appVersion,
    complete: options?.complete ?? true,
    entryCount: entries.length,
    mediaCount: options?.mediaCount ?? countMediaBlocks(entries),
    entries: entries.map(e => ({
      id: e.id,
      folderName: buildEntryFolderName(e.title, e.createdAt, e.id),
    })),
  };
}

/**
 * Build the entry.json structure for a single entry.
 * Media blocks reference relative file paths within the entry folder
 * (e.g. `images/01.jpg`), not the original device URIs.
 *
 * When `integrity` is provided (export path), each media block includes
 * sha256 + byteLength. Parsers require these for format v2.
 */
export function buildEntryJson(
  entry: JournalEntry,
  integrity: MediaIntegrityMap = {}
): BackupEntry {
  let imageIndex = 0;
  let audioIndex = 0;

  const blocks: BackupBlock[] = entry.content.map(block => {
    if (block.type === 'text') {
      return { type: 'text', content: block.content };
    }
    if (block.type === 'image') {
      imageIndex += 1;
      const ext = extractExtension(block.content) || 'jpg';
      const expectedFile = `images/${pad(imageIndex)}.${ext}`;
      const meta = integrity[expectedFile] ?? { sha256: '', byteLength: 0 };
      return {
        type: 'image',
        file: meta.file ?? expectedFile,
        sha256: meta.sha256,
        byteLength: meta.byteLength,
        width: block.imageData?.width,
        height: block.imageData?.height,
      };
    }
    audioIndex += 1;
    const ext = extractExtension(block.content) || 'm4a';
    const expectedFile = `audio/${pad(audioIndex)}.${ext}`;
    const meta = integrity[expectedFile] ?? { sha256: '', byteLength: 0 };
    return {
      type: 'audio',
      file: meta.file ?? expectedFile,
      sha256: meta.sha256,
      byteLength: meta.byteLength,
      duration: block.audioData?.duration ?? 0,
      waveform: block.audioData?.waveform ?? [],
    };
  });

  return {
    id: entry.id,
    title: entry.title,
    isBookmarked: Boolean(entry.isBookmarked),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    blocks,
  };
}

/**
 * Build a human-readable `content.md` for an entry. Used for browsing
 * backups outside the app — does not round-trip back into the app
 * (entry.json is the source of truth on import).
 */
export function buildEntryMarkdown(
  entry: JournalEntry,
  integrity: MediaIntegrityMap = {}
): string {
  const lines: string[] = [];

  if (entry.title) {
    lines.push(`# ${entry.title}`);
  } else {
    lines.push(`# Untitled`);
  }
  lines.push('');
  lines.push(`_${entry.createdAt.slice(0, 10)}_`);
  if (entry.isBookmarked) {
    lines.push('');
    lines.push('⭐ Bookmarked');
  }
  lines.push('');

  let imageIndex = 0;
  let audioIndex = 0;

  for (const block of entry.content) {
    if (block.type === 'text' && block.content.trim()) {
      lines.push(block.content);
      lines.push('');
    } else if (block.type === 'image') {
      imageIndex += 1;
      const ext = extractExtension(block.content) || 'jpg';
      const expectedFile = `images/${pad(imageIndex)}.${ext}`;
      lines.push(`![image ${imageIndex}](${integrity[expectedFile]?.file ?? expectedFile})`);
      lines.push('');
    } else if (block.type === 'audio') {
      audioIndex += 1;
      const ext = extractExtension(block.content) || 'm4a';
      const dur = block.audioData?.duration ? formatDurationMs(block.audioData.duration) : '?';
      const expectedFile = `audio/${pad(audioIndex)}.${ext}`;
      lines.push(
        `🎙️ [Voice note (${dur})](${integrity[expectedFile]?.file ?? expectedFile})`
      );
      lines.push('');
    }
  }

  return lines.join('\n').trim() + '\n';
}

/**
 * Parse and validate a manifest.json string. Throws on invalid input
 * with a descriptive message; never returns a partially-valid manifest.
 *
 * Format v1 backups (pre-snapshot) are accepted for restore, but must
 * still have a valid version + entries list. Format v2 requires `complete: true`.
 */
export function parseManifest(jsonString: string): BackupManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonString);
  } catch {
    throw new Error('Invalid manifest: not valid JSON');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Invalid manifest: expected an object');
  }
  const obj = parsed as Record<string, unknown>;

  if (typeof obj.version !== 'number') {
    throw new Error('Invalid manifest: missing "version"');
  }
  if (obj.version > BACKUP_FORMAT_VERSION) {
    throw new Error(
      `Backup format v${obj.version} is newer than this app supports (v${BACKUP_FORMAT_VERSION})`
    );
  }
  if (!Array.isArray(obj.entries)) {
    throw new Error('Invalid manifest: "entries" must be an array');
  }

  // v2+ snapshots must be marked complete (written last as a crash marker).
  if (obj.version >= 2 && obj.complete !== true) {
    throw new Error(
      'Invalid manifest: snapshot is incomplete (missing complete:true). Re-export and try again.'
    );
  }

  const entries = obj.entries.map((e, i) => {
    if (typeof e !== 'object' || e === null) {
      throw new Error(`Invalid manifest: entry[${i}] is not an object`);
    }
    const entry = e as Record<string, unknown>;
    if (typeof entry.id !== 'string' || typeof entry.folderName !== 'string') {
      throw new Error(`Invalid manifest: entry[${i}] missing id or folderName`);
    }
    return { id: entry.id, folderName: entry.folderName };
  });

  return {
    version: obj.version,
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : '',
    appVersion: typeof obj.appVersion === 'string' ? obj.appVersion : '',
    complete: obj.complete === true,
    entryCount: typeof obj.entryCount === 'number' ? obj.entryCount : entries.length,
    mediaCount: typeof obj.mediaCount === 'number' ? obj.mediaCount : 0,
    entries,
  };
}

/**
 * Parse and validate an entry.json string. Throws on invalid input.
 * Media paths must be sandboxed to images/ or audio/ with a safe filename.
 */
export function parseEntryJson(
  jsonString: string,
  options: { requireIntegrity?: boolean } = {}
): BackupEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonString);
  } catch {
    throw new Error('Invalid entry.json: not valid JSON');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Invalid entry.json: expected an object');
  }
  const obj = parsed as Record<string, unknown>;

  if (typeof obj.id !== 'string') throw new Error('Invalid entry.json: missing id');
  if (!Array.isArray(obj.blocks)) throw new Error('Invalid entry.json: blocks must be an array');

  const blocks: BackupBlock[] = obj.blocks.map((b, i) => {
    if (typeof b !== 'object' || b === null) {
      throw new Error(`Invalid entry.json: block[${i}] not an object`);
    }
    const block = b as Record<string, unknown>;
    if (block.type === 'text' && typeof block.content === 'string') {
      return { type: 'text', content: block.content };
    }
    if (block.type === 'image' && typeof block.file === 'string') {
      assertSafeMediaPath(block.file, i);
      const integrity = parseMediaIntegrity(block, i, options.requireIntegrity === true);
      return {
        type: 'image',
        file: block.file,
        ...integrity,
        width: typeof block.width === 'number' ? block.width : undefined,
        height: typeof block.height === 'number' ? block.height : undefined,
      };
    }
    if (block.type === 'audio' && typeof block.file === 'string') {
      assertSafeMediaPath(block.file, i);
      const integrity = parseMediaIntegrity(block, i, options.requireIntegrity === true);
      return {
        type: 'audio',
        file: block.file,
        ...integrity,
        duration: typeof block.duration === 'number' ? block.duration : 0,
        waveform: Array.isArray(block.waveform) ? (block.waveform as number[]) : [],
      };
    }
    throw new Error(`Invalid entry.json: block[${i}] has unsupported type "${block.type}"`);
  });

  return {
    id: obj.id,
    title: typeof obj.title === 'string' ? obj.title : '',
    isBookmarked: Boolean(obj.isBookmarked),
    createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    blocks,
  };
}

// --- helpers ---

function assertSafeMediaPath(file: string, blockIndex: number): void {
  if (!SAFE_MEDIA_PATH.test(file)) {
    throw new Error(
      `Invalid entry.json: block[${blockIndex}] has unsafe media path "${file}"`
    );
  }
}

function parseMediaIntegrity(
  block: Record<string, unknown>,
  blockIndex: number,
  required: boolean
): { sha256: string; byteLength: number } {
  const sha256 = typeof block.sha256 === 'string' ? block.sha256 : '';
  const byteLength = typeof block.byteLength === 'number' ? block.byteLength : 0;

  if (required) {
    if (!/^[a-f0-9]{64}$/i.test(sha256)) {
      throw new Error(
        `Invalid entry.json: block[${blockIndex}] missing a valid SHA-256 checksum`
      );
    }
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
      throw new Error(
        `Invalid entry.json: block[${blockIndex}] missing a valid byteLength`
      );
    }
  }

  return { sha256, byteLength };
}

function countMediaBlocks(entries: readonly JournalEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    for (const block of entry.content) {
      if (block.type === 'image' || block.type === 'audio') count += 1;
    }
  }
  return count;
}

function pad(n: number): string {
  return n.toString().padStart(2, '0');
}

function extractExtension(uriOrPath: string): string | null {
  const match = uriOrPath.match(/\.([a-zA-Z0-9]+)(?:[?#]|$)/);
  return match ? match[1].toLowerCase() : null;
}

/** Exported for tests / callers that need the path regex. */
export function isSafeMediaPath(file: string): boolean {
  return SAFE_MEDIA_PATH.test(file);
}
