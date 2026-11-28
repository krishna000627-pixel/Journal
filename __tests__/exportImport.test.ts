/**
 * I/O-layer tests for snapshot export/import.
 * SAF + FileSystem are fully mocked so these run in plain Jest/Node.
 */

const mockRequestDirectoryPermissionsAsync = jest.fn();
const mockMakeDirectoryAsync = jest.fn();
const mockCreateFileAsync = jest.fn();
const mockWriteAsStringAsync = jest.fn();
const mockReadDirectoryAsync = jest.fn();
const mockReadAsStringAsync = jest.fn();
const mockGetInfoAsync = jest.fn();
const mockFsReadAsStringAsync = jest.fn();
const mockFsWriteAsStringAsync = jest.fn();
const mockMakeDirAsync = jest.fn();
const safFiles = new Map<string, string>();

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/files/',
  EncodingType: { Base64: 'base64', UTF8: 'utf8' },
  StorageAccessFramework: {
    requestDirectoryPermissionsAsync: (...args: unknown[]) =>
      mockRequestDirectoryPermissionsAsync(...args),
    makeDirectoryAsync: (...args: unknown[]) => mockMakeDirectoryAsync(...args),
    createFileAsync: (...args: unknown[]) => mockCreateFileAsync(...args),
    writeAsStringAsync: (...args: unknown[]) => mockWriteAsStringAsync(...args),
    readDirectoryAsync: (...args: unknown[]) => mockReadDirectoryAsync(...args),
    readAsStringAsync: (...args: unknown[]) => mockReadAsStringAsync(...args),
  },
  getInfoAsync: (...args: unknown[]) => mockGetInfoAsync(...args),
  readAsStringAsync: (...args: unknown[]) => mockFsReadAsStringAsync(...args),
  writeAsStringAsync: (...args: unknown[]) => mockFsWriteAsStringAsync(...args),
  makeDirectoryAsync: (...args: unknown[]) => mockMakeDirAsync(...args),
}));

jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: jest.fn(async (_alg: string, data: string) =>
    data.length.toString(16).padStart(64, '0')
  ),
}));

jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
}));

jest.mock('../services/storage', () => ({
  getEntries: jest.fn(),
  mergeEntries: jest.fn(),
}));

jest.mock('../services/media', () => ({
  deleteMediaFile: jest.fn(() => Promise.resolve()),
}));

import { exportEntriesToFolder, importEntriesFromFolder } from '../services/exportImport';
import { getEntries, mergeEntries } from '../services/storage';
import { buildManifest, buildEntryJson } from '../services/backup';
import { sha256Hex } from '../utils/integrity';

const mockedGetEntries = getEntries as jest.MockedFunction<typeof getEntries>;
const mockedMergeEntries = mergeEntries as jest.MockedFunction<typeof mergeEntries>;

const sampleEntry = {
  id: 'entry-1',
  title: 'Hello',
  isBookmarked: false,
  createdAt: '2026-05-28T14:30:00.000Z',
  updatedAt: '2026-05-28T15:00:00.000Z',
  content: [
    { id: 'b1', type: 'text' as const, content: 'hi' },
    {
      id: 'b2',
      type: 'image' as const,
      content: 'file:///app/files/media/images/xyz.jpg',
      imageData: { id: 'i1', uri: 'file:///app/files/media/images/xyz.jpg', width: 10, height: 10 },
    },
  ],
};

beforeEach(() => {
  jest.clearAllMocks();
  safFiles.clear();
  mockedGetEntries.mockResolvedValue([]);
  mockedMergeEntries.mockResolvedValue({ added: 0, skipped: 0 });
  mockRequestDirectoryPermissionsAsync.mockResolvedValue({
    granted: true,
    directoryUri: 'content://tree/primary/Documents',
  });
  mockMakeDirectoryAsync.mockImplementation(async (parent: string, name: string) => `${parent}/${name}`);
  mockCreateFileAsync.mockImplementation(async (parent: string, name: string) => `${parent}/${name}.json`);
  mockWriteAsStringAsync.mockImplementation(async (uri: string, data: string) => {
    safFiles.set(uri, data);
  });
  mockReadAsStringAsync.mockImplementation(async (uri: string) => safFiles.get(uri) ?? '');
  mockReadDirectoryAsync.mockResolvedValue([]);
  mockGetInfoAsync.mockResolvedValue({ exists: true, size: 1 });
  mockFsReadAsStringAsync.mockResolvedValue('YQ=='); // base64 "a" (1 byte)
  mockFsWriteAsStringAsync.mockResolvedValue(undefined);
  mockMakeDirAsync.mockResolvedValue(undefined);
});

describe('exportEntriesToFolder', () => {
  it('writes a timestamped snapshot and puts manifest last', async () => {
    mockedGetEntries.mockResolvedValue([sampleEntry]);
    mockReadDirectoryAsync.mockResolvedValue([]); // no existing AppleJournal

    const writeOrder: string[] = [];
    mockCreateFileAsync.mockImplementation(async (parent: string, name: string) => {
      writeOrder.push(name);
      return `${parent}/${name}`;
    });

    const result = await exportEntriesToFolder();

    expect(result.success).toBe(true);
    expect(result.entryCount).toBe(1);
    expect(result.snapshotName).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/);
    // Snapshot folder created under AppleJournal
    expect(mockMakeDirectoryAsync).toHaveBeenCalledWith(
      expect.stringContaining('AppleJournal'),
      result.snapshotName
    );
    // Manifest is the last JSON basename created
    expect(writeOrder[writeOrder.length - 1]).toBe('manifest');
  });

  it('fails when a referenced media file is missing', async () => {
    mockedGetEntries.mockResolvedValue([sampleEntry]);
    mockReadDirectoryAsync.mockResolvedValue([]);
    mockGetInfoAsync.mockResolvedValue({ exists: false });

    const result = await exportEntriesToFolder();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/missing/i);
  });

  it('returns cancelled when the user dismisses the picker', async () => {
    mockRequestDirectoryPermissionsAsync.mockResolvedValue({ granted: false });
    const result = await exportEntriesToFolder();
    expect(result.cancelled).toBe(true);
    expect(result.success).toBe(false);
  });

  it('fails when SAF read-back does not match the written data', async () => {
    mockedGetEntries.mockResolvedValue([sampleEntry]);
    mockReadDirectoryAsync.mockResolvedValue([]);
    mockReadAsStringAsync.mockResolvedValue('corrupt');

    const result = await exportEntriesToFolder();

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/verification failed/i);
  });
});

