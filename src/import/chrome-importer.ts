import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import type { ConfigManager } from '../config/manager';
import { tandemDir } from '../utils/paths';
import { createLogger } from '../utils/logger';
import { resolvePathWithinRoot } from '../utils/security';
import { selectPlatform } from '../platform';
import type { ChromeImportAdapter } from '../platform/types';

const log = createLogger('ChromeImport');

const CHROME_BOOKMARK_ROOT_KEYS = ['bookmark_bar', 'other', 'synced'] as const;
const CHROME_IMPORT_FOLDER_ID = 'chrome-import';
const CHROME_IMPORT_FOLDER_NAME = 'Imported from Chrome';
/** Milliseconds between 1601-01-01 (Chrome/Windows epoch) and 1970-01-01. */
const CHROME_EPOCH_OFFSET_MS = 11644473600000;

/** Chrome stores timestamps as microseconds since 1601; Tandem uses epoch milliseconds. */
function chromeTimeToEpochMs(value: unknown): number {
  const micros = Number(value);
  if (!Number.isFinite(micros) || micros <= 0) return Date.now();
  return Math.round(micros / 1000 - CHROME_EPOCH_OFFSET_MS);
}

/**
 * ChromeImporter — Import and sync bookmarks, history, and cookies from Google Chrome.
 *
 * Chrome data paths (macOS):
 *   ~/Library/Application Support/Google/Chrome/{Profile}/Bookmarks (JSON)
 *   ~/Library/Application Support/Google/Chrome/{Profile}/History (SQLite)
 *   ~/Library/Application Support/Google/Chrome/{Profile}/Cookies (SQLite)
 *
 * Sync mode: watches Chrome's Bookmarks file for changes and auto-imports.
 * Supports multiple Chrome profiles (Default, Profile 1, Profile 2, etc.)
 */

export interface ChromeBookmark {
  id: string;
  name: string;
  url?: string;
  type: 'folder' | 'url';
  children?: ChromeBookmark[];
  dateAdded?: number;
}

export interface ChromeImportResult {
  ok: boolean;
  count: number;
  error?: string;
  /** True when the OS blocked access and `error` holds instructions for the user. */
  permissionRequired?: boolean;
}

export interface ChromeHistoryEntry {
  url: string;
  title: string;
  visitCount: number;
  lastVisitTime: string;
}

export interface ChromeImportStatus {
  chromeFound: boolean;
  bookmarksFound: boolean;
  historyFound: boolean;
  cookiesFound: boolean;
  profilePath: string;
  cookiesImportSupported?: boolean;
  cookiesImportStatus?: string;
}

interface SqliteDatabase {
  prepare(sql: string): {
    all(): unknown[];
  };
  close(): void;
}

type SqliteDatabaseFactory = new (filename: string, options: { readonly: boolean }) => SqliteDatabase;

export class ChromeImporter {
  private chromeImportAdapter: ChromeImportAdapter;
  private chromeBasePath: string;
  private chromeProfilePath: string;
  private tandemDir: string;
  private sqliteDatabaseFactory: SqliteDatabaseFactory | null;
  private watcher: fs.FSWatcher | null = null;
  private syncDebounce: ReturnType<typeof setTimeout> | null = null;
  private configManager: ConfigManager | null = null;
  private lastSyncHash: string = '';
  private lastSyncError: ChromeImportResult | null = null;

  constructor(
    configManager?: ConfigManager,
    chromeImportAdapter: ChromeImportAdapter = selectPlatform().chromeImport,
    tandemDataDir: string = tandemDir(),
    sqliteDatabaseFactory: SqliteDatabaseFactory | null = null,
  ) {
    this.configManager = configManager ?? null;
    this.chromeImportAdapter = chromeImportAdapter;
    this.sqliteDatabaseFactory = sqliteDatabaseFactory;
    this.chromeBasePath = this.chromeImportAdapter.getDefaultChromeBasePath();
    const profile = this.configManager?.getConfig().sync.chromeProfile ?? 'Default';
    this.chromeProfilePath = this.resolveChromeProfilePath(profile);
    this.tandemDir = tandemDataDir;
    if (!fs.existsSync(this.tandemDir)) {
      fs.mkdirSync(this.tandemDir, { recursive: true });
    }
  }

  private resolveChromeProfilePath(profileDir: string): string {
    return this.chromeImportAdapter.resolveProfilePath(profileDir);
  }

  private resolveChromeProfileDataPaths(profileDir: string): ReturnType<ChromeImportAdapter['resolveProfileDataPaths']> {
    return this.chromeImportAdapter.resolveProfileDataPaths(profileDir);
  }

