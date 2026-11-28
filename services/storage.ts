/**
 * Local Storage Service using AsyncStorage.
 *
 * Persists journal entry metadata (id, title, content blocks, timestamps,
 * previews) under a versioned AsyncStorage document. Media files (images,
 * audio) referenced by content blocks live separately on the file system;
 * see services/media.ts.
 *
 * Critical invariants:
 * - Never return [] when the underlying data is corrupt, because a
 *   subsequent createEntry() would overwrite the user's journal.
 * - All mutations are serialized through a single queue so overlapping
 *   read-modify-write cycles cannot silently drop updates.
 * - Successful writes also update a last-known-good backup key used for
 *   automatic recovery if the primary key becomes unreadable.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { JournalEntry, JournalEntryDraft, ContentBlock } from '@/types/journal';
import { generateId } from '@/utils/id';
import { PREVIEW_TEXT_MAX, PREVIEW_IMAGE_MAX } from '@/constants/app';
import { deleteMediaFile } from './media';

const STORAGE_KEYS = {
  ENTRIES: 'journal_entries',
  ENTRIES_BACKUP: 'journal_entries_backup',
} as const;

/** Bump when the persisted store shape changes incompatibly. */
export const JOURNAL_SCHEMA_VERSION = 1;

interface JournalStore {
  schemaVersion: number;
  entries: JournalEntry[];
}

/** Thrown when AsyncStorage contains data we cannot parse. Callers must NOT silently fall back to [] on this — that would risk overwriting the user's journal. */
export class CorruptStorageError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'CorruptStorageError';
  }
}

/**
 * Serializes all storage mutations. Without this, two overlapping
 * read-modify-write operations can both read version A and the later
 * write silently drops the earlier mutation.
 */
let mutationQueue: Promise<unknown> = Promise.resolve();

function runExclusive<T>(op: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(op, op);
  mutationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function sortNewestFirst(entries: JournalEntry[]): JournalEntry[] {
  return [...entries].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

function parseStorePayload(data: string, source: string): JournalStore {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (error) {
    throw new CorruptStorageError(
      `${source} contains invalid JSON; refusing to read to avoid data loss`,
      error
    );
  }

  // Legacy v0: bare array of entries.
  if (Array.isArray(parsed)) {
    return {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      entries: parseJournalEntries(parsed, source),
    };
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new CorruptStorageError(`${source} is not a recognized journal store`);
  }

  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.entries)) {
    throw new CorruptStorageError(`${source} is missing an entries array`);
  }

  const schemaVersion =
    typeof obj.schemaVersion === 'number' ? obj.schemaVersion : JOURNAL_SCHEMA_VERSION;
  if (schemaVersion > JOURNAL_SCHEMA_VERSION) {
    throw new CorruptStorageError(
      `${source} uses schema v${schemaVersion} which is newer than this app supports (v${JOURNAL_SCHEMA_VERSION})`
    );
  }

  return {
    schemaVersion,
    entries: parseJournalEntries(obj.entries, source),
  };
}

function parseJournalEntries(values: unknown[], source: string): JournalEntry[] {
  return values.map((value, entryIndex) => {
    if (typeof value !== 'object' || value === null) {
      throw new CorruptStorageError(`${source} entry[${entryIndex}] is not an object`);
    }

    const entry = value as Record<string, unknown>;
    if (typeof entry.id !== 'string' || entry.id.length === 0) {
      throw new CorruptStorageError(`${source} entry[${entryIndex}] has no valid id`);
    }
    if (!Array.isArray(entry.content)) {
      throw new CorruptStorageError(`${source} entry[${entryIndex}] has no content array`);
    }
    if (!isValidDateString(entry.createdAt)) {
      throw new CorruptStorageError(`${source} entry[${entryIndex}] has an invalid createdAt`);
    }

    const content = entry.content.map((value, blockIndex): ContentBlock => {
      if (typeof value !== 'object' || value === null) {
        throw new CorruptStorageError(
          `${source} entry[${entryIndex}] block[${blockIndex}] is not an object`
        );
      }

      const block = value as Record<string, unknown>;
      if (block.type !== 'text' && block.type !== 'image' && block.type !== 'audio') {
        throw new CorruptStorageError(
          `${source} entry[${entryIndex}] block[${blockIndex}] has an invalid type`
        );
      }
      if (typeof block.content !== 'string') {
        throw new CorruptStorageError(
          `${source} entry[${entryIndex}] block[${blockIndex}] has invalid content`
        );
      }
      if (block.type !== 'text' && !block.content.startsWith('file://')) {
        throw new CorruptStorageError(
          `${source} entry[${entryIndex}] block[${blockIndex}] has an unsafe media URI`
        );
      }

      // Early builds did not consistently persist block IDs. Generate a
      // deterministic compatibility ID instead of rejecting otherwise valid
      // legacy journals.
      const id =
        typeof block.id === 'string' && block.id.length > 0
          ? block.id
          : `${entry.id}-block-${blockIndex}`;

      return { ...block, id, type: block.type, content: block.content } as ContentBlock;
    });

    const updatedAt = isValidDateString(entry.updatedAt)
      ? entry.updatedAt
      : entry.createdAt;

    return {
      ...entry,
      id: entry.id,
      title: typeof entry.title === 'string' ? entry.title : '',
      content,
      createdAt: entry.createdAt,
      updatedAt,
      isBookmarked:
        typeof entry.isBookmarked === 'boolean' ? entry.isBookmarked : undefined,
      previewText: typeof entry.previewText === 'string' ? entry.previewText : undefined,
      previewImages: Array.isArray(entry.previewImages)
        ? entry.previewImages.filter((uri): uri is string => typeof uri === 'string')
        : undefined,
      hasAudio: typeof entry.hasAudio === 'boolean' ? entry.hasAudio : undefined,
    } as JournalEntry;
  });
}