describe('importEntriesFromFolder', () => {
  it('restores a complete snapshot and merges entries', async () => {
    const mediaB64 = 'YQ==';
    const mediaHash = await sha256Hex(mediaB64);
    const integrity = {
      'images/01.jpg': { sha256: mediaHash, byteLength: 1 },
    };
    const entryJson = buildEntryJson(sampleEntry, integrity);
    const manifest = buildManifest([sampleEntry], '1.0.0', { mediaCount: 1, complete: true });
    const folderName = manifest.entries[0].folderName;

    // Picked folder IS the snapshot (has manifest.json).
    mockReadDirectoryAsync.mockImplementation(async (uri: string) => {
      if (uri.endsWith(folderName)) {
        return [
          `${uri}/entry.json`,
          `${uri}/images`,
        ];
      }
      if (uri.endsWith('/images')) {
        return [`${uri}/01.jpg`];
      }
      return [
        `content://snap/manifest.json`,
        `content://snap/${folderName}`,
      ];
    });

    mockReadAsStringAsync.mockImplementation(async (uri: string) => {
      if (uri.endsWith('manifest.json') || uri.includes('/manifest')) {
        return JSON.stringify(manifest);
      }
      if (uri.endsWith('entry.json') || uri.includes('/entry.')) {
        return JSON.stringify(entryJson);
      }
      return mediaB64;
    });

    mockedMergeEntries.mockResolvedValue({ added: 1, skipped: 0 });

    const result = await importEntriesFromFolder();
    expect(result).toEqual({ success: true, restoredCount: 1, skippedCount: 0 });
    expect(mockedMergeEntries).toHaveBeenCalledTimes(1);
  });

  it('aborts without merging when media is missing', async () => {
    const entryJson = buildEntryJson(sampleEntry, {
      'images/01.jpg': { sha256: 'hash:4', byteLength: 1 },
    });
    const manifest = buildManifest([sampleEntry], '1.0.0', { mediaCount: 1, complete: true });
    const folderName = manifest.entries[0].folderName;

    mockReadDirectoryAsync.mockImplementation(async (uri: string) => {
      if (uri.endsWith(folderName)) {
        return [`${uri}/entry.json`]; // no images/ folder
      }
      return [`content://snap/manifest.json`, `content://snap/${folderName}`];
    });
    mockReadAsStringAsync.mockImplementation(async (uri: string) => {
      if (uri.includes('manifest')) return JSON.stringify(manifest);
      return JSON.stringify(entryJson);
    });

    const result = await importEntriesFromFolder();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/incomplete|Missing media/i);
    expect(mockedMergeEntries).not.toHaveBeenCalled();
  });

  it('rejects incomplete v2 manifests', async () => {
    mockReadDirectoryAsync.mockResolvedValue(['content://snap/manifest.json']);
    mockReadAsStringAsync.mockResolvedValue(
      JSON.stringify({ version: 2, complete: false, entries: [] })
    );

    const result = await importEntriesFromFolder();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/incomplete/i);
    expect(mockedMergeEntries).not.toHaveBeenCalled();
  });

  it('does not copy media again when restoring an existing entry', async () => {
    const manifest = buildManifest([sampleEntry], '1.0.0', {
      mediaCount: 1,
      complete: true,
    });
    mockedGetEntries.mockResolvedValue([sampleEntry]);
    mockedMergeEntries.mockResolvedValue({ added: 0, skipped: 0 });
    mockReadDirectoryAsync.mockResolvedValue(['content://snap/manifest.json']);
    mockReadAsStringAsync.mockResolvedValue(JSON.stringify(manifest));

    const result = await importEntriesFromFolder();

    expect(result).toEqual({ success: true, restoredCount: 0, skippedCount: 1 });
    expect(mockFsWriteAsStringAsync).not.toHaveBeenCalled();
  });

  it('aborts when manifest and entry.json IDs disagree', async () => {
    const textOnlyEntry = {
      ...sampleEntry,
      content: [{ id: 'text', type: 'text' as const, content: 'hello' }],
    };
    const manifest = buildManifest([textOnlyEntry], '1.0.0', {
      mediaCount: 0,
      complete: true,
    });
    const folderName = manifest.entries[0].folderName;
    const mismatchedEntryJson = buildEntryJson({
      ...textOnlyEntry,
      id: 'different-id',
    });

    mockReadDirectoryAsync.mockImplementation(async (uri: string) => {
      if (uri.endsWith(folderName)) return [`${uri}/entry.json`];
      return [`content://snap/manifest.json`, `content://snap/${folderName}`];
    });
    mockReadAsStringAsync.mockImplementation(async (uri: string) => {
      if (uri.includes('manifest')) return JSON.stringify(manifest);
      return JSON.stringify(mismatchedEntryJson);
    });

    const result = await importEntriesFromFolder();

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/ID mismatch/i);
    expect(mockedMergeEntries).not.toHaveBeenCalled();
  });
});
