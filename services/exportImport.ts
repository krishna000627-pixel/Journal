/**
 * Backup export/import using Android's Storage Access Framework (SAF).
 *
 * Export writes an *immutable timestamped snapshot* under AppleJournal/:
 *
 *   AppleJournal/
 *     2026-08-01T15-50-12Z/
 *       manifest.json          ← written LAST (complete:true crash marker)
 *       <entry-folder>/
 *         entry.json           ← includes sha256 + byteLength per media file
 *         content.md
 *         images/01.jpg
 *         audio/01.m4a
 *
 * Re-exporting never mutates a previous snapshot, so duplicate
 * `manifest (1).json` files no longer accumulate.
 *
 * Import is all-or-nothing for the selected snapshot: every media file
 * referenced by entry.json must exist and match its checksum before any
 * entries are merged into local storage.
 *
 * iOS is not supported in V1 — Android SAF has no iOS equivalent.
 * Pure data-shape logic lives in services/backup.ts.
 */

import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { StorageAccessFramework, EncodingType } from 'expo-file-system/legacy';
import {
  buildManifest,
  buildEntryJson,
  buildEntryMarkdown,
  parseManifest,
  parseEntryJson,
  MediaIntegrityMap,
} from './backup';
import { getEntries, mergeEntries } from './storage';
import { deleteMediaFile } from './media';
import { JournalEntry, ContentBlock } from '@/types/journal';
import { generateId } from '@/utils/id';
import { buildEntryFolderName } from '@/utils/slugify';
import { buildSnapshotFolderName, isSnapshotFolderName, sha256Hex } from '@/utils/integrity';

/** Name of the top-level folder we create inside the user's chosen directory. */
const ROOT_FOLDER_NAME = 'AppleJournal';

/** App version embedded in manifest.json (informational; not used for migrations yet). */
const APP_VERSION = '1.0.0';

/** Result of an export attempt. */
export interface ExportResult {
  success: boolean;
  entryCount: number;
  mediaCount?: number;
  /** SAF URI of the snapshot folder we wrote to (when successful). */
  folderUri?: string;
  /** Snapshot folder name, e.g. 2026-08-01T15-50-12Z */
  snapshotName?: string;
  /** Human-readable error when success is false. */
  error?: string;
  /** True when the user cancelled the SAF directory picker. */
  cancelled?: boolean;
}

/** Result of an import attempt. */
export interface ImportResult {
  success: boolean;
  restoredCount: number;
  skippedCount: number;
  error?: string;
  cancelled?: boolean;
}

/**
 * Lets the user pick a directory and writes a full backup snapshot into it.
 * Returns counts and any error in a structured result (never throws).
 */