  private getCurrentChromeProfileDataPaths(): ReturnType<ChromeImportAdapter['resolveProfileDataPaths']> {
    return this.resolveChromeProfileDataPaths(path.basename(this.chromeProfilePath));
  }

  /** List available Chrome profiles */
  listProfiles(): { name: string; path: string; hasBookmarks: boolean }[] {
    const results: { name: string; path: string; hasBookmarks: boolean }[] = [];
    if (!fs.existsSync(this.chromeBasePath)) return results;

    try {
      const entries = fs.readdirSync(this.chromeBasePath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        // Chrome profiles are 'Default', 'Profile 1', 'Profile 2', etc.
        if (entry.name === 'Default' || entry.name.startsWith('Profile ')) {
          const profilePaths = this.resolveChromeProfileDataPaths(entry.name);
          const hasBookmarks = this.getExistingBookmarkFiles(profilePaths).length > 0;

          // Try to read profile name from Preferences
          let displayName = entry.name;
          try {
            const prefs = JSON.parse(fs.readFileSync(profilePaths.preferencesPath, 'utf-8'));
            if (prefs.profile?.name) displayName = `${prefs.profile.name} (${entry.name})`;
          } catch { /* use folder name */ }

          results.push({ name: displayName, path: entry.name, hasBookmarks });
        }
      }
    } catch (e) {
      log.warn('Could not list Chrome profiles:', e instanceof Error ? e.message : String(e));
    }

    return results;
  }

  /** Switch to a different Chrome profile */
  setProfile(profileDir: string): void {
    this.chromeProfilePath = this.resolveChromeProfilePath(profileDir);
    // Restart sync if active
    if (this.watcher) {
      this.stopSync();
      this.startSync();
    }
  }

  /** Start watching Chrome's bookmark files (local + Google account) for changes */
  startSync(): boolean {
    if (this.watcher) return true; // Already watching
    this.lastSyncError = null;

    const profilePaths = this.getCurrentChromeProfileDataPaths();
    const bookmarkFiles = this.getExistingBookmarkFiles(profilePaths);
    if (bookmarkFiles.length === 0) {
      log.warn('📚 Chrome Bookmarks not found at:', profilePaths.bookmarksPath);
      this.lastSyncError = { ok: false, count: 0, error: 'No Chrome bookmarks found for the selected profile' };
      return false;
    }

    // Do initial import
    const initial = this.importBookmarks();
    if (initial.permissionRequired) {
      // Watching would only fail the same way on every change; surface the fix instead.
      log.warn('📚 Chrome bookmark sync blocked by OS permissions');
      this.lastSyncError = initial;
      return false;
    }
    if (initial.ok) {
      log.info(`📚 Chrome bookmark sync started — ${initial.count} bookmarks imported from ${path.basename(this.chromeProfilePath)}`);
      this.lastSyncHash = this.hashBookmarkFiles(profilePaths);
    }

    // Watch the profile directory rather than individual files: Chrome replaces
    // the files atomically on save, and AccountBookmarks may appear only after
    // the user signs in.
    const watchedNames = new Set([
      path.basename(profilePaths.bookmarksPath),
      path.basename(profilePaths.accountBookmarksPath),
    ]);
    try {
      this.watcher = fs.watch(profilePaths.profilePath, (_eventType, filename) => {
        if (filename && !watchedNames.has(String(filename))) return;

        // Debounce — Chrome writes the file multiple times per save
        if (this.syncDebounce) clearTimeout(this.syncDebounce);
        this.syncDebounce = setTimeout(() => {
          try {
            const hash = this.hashBookmarkFiles(profilePaths);
            if (hash === this.lastSyncHash) return;
            this.lastSyncHash = hash;

            const result = this.importBookmarks();
            if (result.ok) {
              log.info(`📚 Chrome bookmarks synced — ${result.count} bookmarks`);
            } else {
              log.warn('📚 Chrome bookmark sync failed:', result.error);
            }
          } catch (e) {
            log.warn('📚 Chrome bookmark sync failed:', e instanceof Error ? e.message : String(e));
          }
        }, 2000); // 2 second debounce
      });

      return true;
    } catch (e) {
      log.warn('📚 Could not start Chrome bookmark sync:', e instanceof Error ? e.message : String(e));
      this.lastSyncError = this.failureFromError(e);
      return false;
    }
  }

