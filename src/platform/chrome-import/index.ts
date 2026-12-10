import type * as ChromeImportModule from '../../import/chrome-importer';
import path from 'path';
import os from 'os';
import { NotImplementedError, type PlatformId } from '../errors';
import type { ChromeImportAdapter } from '../types';
import { assertSinglePathSegment, resolvePathWithinRoot } from '../../utils/security';

function errorCode(error: unknown): string | null {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : null;
  }
  return null;
}

/** macOS privacy protection (TCC) blocks reading another app's data until the user grants Full Disk Access. */
export const MACOS_CHROME_ACCESS_INSTRUCTIONS =
  'macOS is blocking Tandem from reading Chrome\'s bookmarks. Open System Settings → Privacy & Security → Full Disk Access, '
  + 'turn on Tandem Browser (add it with + if it is not listed), then quit Tandem with Cmd+Q and start it again. '
  + 'When running from source with npm start, grant Full Disk Access to your terminal or IDE instead.';

function describeDarwinAccessError(error: unknown): string | null {
  const code = errorCode(error);
  return code === 'EPERM' || code === 'EACCES' ? MACOS_CHROME_ACCESS_INSTRUCTIONS : null;
}

function createNodeChromeImportAdapter(
  resolveBasePath: () => string,
  cookieSupport: ChromeImportAdapter['getCookieImportSupport'],
  describeAccessError: ChromeImportAdapter['describeAccessError'] = () => null,
): ChromeImportAdapter {
  const adapter: ChromeImportAdapter = {
    createImporter: (configManager) => {
      const { ChromeImporter } = require('../../import/chrome-importer') as typeof ChromeImportModule;
      return new ChromeImporter(configManager, adapter);
    },
    getDefaultChromeBasePath: resolveBasePath,
    resolveProfilePath: (profileDir) => {
      const safeProfileDir = assertSinglePathSegment(profileDir, 'Chrome profile');
      return resolvePathWithinRoot(resolveBasePath(), safeProfileDir);
    },
    resolveProfileDataPaths: (profileDir) => {
      const profilePath = adapter.resolveProfilePath(profileDir);
      return {
        profilePath,
        bookmarksPath: resolvePathWithinRoot(profilePath, 'Bookmarks'),
        accountBookmarksPath: resolvePathWithinRoot(profilePath, 'AccountBookmarks'),
        historyPath: resolvePathWithinRoot(profilePath, 'History'),
        cookiesPath: resolvePathWithinRoot(profilePath, 'Cookies'),
        preferencesPath: resolvePathWithinRoot(profilePath, 'Preferences'),
        extensionsPath: resolvePathWithinRoot(profilePath, 'Extensions'),
      };
    },
    getCookieImportSupport: cookieSupport,
    describeAccessError,
    getUnavailableStatus: (profilePath = '') => ({
      chromeFound: false,
      bookmarksFound: false,
      historyFound: false,
      cookiesFound: false,
      profilePath,
      cookiesImportSupported: cookieSupport().encryptedStore,
      cookiesImportStatus: cookieSupport().message,
    }),
  };

  return adapter;
}

function windowsChromeBasePath(): string {
  const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Google', 'Chrome', 'User Data');
}

export function createDarwinChromeImportAdapter(chromeBasePath?: string): ChromeImportAdapter {
  return createNodeChromeImportAdapter(
    () => chromeBasePath ?? path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome'),
    () => ({
      encryptedStore: false,
      status: 'partial',
      message: 'Cookie import uses Chrome DevTools Protocol or pre-exported JSON fallback.',
    }),
    describeDarwinAccessError,
  );
}

export function createWindowsChromeImportAdapter(chromeBasePath?: string): ChromeImportAdapter {
  return createNodeChromeImportAdapter(
    () => chromeBasePath ?? windowsChromeBasePath(),
    () => ({
      encryptedStore: false,
      status: 'unsupported',
      message: 'Windows Chrome cookie import is unsupported in Phase 8 because encrypted cookies require DPAPI support. Use Chrome DevTools Protocol or pre-exported JSON instead.',
    }),
  );
}

export function createLinuxChromeImportAdapter(chromeBasePath?: string): ChromeImportAdapter {
  return createNodeChromeImportAdapter(
    () => chromeBasePath ?? path.join(os.homedir(), '.config', 'google-chrome'),
    () => ({
      encryptedStore: false,
      status: 'partial',
      message: 'Linux cookie import remains partial and uses Chrome DevTools Protocol or pre-exported JSON fallback.',
    }),
  );
}

export function createUnsupportedChromeImportAdapter(platform: PlatformId): ChromeImportAdapter {
  return {
    createImporter: () => {
      throw new NotImplementedError('Chrome import', platform, 'phase-8');
    },
    getDefaultChromeBasePath: () => '',
    resolveProfilePath: () => {
      throw new NotImplementedError('Chrome import profile paths', platform, 'phase-8');
    },
    resolveProfileDataPaths: () => {
      throw new NotImplementedError('Chrome import profile paths', platform, 'phase-8');
    },
    getCookieImportSupport: () => ({
      encryptedStore: false,
      status: 'unsupported',
      message: `Chrome cookie import is unsupported on ${platform}.`,
    }),
    describeAccessError: () => null,
    getUnavailableStatus: (profilePath = '') => ({
      chromeFound: false,
      bookmarksFound: false,
      historyFound: false,
      cookiesFound: false,
      profilePath,
      cookiesImportSupported: false,
      cookiesImportStatus: `Chrome import is unsupported on ${platform}.`,
    }),
  };
}
