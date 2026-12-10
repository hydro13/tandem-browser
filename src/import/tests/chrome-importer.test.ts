import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ChromeImporter } from '../chrome-importer';
import { MACOS_CHROME_ACCESS_INSTRUCTIONS, createDarwinChromeImportAdapter, createWindowsChromeImportAdapter } from '../../platform/chrome-import';

interface FixtureNode {
  id: string;
  name: string;
  type: 'folder' | 'url';
  url?: string;
  date_added?: string;
  children?: FixtureNode[];
}

function folder(id: string, name: string, children: FixtureNode[]): FixtureNode {
  return { id, name, type: 'folder', children };
}

function link(id: string, name: string, url: string): FixtureNode {
  return { id, name, type: 'url', url, date_added: '13300000000000000' };
}

function writeBookmarksFile(filePath: string, bar: FixtureNode[], other: FixtureNode[] = []): void {
  fs.writeFileSync(filePath, JSON.stringify({
    roots: {
      bookmark_bar: folder('1', 'Bookmarks bar', bar),
      other: folder('2', 'Other bookmarks', other),
      synced: folder('3', 'Mobile bookmarks', []),
    },
  }), 'utf-8');
}

function countUrls(nodes: Array<{ type: string; children?: unknown[] }>): number {
  let count = 0;
  for (const node of nodes) {
    if (node.type === 'url') count++;
    if (node.children) count += countUrls(node.children as Array<{ type: string; children?: unknown[] }>);
  }
  return count;
}

describe('ChromeImporter.importBookmarks', () => {
  let root: string;
  let profilePath: string;
  let tandemDataDir: string;
  let importer: ChromeImporter;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-chrome-importer-'));
    const chromeBase = path.join(root, 'Chrome');
    profilePath = path.join(chromeBase, 'Default');
    tandemDataDir = path.join(root, 'tandem');
    fs.mkdirSync(profilePath, { recursive: true });
    importer = new ChromeImporter(undefined, createDarwinChromeImportAdapter(chromeBase), tandemDataDir);
  });

  afterEach(() => {
    importer.destroy();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const readStore = () => JSON.parse(fs.readFileSync(path.join(tandemDataDir, 'bookmarks.json'), 'utf-8'));

  it('imports Google-account bookmarks from AccountBookmarks', () => {
    writeBookmarksFile(path.join(profilePath, 'Bookmarks'), []);
    writeBookmarksFile(path.join(profilePath, 'AccountBookmarks'), [
      link('5', 'Example', 'https://example.com/'),
      folder('6', 'Work', [link('7', 'Docs', 'https://docs.example.com/')]),
    ]);

    const result = importer.importBookmarks();

    expect(result).toEqual({ ok: true, count: 2 });
    const store = readStore();
    expect(store.bookmarks).toHaveLength(1);
    expect(store.bookmarks[0]).toMatchObject({ id: 'chrome-import', name: 'Imported from Chrome', type: 'folder' });
    expect(countUrls(store.bookmarks)).toBe(2);
  });

  it('merges local and account files, skips duplicate URLs and keeps ids unique', () => {
    writeBookmarksFile(path.join(profilePath, 'Bookmarks'), [
      link('5', 'Example', 'https://example.com/'),
      link('6', 'Local only', 'https://local.example.com/'),
    ]);
    writeBookmarksFile(path.join(profilePath, 'AccountBookmarks'), [
      link('5', 'Example again', 'https://example.com/'),
      link('6', 'Account only', 'https://account.example.com/'),
    ]);

    const result = importer.importBookmarks();

    expect(result).toEqual({ ok: true, count: 3 });
    const bar = readStore().bookmarks[0].children[0];
    const ids = bar.children.map((child: { id: string }) => child.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(bar.children.map((child: { url: string }) => child.url)).toEqual([
      'https://example.com/',
      'https://local.example.com/',
      'https://account.example.com/',
    ]);
  });

  it('keeps bookmarks created in Tandem and replaces only the previous import', () => {
    fs.mkdirSync(tandemDataDir, { recursive: true });
    fs.writeFileSync(path.join(tandemDataDir, 'bookmarks.json'), JSON.stringify({
      bookmarks: [{ id: 'own-1', name: 'Mine', type: 'url', url: 'https://mine.example/', dateAdded: 1 }],
      lastModified: new Date().toISOString(),
    }), 'utf-8');
    writeBookmarksFile(path.join(profilePath, 'Bookmarks'), [link('5', 'Example', 'https://example.com/')]);

    importer.importBookmarks();
    writeBookmarksFile(path.join(profilePath, 'Bookmarks'), [link('8', 'Changed', 'https://changed.example/')]);
    const result = importer.importBookmarks();

    expect(result).toEqual({ ok: true, count: 1 });
    const store = readStore();
    expect(store.bookmarks.map((b: { id: string }) => b.id)).toEqual(['own-1', 'chrome-import']);
    expect(store.bookmarks[1].children[0].children[0].url).toBe('https://changed.example/');
  });

  it('replaces a store written by the old whole-file import', () => {
    fs.mkdirSync(tandemDataDir, { recursive: true });
    fs.writeFileSync(path.join(tandemDataDir, 'bookmarks.json'), JSON.stringify({
      bookmarks: [{ id: '1', name: 'Bookmarks bar', type: 'folder', children: [] }],
      importedFrom: 'chrome',
    }), 'utf-8');
    writeBookmarksFile(path.join(profilePath, 'Bookmarks'), [link('5', 'Example', 'https://example.com/')]);

    importer.importBookmarks();

    expect(readStore().bookmarks.map((b: { id: string }) => b.id)).toEqual(['chrome-import']);
  });

  it('converts Chrome timestamps to epoch milliseconds', () => {
    writeBookmarksFile(path.join(profilePath, 'Bookmarks'), [link('5', 'Example', 'https://example.com/')]);

    importer.importBookmarks();

    const bookmark = readStore().bookmarks[0].children[0].children[0];
    expect(bookmark.dateAdded).toBe(13300000000000 - 11644473600000);
  });

  it('reports a clear error when the profile has no bookmark files', () => {
    const result = importer.importBookmarks();

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not found in profile "Default"/);
  });

  it('lists a profile with only AccountBookmarks as having bookmarks', () => {
    writeBookmarksFile(path.join(profilePath, 'AccountBookmarks'), [link('5', 'Example', 'https://example.com/')]);

    expect(importer.listProfiles()).toEqual([{ name: 'Default', path: 'Default', hasBookmarks: true }]);
  });

  it('starts sync when only AccountBookmarks exists', () => {
    writeBookmarksFile(path.join(profilePath, 'AccountBookmarks'), [link('5', 'Example', 'https://example.com/')]);

    expect(importer.startSync()).toBe(true);
    expect(importer.isSyncing()).toBe(true);
  });
});

