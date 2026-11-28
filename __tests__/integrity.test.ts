import { buildSnapshotFolderName, isSnapshotFolderName } from '../utils/integrity';

describe('buildSnapshotFolderName', () => {
  it('returns a filesystem-safe UTC timestamp', () => {
    const name = buildSnapshotFolderName(new Date('2026-08-01T15:50:12.345Z'));
    expect(name).toBe('2026-08-01T15-50-12Z');
    expect(name).not.toContain(':');
  });
});

describe('isSnapshotFolderName', () => {
  it('accepts generated snapshot names', () => {
    expect(isSnapshotFolderName('2026-08-01T15-50-12Z')).toBe(true);
  });

  it('rejects unrelated folder names', () => {
    expect(isSnapshotFolderName('AppleJournal')).toBe(false);
    expect(isSnapshotFolderName('2026-08-01_hello-world__abc123')).toBe(false);
  });
});