export async function exportEntriesToFolder(): Promise<ExportResult> {
  if (Platform.OS !== 'android') {
    return {
      success: false,
      entryCount: 0,
      error: 'Folder export is currently Android-only.',
    };
  }

  const perm = await StorageAccessFramework.requestDirectoryPermissionsAsync();
  if (!perm.granted) {
    return { success: false, entryCount: 0, cancelled: true, error: 'No folder selected.' };
  }

  try {
    const entries = await getEntries();
    const rootUri = await ensureAppleJournalRoot(perm.directoryUri);
    const snapshotName = buildSnapshotFolderName();
    const snapshotUri = await StorageAccessFramework.makeDirectoryAsync(rootUri, snapshotName);

    let mediaCount = 0;

    // Write all entry folders first. Manifest is written LAST as the
    // completion marker — a crash mid-loop leaves an incomplete snapshot
    // that import will refuse.
    for (const entry of entries) {
      const folderName = buildEntryFolderName(entry.title, entry.createdAt, entry.id);
      const entryFolderUri = await StorageAccessFramework.makeDirectoryAsync(
        snapshotUri,
        folderName
      );

      const { integrity, writtenMedia } = await writeEntryMedia(entryFolderUri, entry);
      mediaCount += writtenMedia;

      await writeJson(entryFolderUri, 'entry', buildEntryJson(entry, integrity));

      const mdUri = await StorageAccessFramework.createFileAsync(
        entryFolderUri,
        'content',
        'text/markdown'
      );
      await StorageAccessFramework.writeAsStringAsync(
        mdUri,
        buildEntryMarkdown(entry, integrity)
      );
    }

    // Completion marker — import requires complete:true for format v2.
    const manifest = buildManifest(entries, APP_VERSION, {
      mediaCount,
      complete: true,
    });
    await writeJson(snapshotUri, 'manifest', manifest);

    return {
      success: true,
      entryCount: entries.length,
      mediaCount,
      folderUri: snapshotUri,
      snapshotName,
    };
  } catch (error) {
    console.error('Export failed:', error);
    return {
      success: false,
      entryCount: 0,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

/**
 * Lets the user pick an AppleJournal root or a specific snapshot folder
 * and merges its entries into the app. Entries whose IDs already exist
 * are skipped (no silent overwrites). Missing/corrupt media fails the
 * entire import before any merge.
 */
export async function importEntriesFromFolder(): Promise<ImportResult> {
  if (Platform.OS !== 'android') {
    return {
      success: false,
      restoredCount: 0,
      skippedCount: 0,
      error: 'Folder import is currently Android-only.',
    };
  }

  const perm = await StorageAccessFramework.requestDirectoryPermissionsAsync();
  if (!perm.granted) {
    return {
      success: false,
      restoredCount: 0,
      skippedCount: 0,
      cancelled: true,
      error: 'No folder selected.',
    };
  }

  // Staging URIs copied before merge — deleted if validation/merge fails.
  const stagedUris: string[] = [];

  try {
    const snapshotUri = await resolveSnapshotUri(perm.directoryUri);
    const rootContents = await StorageAccessFramework.readDirectoryAsync(snapshotUri);
    const manifestUri = findChildByName(rootContents, 'manifest.json');
    if (!manifestUri) {
      return {
        success: false,
        restoredCount: 0,
        skippedCount: 0,
        error:
          'No manifest.json found. Pick an AppleJournal snapshot folder (or the AppleJournal root).',
      };
    }

    const manifestText = await StorageAccessFramework.readAsStringAsync(manifestUri);
    const manifest = parseManifest(manifestText);

    const restored: JournalEntry[] = [];
    const failures: string[] = [];
    const existingIds = new Set((await getEntries()).map(entry => entry.id));
    const seenManifestIds = new Set<string>();
    let preSkipped = 0;

    for (const entryRef of manifest.entries) {
      // Do not copy media for entries that mergeEntries would skip. Without
      // this guard, restoring the same snapshot repeatedly leaked a fresh
      // private-media copy for every already-existing entry.
      if (existingIds.has(entryRef.id) || seenManifestIds.has(entryRef.id)) {
        preSkipped += 1;
        continue;
      }
      seenManifestIds.add(entryRef.id);

      const entryFolderUri = findChildByName(rootContents, entryRef.folderName);
      if (!entryFolderUri) {
        failures.push(`Missing entry folder: ${entryRef.folderName}`);
        continue;
      }

      try {
        const restoredEntry = await readEntryFolder(
          entryFolderUri,
          entryRef.id,
          stagedUris,
          manifest.version >= 2
        );
        restored.push(restoredEntry);
      } catch (error) {
        failures.push(
          error instanceof Error ? error.message : `Failed to read ${entryRef.folderName}`
        );
      }
    }

    if (failures.length > 0) {
      await cleanupStaged(stagedUris);
      return {
        success: false,
        restoredCount: 0,
        skippedCount: 0,
        error: `Restore aborted — backup incomplete or corrupt:\n${failures.slice(0, 5).join('\n')}`,
      };
    }

    if (restored.length + preSkipped !== manifest.entries.length) {
      await cleanupStaged(stagedUris);
      return {
        success: false,
        restoredCount: 0,
        skippedCount: 0,
        error: 'Restore aborted — entry count did not match the manifest.',
      };
    }

    const { added, skipped } = await mergeEntries(restored);

    return {
      success: true,
      restoredCount: added,
      skippedCount: preSkipped + skipped,
    };
  } catch (error) {
    await cleanupStaged(stagedUris);
    console.error('Import failed:', error);
    return {
      success: false,
      restoredCount: 0,
      skippedCount: 0,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

// --- internal helpers ---

/**
 * Ensure we have an AppleJournal/ root. If the user already picked
 * AppleJournal itself, reuse it; otherwise create/find the child folder.
 */
async function ensureAppleJournalRoot(pickedUri: string): Promise<string> {
  const pickedName = nameFromSafUri(pickedUri);
  if (pickedName.toLowerCase() === ROOT_FOLDER_NAME.toLowerCase()) {
    return pickedUri;
  }

  const children = await StorageAccessFramework.readDirectoryAsync(pickedUri);
  const existing = findChildByName(children, ROOT_FOLDER_NAME);
  if (existing) return existing;

  return StorageAccessFramework.makeDirectoryAsync(pickedUri, ROOT_FOLDER_NAME);
}

/**
 * Resolve the snapshot folder to import from.
 * Accepts either a snapshot folder (contains manifest.json) or an
 * AppleJournal root (picks the latest snapshot with a valid complete manifest).
 */
async function resolveSnapshotUri(pickedUri: string): Promise<string> {
  const contents = await StorageAccessFramework.readDirectoryAsync(pickedUri);
  if (findChildByName(contents, 'manifest.json')) {
    return pickedUri;
  }

  // Maybe the user picked the parent of AppleJournal.
  const appleJournal = findChildByName(contents, ROOT_FOLDER_NAME);
  const searchRoot = appleJournal ?? pickedUri;
  const rootContents = appleJournal
    ? await StorageAccessFramework.readDirectoryAsync(appleJournal)
    : contents;

  if (findChildByName(rootContents, 'manifest.json')) {
    // Legacy flat AppleJournal/ with manifest at root (format v1).
    return searchRoot;
  }

  const snapshotUris = rootContents
    .filter(uri => isSnapshotFolderName(nameFromSafUri(uri)))
    .sort((a, b) => nameFromSafUri(b).localeCompare(nameFromSafUri(a)));

  for (const uri of snapshotUris) {
    try {
      const snapContents = await StorageAccessFramework.readDirectoryAsync(uri);
      const manifestUri = findChildByName(snapContents, 'manifest.json');
      if (!manifestUri) continue;
      const text = await StorageAccessFramework.readAsStringAsync(manifestUri);
      const manifest = parseManifest(text);
      if (manifest.complete || manifest.version < 2) {
        return uri;
      }
    } catch {
      // try next snapshot
    }
  }

  throw new Error(
    'No complete backup snapshot found. Export a new backup, then pick the AppleJournal folder.'
  );
}

async function writeJson(parentUri: string, baseName: string, data: unknown): Promise<void> {
  const serialized = JSON.stringify(data, null, 2);
  const fileUri = await StorageAccessFramework.createFileAsync(
    parentUri,
    baseName,
    'application/json'
  );
  await StorageAccessFramework.writeAsStringAsync(fileUri, serialized);

  // A fulfilled SAF write does not prove that the provider persisted the
  // complete payload. Re-read before treating the snapshot as successful.
  const written = await StorageAccessFramework.readAsStringAsync(fileUri);
  if (written !== serialized) {
    throw new Error(`Backup verification failed after writing ${baseName}.json`);
  }
}

async function writeEntryMedia(
  entryFolderUri: string,
  entry: JournalEntry
): Promise<{ integrity: MediaIntegrityMap; writtenMedia: number }> {
  const integrity: MediaIntegrityMap = {};
  let writtenMedia = 0;

  const imageBlocks = entry.content.filter(b => b.type === 'image');
  const audioBlocks = entry.content.filter(b => b.type === 'audio');

  if (imageBlocks.length > 0) {
    const dir = await StorageAccessFramework.makeDirectoryAsync(entryFolderUri, 'images');
    for (let i = 0; i < imageBlocks.length; i++) {
      const block = imageBlocks[i];
      const ext = extensionFromUri(block.content, 'jpg');
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      const relative = `images/${padIndex(i + 1)}.${ext}`;
      const written = await copyLocalToSaf(block.content, dir, padIndex(i + 1), mime);
      integrity[relative] = {
        ...written,
        file: `images/${written.fileName}`,
      };
      writtenMedia += 1;
    }
  }

  if (audioBlocks.length > 0) {
    const dir = await StorageAccessFramework.makeDirectoryAsync(entryFolderUri, 'audio');
    for (let i = 0; i < audioBlocks.length; i++) {
      const block = audioBlocks[i];
      const ext = extensionFromUri(block.content, 'm4a');
      const mime = ext === 'mp3' ? 'audio/mpeg' : 'audio/mp4';
      const relative = `audio/${padIndex(i + 1)}.${ext}`;
      const written = await copyLocalToSaf(block.content, dir, padIndex(i + 1), mime);
      integrity[relative] = {
        ...written,
        file: `audio/${written.fileName}`,
      };
      writtenMedia += 1;
    }
  }

  return { integrity, writtenMedia };
}

/**
 * Copy a local media file into SAF and return its integrity metadata.
 * Verifies the source exists before reading.
 */
async function copyLocalToSaf(
  sourceUri: string,
  dirUri: string,
  baseName: string,
  mime: string
): Promise<{ sha256: string; byteLength: number; fileName: string }> {
  const mediaRoot = `${FileSystem.documentDirectory}media/`;
  if (!sourceUri.startsWith(mediaRoot)) {
    throw new Error(`Refusing to export media outside app media directory: ${sourceUri}`);
  }

  const info = await FileSystem.getInfoAsync(sourceUri);
  if (!info.exists) {
    throw new Error(`Media file missing on device: ${sourceUri}`);
  }

  const data = await FileSystem.readAsStringAsync(sourceUri, { encoding: EncodingType.Base64 });
  const normalizedData = normalizeBase64(data);
  const sha256 = await sha256Hex(normalizedData);
  const byteLength =
    typeof info.size === 'number' ? info.size : approximateBytesFromBase64(normalizedData);

  const fileUri = await StorageAccessFramework.createFileAsync(dirUri, baseName, mime);
  await StorageAccessFramework.writeAsStringAsync(fileUri, data, { encoding: EncodingType.Base64 });
  const fileName = nameFromSafUri(fileUri);
  if (!fileName) {
    throw new Error(`Backup provider returned an invalid URI for media file ${baseName}`);
  }

  const writtenData = normalizeBase64(
    await StorageAccessFramework.readAsStringAsync(fileUri, {
      encoding: EncodingType.Base64,
    })
  );
  if (
    (await sha256Hex(writtenData)) !== sha256 ||
    Math.abs(approximateBytesFromBase64(writtenData) - byteLength) > 3
  ) {
    throw new Error(`Backup verification failed after writing media file ${baseName}`);
  }

  return { sha256, byteLength, fileName };
}

/**
 * Read an entry folder back into a JournalEntry. Throws if entry.json
 * or any referenced media file is missing or fails checksum verification.
 */
async function readEntryFolder(
  folderUri: string,
  expectedId: string,
  stagedUris: string[],
  requireIntegrity: boolean
): Promise<JournalEntry> {
  const folderContents = await StorageAccessFramework.readDirectoryAsync(folderUri);
  const entryJsonUri = findChildByName(folderContents, 'entry.json');
  if (!entryJsonUri) {
    throw new Error(`Missing entry.json (expected id ${expectedId})`);
  }

  const entryJsonText = await StorageAccessFramework.readAsStringAsync(entryJsonUri);
  const entryData = parseEntryJson(entryJsonText, { requireIntegrity });
  if (entryData.id !== expectedId) {
    throw new Error(
      `Entry ID mismatch: manifest expected ${expectedId}, entry.json contains ${entryData.id}`
    );
  }

  const fileMap = new Map<string, string>();
  await collectMediaFiles(folderContents, 'images', fileMap);
  await collectMediaFiles(folderContents, 'audio', fileMap);

  const restoredBlocks: ContentBlock[] = [];

  for (const block of entryData.blocks) {
    if (block.type === 'text') {
      restoredBlocks.push({ id: generateId(), type: 'text', content: block.content });
      continue;
    }

    const safUri = fileMap.get(block.file);
    if (!safUri) {
      throw new Error(`Missing media file ${block.file} in entry ${entryData.id}`);
    }

    const localUri = await copySafToLocal(
      safUri,
      block.type === 'image' ? 'images' : 'audio',
      extensionFromName(block.file, block.type === 'image' ? 'jpg' : 'm4a'),
      block.sha256,
      block.byteLength
    );
    stagedUris.push(localUri);

    if (block.type === 'image') {
      restoredBlocks.push({
        id: generateId(),
        type: 'image',
        content: localUri,
        imageData: {
          id: generateId(),
          uri: localUri,
          width: block.width || 0,
          height: block.height || 0,
        },
      });
    } else {
      restoredBlocks.push({
        id: generateId(),
        type: 'audio',
        content: localUri,
        audioData: {
          id: generateId(),
          uri: localUri,
          duration: block.duration,
          waveform: block.waveform,
          createdAt: entryData.createdAt,
        },
      });
    }
  }

  return {
    id: entryData.id,
    title: entryData.title,
    isBookmarked: entryData.isBookmarked,
    createdAt: entryData.createdAt,
    updatedAt: entryData.updatedAt,
    content: restoredBlocks,
    previewText: restoredBlocks
      .filter(b => b.type === 'text')
      .map(b => b.content)
      .join(' ')
      .slice(0, 200),
    previewImages: restoredBlocks
      .filter(b => b.type === 'image')
      .map(b => b.content)
      .slice(0, 6),
    hasAudio: restoredBlocks.some(b => b.type === 'audio'),
  };
}

async function copySafToLocal(
  safUri: string,
  kind: 'images' | 'audio',
  ext: string,
  expectedSha256: string,
  expectedByteLength: number
): Promise<string> {
  const data = await StorageAccessFramework.readAsStringAsync(safUri, {
    encoding: EncodingType.Base64,
  });
  const normalizedData = normalizeBase64(data);
  const sha256 = await sha256Hex(normalizedData);

  if (expectedSha256 && sha256 !== expectedSha256) {
    throw new Error(`Checksum mismatch for imported media (${kind})`);
  }

  if (expectedByteLength > 0) {
    const approx = approximateBytesFromBase64(normalizedData);
    // Allow small base64 padding variance (±3 bytes).
    if (Math.abs(approx - expectedByteLength) > 3) {
      throw new Error(
        `Size mismatch for imported media (${kind}): expected ~${expectedByteLength}, got ~${approx}`
      );
    }
  }

  const dir = `${FileSystem.documentDirectory}media/${kind}/`;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
  const localUri = `${dir}${generateId()}.${ext}`;
  await FileSystem.writeAsStringAsync(localUri, normalizedData, {
    encoding: EncodingType.Base64,
  });
  return localUri;
}

async function cleanupStaged(uris: string[]): Promise<void> {
  await Promise.all(uris.map(uri => deleteMediaFile(uri)));
}

function findChildByName(uris: string[], targetName: string): string | undefined {
  const target = targetName.toLowerCase();
  for (const uri of uris) {
    const name = nameFromSafUri(uri);
    if (name.toLowerCase() === target) return uri;
  }
  return undefined;
}

async function collectMediaFiles(
  folderContents: string[],
  subdirName: string,
  out: Map<string, string>
): Promise<void> {
  const subdirUri = findChildByName(folderContents, subdirName);
  if (!subdirUri) return;
  const files = await StorageAccessFramework.readDirectoryAsync(subdirUri);
  for (const fileUri of files) {
    const fileName = nameFromSafUri(fileUri);
    out.set(`${subdirName}/${fileName}`, fileUri);
  }
}

function nameFromSafUri(uri: string): string {
  const decoded = decodeURIComponent(uri);
  const segments = decoded.split('/');
  return segments[segments.length - 1] || '';
}

function extensionFromUri(uri: string, fallback: string): string {
  const match = uri.match(/\.([a-zA-Z0-9]+)(?:[?#]|$)/);
  return match ? match[1].toLowerCase() : fallback;
}

function extensionFromName(name: string, fallback: string): string {
  const idx = name.lastIndexOf('.');
  if (idx < 0) return fallback;
  return name.slice(idx + 1).toLowerCase();
}

function padIndex(n: number): string {
  return n.toString().padStart(2, '0');
}

function approximateBytesFromBase64(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function normalizeBase64(data: string): string {
  return data.replace(/\s/g, '');
}