  /** Stop watching */
  stopSync(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.syncDebounce) {
      clearTimeout(this.syncDebounce);
      this.syncDebounce = null;
    }
    log.info('📚 Chrome bookmark sync stopped');
  }

  /** Is sync currently active? */
  isSyncing(): boolean {
    return this.watcher !== null;
  }

  /** Cleanup */
  destroy(): void {
    this.stopSync();
  }

  /** Check what Chrome data is available */
  getStatus(): ChromeImportStatus {
    const profilePaths = this.getCurrentChromeProfileDataPaths();
    const cookieSupport = this.chromeImportAdapter.getCookieImportSupport();
    return {
      chromeFound: fs.existsSync(this.chromeProfilePath),
      bookmarksFound: fs.existsSync(profilePaths.bookmarksPath),
      historyFound: fs.existsSync(profilePaths.historyPath),
      cookiesFound: fs.existsSync(profilePaths.cookiesPath),
      profilePath: this.chromeProfilePath,
      cookiesImportSupported: cookieSupport.encryptedStore,
      cookiesImportStatus: cookieSupport.message,
    };
  }

  /**
   * Import Chrome bookmarks into ~/.tandem/bookmarks.json.
   *
   * Reads both the local `Bookmarks` file and the Google-account
   * `AccountBookmarks` file, merges matching roots, skips duplicate URLs, and
   * places the result in a single "Imported from Chrome" folder. Bookmarks the
   * user created in Tandem itself are left untouched; only the previous import
   * folder is replaced.
   */
  importBookmarks(): ChromeImportResult {
    try {
      const profilePaths = this.getCurrentChromeProfileDataPaths();
      const sources = this.getExistingBookmarkFiles(profilePaths);
      if (sources.length === 0) {
        return { ok: false, count: 0, error: `Chrome Bookmarks file not found in profile "${path.basename(profilePaths.profilePath)}"` };
      }

      const seenUrls = new Set<string>();
      const roots = new Map<string, ChromeBookmark>();
      for (const source of sources) {
        const raw = JSON.parse(fs.readFileSync(source.path, 'utf-8')) as { roots?: Record<string, unknown> };
        const fileRoots = raw.roots || {};
        for (const key of CHROME_BOOKMARK_ROOT_KEYS) {
          const node = fileRoots[key] as Record<string, unknown> | undefined;
          if (!node) continue;
          const parsed = this.parseBookmarkNode(node, source.idPrefix, seenUrls);
          if (!parsed) continue;
          const existingRoot = roots.get(key);
          if (existingRoot) {
            existingRoot.children = [...(existingRoot.children ?? []), ...(parsed.children ?? [])];
          } else {
            roots.set(key, parsed);
          }
        }
      }

      const importedRoots = [...roots.values()].filter(root => (root.children?.length ?? 0) > 0);
      const count = seenUrls.size;
      const importFolder: ChromeBookmark = {
        id: CHROME_IMPORT_FOLDER_ID,
        name: CHROME_IMPORT_FOLDER_NAME,
        type: 'folder',
        dateAdded: Date.now(),
        children: importedRoots,
      };

      // Load existing bookmarks.json and replace only the previous import
      const outputPath = resolvePathWithinRoot(this.tandemDir, 'bookmarks.json');
      let existing: { bookmarks: ChromeBookmark[]; importedFrom?: string; lastModified?: string } = { bookmarks: [] };
      if (fs.existsSync(outputPath)) {
        try {
          existing = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
          if (!Array.isArray(existing.bookmarks)) existing.bookmarks = [];
        } catch { /* overwrite */ }
      }

      const hasImportFolder = existing.bookmarks.some(b => b.id === CHROME_IMPORT_FOLDER_ID);
      // Older versions replaced the whole store with raw Chrome roots and marked
      // it importedFrom=chrome; that content is a previous import, not user data.
      const kept = hasImportFolder || existing.importedFrom !== 'chrome'
        ? existing.bookmarks.filter(b => b.id !== CHROME_IMPORT_FOLDER_ID)
        : [];

      existing.bookmarks = [...kept, importFolder];
      existing.importedFrom = 'chrome';
      existing.lastModified = new Date().toISOString();
      fs.writeFileSync(outputPath, JSON.stringify(existing, null, 2));

      return { ok: true, count };
    } catch (e: unknown) {
      return this.failureFromError(e);
    }
  }

  /** Map a thrown error to a result, preferring platform permission instructions over raw errno text. */
  private failureFromError(e: unknown): ChromeImportResult {
    const instructions = this.chromeImportAdapter.describeAccessError(e);
    if (instructions) {
      return { ok: false, count: 0, error: instructions, permissionRequired: true };
    }
    return { ok: false, count: 0, error: e instanceof Error ? e.message : String(e) };
  }

  /** Why the last startSync() call did not start, if it failed. */
  getLastSyncError(): ChromeImportResult | null {
    return this.lastSyncError;
  }

  private getExistingBookmarkFiles(
    profilePaths: ReturnType<ChromeImportAdapter['resolveProfileDataPaths']>,
  ): Array<{ path: string; idPrefix: string }> {
    return [
      { path: profilePaths.bookmarksPath, idPrefix: 'chrome-' },
      { path: profilePaths.accountBookmarksPath, idPrefix: 'chrome-account-' },
    ].filter(source => fs.existsSync(source.path));
  }

  private hashBookmarkFiles(profilePaths: ReturnType<ChromeImportAdapter['resolveProfileDataPaths']>): string {
    const hash = crypto.createHash('sha1');
    for (const source of this.getExistingBookmarkFiles(profilePaths)) {
      hash.update(source.path);
      hash.update(fs.readFileSync(source.path));
    }
    return hash.digest('hex');
  }

  /** Parse a Chrome bookmark node recursively, skipping URLs already in `seenUrls`. */
  private parseBookmarkNode(node: Record<string, unknown>, idPrefix: string, seenUrls: Set<string>): ChromeBookmark | null {
    if (!node || !node.name) return null;

    const type = node.type === 'folder' ? 'folder' : 'url';
    const bookmark: ChromeBookmark = {
      id: `${idPrefix}${String(node.id || '')}`,
      name: String(node.name || ''),
      type,
      dateAdded: chromeTimeToEpochMs(node.date_added),
    };

    if (type === 'url') {
      if (!node.url) return null;
      const url = String(node.url);
      if (seenUrls.has(url)) return null;
      seenUrls.add(url);
      bookmark.url = url;
    }

    if (node.children && Array.isArray(node.children)) {
      bookmark.children = [];
      for (const child of node.children) {
        const parsed = this.parseBookmarkNode(child as Record<string, unknown>, idPrefix, seenUrls);
        if (parsed) bookmark.children.push(parsed);
      }
    }

    return bookmark;
  }

  /** Import Chrome history → ~/.tandem/history.json (last 1000 entries) */
  importHistory(): ChromeImportResult {
    try {
      const historyPath = this.getCurrentChromeProfileDataPaths().historyPath;
      if (!fs.existsSync(historyPath)) {
        return { ok: false, count: 0, error: 'Chrome History file not found' };
      }

      // Chrome locks the History file while running — copy it first
      const tmpPath = resolvePathWithinRoot(this.tandemDir, '.chrome-history-tmp');
      fs.copyFileSync(historyPath, tmpPath);

      const Database = this.sqliteDatabaseFactory ?? (require('better-sqlite3') as SqliteDatabaseFactory);
      const db = new Database(tmpPath, { readonly: true });

      const rows = db.prepare(`
        SELECT url, title, visit_count, last_visit_time
        FROM urls
        ORDER BY last_visit_time DESC
        LIMIT 1000
      `).all() as Array<{ url: string; title: string; visit_count: number; last_visit_time: number }>;

      db.close();

      // Clean up tmp file
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }

      // Convert Chrome timestamp (microseconds since 1601-01-01) to ISO string
      const entries: ChromeHistoryEntry[] = rows.map(row => ({
        url: row.url,
        title: row.title || '',
        visitCount: row.visit_count,
        lastVisitTime: this.chromeTimeToISO(row.last_visit_time),
      }));

      // Save
      const outputPath = resolvePathWithinRoot(this.tandemDir, 'history.json');
      let existing: { entries: ChromeHistoryEntry[]; importedFrom?: string } = { entries: [] };
      if (fs.existsSync(outputPath)) {
        try {
          existing = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
        } catch { /* overwrite */ }
      }

      // Merge: imported entries go at the end, deduped by url
      const seenUrls = new Set(existing.entries.map(e => e.url));
      for (const entry of entries) {
        if (!seenUrls.has(entry.url)) {
          existing.entries.push(entry);
          seenUrls.add(entry.url);
        }
      }

      // Cap at 10000
      if (existing.entries.length > 10000) {
        existing.entries = existing.entries.slice(-10000);
      }

      existing.importedFrom = 'chrome';
      fs.writeFileSync(outputPath, JSON.stringify(existing, null, 2));

      return { ok: true, count: entries.length };
    } catch (e: unknown) {
      return this.failureFromError(e);
    }
  }

  /** Import Chrome cookies into Electron session.
   *  Strategy 1: Connect to Chrome DevTools Protocol (if Chrome runs with --remote-debugging-port)
   *  Strategy 2: Read pre-exported JSON from ~/.tandem/chrome-cookies.json
   *  Strategy 3: Decrypt SQLite directly (Linux v10 cookies only)
   */
  async importCookies(electronSession: Electron.Session): Promise<{ ok: boolean; count: number; error?: string }> {
    try {
      // Strategy 1: Try Chrome DevTools Protocol
      const cdpResult = await this.importCookiesViaCDP(electronSession);
      if (cdpResult.ok) return cdpResult;

      // Strategy 2: Pre-exported JSON file (can be generated externally)
      const jsonPath = path.join(this.tandemDir, 'chrome-cookies.json');
      if (fs.existsSync(jsonPath)) {
        const cookies = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
        let count = 0;
        for (const cookie of cookies) {
          if (!cookie.value || !cookie.domain) continue;
          try {
            const url = `http${cookie.secure ? 's' : ''}://${cookie.domain.replace(/^\./, '')}${cookie.path || '/'}`;
            await electronSession.cookies.set({
              url,
              name: cookie.name,
              value: cookie.value,
              domain: cookie.domain,
              path: cookie.path || '/',
              secure: cookie.secure || false,
              httpOnly: cookie.httpOnly || false,
              expirationDate: cookie.expirationDate || undefined,
              sameSite: cookie.sameSite === 'strict' ? 'strict' :
                        cookie.sameSite === 'lax' ? 'lax' : 'no_restriction',
            });
            count++;
          } catch {
            // Skip individual cookie errors (expired, invalid domain, etc.)
          }
        }
        // Clean up the import file
        try { fs.unlinkSync(jsonPath); } catch { /* ignore */ }
        log.info(`🍪 Imported ${count} cookies from pre-exported JSON`);
        return { ok: true, count };
      }

      const cookieSupport = this.chromeImportAdapter.getCookieImportSupport();
      const error = cookieSupport.status === 'unsupported'
        ? `${cookieSupport.message} JSON fallback path: ${path.join(this.tandemDir, 'chrome-cookies.json')}`
        : `Chrome cookies are encrypted. To import: (1) restart Chrome with --remote-debugging-port=9222, or (2) place decrypted cookies in ${path.join(this.tandemDir, 'chrome-cookies.json')}`;

      return {
        ok: false,
        count: 0,
        error,
      };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, count: 0, error: msg };
    }
  }

  /** Try to import cookies via Chrome DevTools Protocol */
  private async importCookiesViaCDP(_electronSession: Electron.Session): Promise<{ ok: boolean; count: number; error?: string }> {
    // Try common debugging ports
    const ports = [9222, 9229, 9221];
    for (const port of ports) {
      try {
        const resp = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
        if (!resp.ok) continue;

        // Get all cookies via CDP
        const wsUrl = (await resp.json() as { webSocketDebuggerUrl?: string }).webSocketDebuggerUrl;
        if (!wsUrl) continue;

        // Use CDP HTTP endpoint instead of WebSocket for simplicity
        const cookiesResp = await fetch(`http://127.0.0.1:${port}/json/protocol`);
        if (!cookiesResp.ok) continue;

        // Direct CDP command via fetch
        const getAllCookies = await fetch(`http://127.0.0.1:${port}/json/list`);
        const targets = await getAllCookies.json() as Array<{ id: string; webSocketDebuggerUrl: string }>;
        if (!targets.length) continue;

        // We need WebSocket for CDP commands — use a simpler approach:
        // Send CDP command via the /json endpoint isn't possible for Network.getAllCookies
        // Fall back to the JSON export approach
        log.info(`🍪 Chrome DevTools found on port ${port} but WebSocket needed for cookie export`);
        log.info('   Tip: Export cookies via Chrome console: copy(await cookieStore.getAll())');
        return { ok: false, count: 0, error: 'CDP found but WebSocket cookie extraction not implemented yet' };
      } catch {
        continue;
      }
    }
    return { ok: false, count: 0, error: 'Chrome DevTools Protocol not available' };
  }

  /** Convert Chrome timestamp (microseconds since 1601-01-01) to ISO string */
  private chromeTimeToISO(chromeTime: number): string {
    if (!chromeTime) return new Date(0).toISOString();
    // Chrome epoch: 1601-01-01 00:00:00 UTC
    // Unix epoch: 1970-01-01 00:00:00 UTC
    // Difference: 11644473600 seconds = 11644473600000000 microseconds
    const unixMicroseconds = chromeTime - 11644473600000000;
    const unixMilliseconds = Math.floor(unixMicroseconds / 1000);
    return new Date(unixMilliseconds).toISOString();
  }
}