function isValidDateString(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

async function readStoreFromKey(key: string): Promise<JournalStore> {
  const data = await AsyncStorage.getItem(key);
  if (!data) {
    return { schemaVersion: JOURNAL_SCHEMA_VERSION, entries: [] };
  }
  return parseStorePayload(data, key);
}

async function persistStore(entries: JournalEntry[]): Promise<void> {
  const payload = JSON.stringify({
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    entries,
  } satisfies JournalStore);

  await AsyncStorage.setItem(STORAGE_KEYS.ENTRIES, payload);
  // Last-known-good copy for recovery after a corrupt primary write.
  try {
    await AsyncStorage.setItem(STORAGE_KEYS.ENTRIES_BACKUP, payload);
  } catch (error) {
    // Primary write already succeeded; backup failure must not roll back the save.
    console.error('Failed to update last-known-good journal backup:', error);
  }
}

/**
 * Retrieves all entries from AsyncStorage, sorted newest-first.
 *
 * Returns `[]` only when storage is genuinely empty. Throws
 * `CorruptStorageError` when both the primary and backup stores are
 * unreadable, so callers can refuse destructive writes.
 */
export async function getEntries(): Promise<JournalEntry[]> {
  try {
    const store = await readStoreFromKey(STORAGE_KEYS.ENTRIES);
    return sortNewestFirst(store.entries);
  } catch (primaryError) {
    if (!(primaryError instanceof CorruptStorageError)) {
      throw primaryError;
    }

    try {
      const backup = await readStoreFromKey(STORAGE_KEYS.ENTRIES_BACKUP);
      if (backup.entries.length === 0) {
        // Empty backup is not a recovery — rethrow the primary failure.
        throw primaryError;
      }
      // Restore primary from last-known-good, then return recovered entries.
      await persistStore(backup.entries);
      return sortNewestFirst(backup.entries);
    } catch {
      throw primaryError;
    }
  }
}

/**
 * Persists a new entry, computes preview fields, and returns it.
 * Throws on storage failure OR on corrupted existing data (we don't
 * overwrite a journal we can't read).
 */
export async function createEntry(draft: JournalEntryDraft): Promise<JournalEntry> {
  return runExclusive(async () => {
    const now = new Date().toISOString();
    const entry: JournalEntry = {
      ...draft,
      id: generateId(),
      createdAt: now,
      updatedAt: now,
      previewText: extractPreviewText(draft.content),
      previewImages: extractPreviewImages(draft.content),
      hasAudio: draft.content.some(block => block.type === 'audio'),
    };

    const entries = await getEntries();
    entries.unshift(entry);
    await persistStore(entries);
    return entry;
  });
}

/**
 * Applies partial updates to an entry. Recomputes previews if content changed.
 * Returns null if the entry id is not found. Throws on storage corruption/IO errors.
 */
export async function updateEntry(
  id: string,
  updates: Partial<JournalEntryDraft>
): Promise<JournalEntry | null> {
  return runExclusive(async () => {
    const entries = await getEntries();
    const index = entries.findIndex(e => e.id === id);
    if (index === -1) return null;

    const updatedEntry: JournalEntry = {
      ...entries[index],
      ...updates,
      updatedAt: new Date().toISOString(),
    };

    if (updates.content) {
      updatedEntry.previewText = extractPreviewText(updates.content);
      updatedEntry.previewImages = extractPreviewImages(updates.content);
      updatedEntry.hasAudio = updates.content.some(block => block.type === 'audio');
    }

    entries[index] = updatedEntry;
    await persistStore(entries);
    return updatedEntry;
  });
}

/**
 * Toggles the bookmark flag on an entry.
 * Returns the new bookmark state, or null if the entry doesn't exist.
 * Throws on storage corruption/IO errors.
 */
export async function toggleBookmark(id: string): Promise<boolean | null> {
  return runExclusive(async () => {
    const entries = await getEntries();
    const index = entries.findIndex(e => e.id === id);
    if (index === -1) return null;

    const newState = !entries[index].isBookmarked;
    entries[index] = {
      ...entries[index],
      isBookmarked: newState,
      updatedAt: new Date().toISOString(),
    };
    await persistStore(entries);
    return newState;
  });
}

/**
 * Merges a batch of entries into storage, skipping any whose IDs already exist.
 * Dedupes within the incoming batch (first occurrence wins).
 * Used by the backup importer. Throws on storage corruption/IO errors.
 */
export async function mergeEntries(
  incoming: JournalEntry[]
): Promise<{ added: number; skipped: number }> {
  return runExclusive(async () => {
    const existing = await getEntries();
    const existingIds = new Set(existing.map(e => e.id));
    const seenIncoming = new Set<string>();
    const toAdd: JournalEntry[] = [];
    let skipped = 0;

    for (const entry of incoming) {
      if (existingIds.has(entry.id) || seenIncoming.has(entry.id)) {
        skipped += 1;
        continue;
      }
      seenIncoming.add(entry.id);
      toAdd.push(entry);
    }

    if (toAdd.length === 0) {
      return { added: 0, skipped };
    }

    const merged = sortNewestFirst([...existing, ...toAdd]);
    await persistStore(merged);
    return { added: toAdd.length, skipped };
  });
}

/**
 * Deletes an entry and best-effort cleans up its media files.
 *
 * Order matters: we persist the new entry list FIRST, then delete media.
 * If we did it the other way and the AsyncStorage write failed, the
 * entry would still exist but reference deleted files (broken thumbnails,
 * unplayable audio). Media-delete failures after a successful storage
 * write only leave orphan files on disk, which is harmless and recoverable.
 *
 * Returns:
 *   true  — entry was present and removed
 *   false — entry id not found
 * Throws on storage corruption/IO errors during the metadata write.
 */
export async function deleteEntry(id: string): Promise<boolean> {
  return runExclusive(async () => {
    const entries = await getEntries();
    const entry = entries.find(e => e.id === id);
    if (!entry) return false;

    const filtered = entries.filter(e => e.id !== id);
    await persistStore(filtered);

    const mediaUris: string[] = [];
    for (const block of entry.content) {
      if ((block.type === 'image' || block.type === 'audio') && block.content) {
        mediaUris.push(block.content);
      }
    }
    await Promise.all(mediaUris.map(uri => deleteMediaFile(uri)));
    return true;
  });
}

/** Extract the first PREVIEW_TEXT_MAX characters of text content for list previews. */
function extractPreviewText(content: ContentBlock[]): string {
  const textBlocks = content.filter(block => block.type === 'text');
  const text = textBlocks.map(block => block.content).join(' ');
  return text.slice(0, PREVIEW_TEXT_MAX);
}

/** Extract up to PREVIEW_IMAGE_MAX image URIs for the card thumbnail grid. */
function extractPreviewImages(content: ContentBlock[]): string[] {
  return content
    .filter(block => block.type === 'image')
    .map(block => block.content)
    .slice(0, PREVIEW_IMAGE_MAX);
}

/**
 * Formats an ISO date string for display: "Today", "Yesterday", a weekday
 * for the past week, or "Weekday, Mon DD" for older dates.
 *
 * Uses CALENDAR-day diffs (not elapsed hours) so an entry written at
 * 11pm and viewed at 1am the next day correctly shows "Yesterday" rather
 * than "Today".
 */
export function formatDate(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();

  const diffDays = calendarDaysBetween(date, now);

  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 7) {
    return date.toLocaleDateString('en-US', { weekday: 'long' });
  }
  return date.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  });
}

/** Number of whole calendar days between two dates, in the local timezone. */
function calendarDaysBetween(earlier: Date, later: Date): number {
  const a = new Date(earlier.getFullYear(), earlier.getMonth(), earlier.getDate()).getTime();
  const b = new Date(later.getFullYear(), later.getMonth(), later.getDate()).getTime();
  return Math.round((b - a) / 86_400_000);
}