describe('ChromeImporter permission errors', () => {
  it('returns macOS Full Disk Access instructions when reading is not permitted', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tandem-chrome-eperm-'));
    const chromeBase = path.join(root, 'Chrome');
    const profilePath = path.join(chromeBase, 'Default');
    fs.mkdirSync(profilePath, { recursive: true });
    writeBookmarksFile(path.join(profilePath, 'Bookmarks'), [link('5', 'Example', 'https://example.com/')]);
    const importer = new ChromeImporter(undefined, createDarwinChromeImportAdapter(chromeBase), path.join(root, 'tandem'));
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error(`EPERM: operation not permitted, open '${profilePath}/Bookmarks'`), { code: 'EPERM' });
    });

    try {
      const result = importer.importBookmarks();
      expect(result).toMatchObject({ ok: false, permissionRequired: true });
      expect(result.error).toBe(MACOS_CHROME_ACCESS_INSTRUCTIONS);

      expect(importer.startSync()).toBe(false);
      expect(importer.isSyncing()).toBe(false);
      expect(importer.getLastSyncError()).toMatchObject({ permissionRequired: true, error: MACOS_CHROME_ACCESS_INSTRUCTIONS });
    } finally {
      readSpy.mockRestore();
      importer.destroy();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the raw error on platforms without permission guidance', () => {
    const adapter = createWindowsChromeImportAdapter(path.join(os.tmpdir(), 'none'));
    expect(adapter.describeAccessError(Object.assign(new Error('EPERM'), { code: 'EPERM' }))).toBeNull();
    expect(createDarwinChromeImportAdapter().describeAccessError(new Error('boom'))).toBeNull();
  });
});
