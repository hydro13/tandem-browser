import https from 'https';
import fs from 'fs';
import path from 'path';
import { tandemDir } from '../../utils/paths';
import type { SecurityDB } from '../security-db';
import type { NetworkShield } from '../network-shield';
import type {
  BlocklistAuthKeyKind,
  BlocklistSourceFreshness,
  BlocklistSourceDefinition,
  BlocklistSourceUpdateResult,
  BlocklistValueType,
  CsvBlocklistRecordFilter,
  CsvBlocklistParser,
  JsonBlocklistRecordFilter,
  JsonBlocklistParser,
  ParsedBlocklistSource,
  UpdateResult,
} from '../types';
import { URL_LIST_SAFE_DOMAINS } from '../types';
import { createLogger } from '../../utils/logger';

const log = createLogger('BlocklistUpdater');

/** Download timeout in milliseconds */
const DOWNLOAD_TIMEOUT = 60_000;
const DEFAULT_CSV_DELIMITER = ',';

/**
 * Blocklist source definitions.
 *
 * Keep new browser-core sources limited to curated phishing, malware, and
 * malicious-infrastructure feeds. Ad/tracker mega-lists stay out of scope for
 * expansion, even if the parser can ingest them.
 */
export const BLOCKLIST_SOURCES: BlocklistSourceDefinition[] = [
  {
    name: 'urlhaus',
    url: 'https://urlhaus-api.abuse.ch/v2/files/exports/{authKey}/recent.csv',
    parser: {
      type: 'csv',
      column: 'url',
      hasHeader: true,
      valueType: 'url',
      filters: [
        { column: 'url_status', equals: 'online' },
      ],
    },
    category: 'malware',
    cacheFileName: 'urlhaus-recent.csv',
    refreshTier: 'hourly',
    signal: 'high',
    scope: 'core_security',
    authKey: 'abusech',
  },
  {
    name: 'phishing',
    url: 'https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/master/phishing-domains-ACTIVE.txt',
    parser: { type: 'domain_list' },
    category: 'phishing',
    cacheFileName: 'phishing.txt',
    refreshTier: 'daily',
    signal: 'curated',
    scope: 'core_security',
  },
  {
    name: 'openphish',
    url: 'https://raw.githubusercontent.com/openphish/public_feed/refs/heads/main/feed.txt',
    parser: { type: 'url_list' },
    category: 'phishing',
    cacheFileName: 'openphish.txt',
    refreshTier: 'daily',
    signal: 'high',
    scope: 'core_security',
  },
  {
    name: 'certpl',
    url: 'https://hole.cert.pl/domains/v2/domains.txt',
    parser: { type: 'domain_list' },
    category: 'phishing',
    cacheFileName: 'certpl-domains.txt',
    refreshTier: 'hourly',
    signal: 'high',
    scope: 'core_security',
  },
  {
    name: 'threatfox-domains',
    url: 'https://threatfox-api.abuse.ch/v2/files/exports/{authKey}/recent.csv',
    parser: {
      type: 'csv',
      column: 'ioc_value',
      hasHeader: true,
      valueType: 'domain',
      filters: [
        { column: 'ioc_type', equals: 'domain' },
        { column: 'confidence_level', min: 75 },
      ],
    },
    category: 'malware',
    cacheFileName: 'threatfox-domains.csv',
    refreshTier: 'hourly',
    signal: 'high',
    scope: 'core_security',
    authKey: 'abusech',
  },
  {
    name: 'threatfox-urls',
    url: 'https://threatfox-api.abuse.ch/v2/files/exports/{authKey}/recent.csv',
    parser: {
      type: 'csv',
      column: 'ioc_value',
      hasHeader: true,
      valueType: 'url',
      filters: [
        { column: 'ioc_type', equals: 'url' },
        { column: 'confidence_level', min: 75 },
      ],
    },
    category: 'malware',
    cacheFileName: 'threatfox-urls.csv',
    refreshTier: 'hourly',
    signal: 'high',
    scope: 'core_security',
    authKey: 'abusech',
  },
  {
    name: 'stevenblack',
    url: 'https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts',
    parser: { type: 'hosts_file' },
    category: 'tracker',
    cacheFileName: 'hosts.txt',
    refreshTier: 'weekly',
    signal: 'legacy',
    scope: 'legacy_carryover',
  },
];

/**
 * Cache files written by earlier versions of the manifest. They are removed so
 * NetworkShield hydration never loads data from a retired feed again.
 */
const RETIRED_CACHE_FILE_NAMES = ['urlhaus.txt'];

const AUTH_KEY_PLACEHOLDER = '{authKey}';

/**
 * Where each credential kind is read from: an environment variable first, then
 * a single-line file under ~/.tandem/security/. abuse.ch keys are free but tied
 * to one account (https://auth.abuse.ch), so Tandem never ships one.
 */
const AUTH_KEY_LOCATIONS: Record<BlocklistAuthKeyKind, { envVar: string; fileName: string }> = {
  abusech: { envVar: 'TANDEM_ABUSECH_AUTH_KEY', fileName: 'abusech-auth-key' },
};

/**
 * Fixed user-facing messages, kept apart from the credential lookup so nothing
 * derived from a credential ever reaches logs or API responses.
 */
const MISSING_CREDENTIAL_MESSAGES: Record<BlocklistAuthKeyKind, string> = {
  abusech: 'No abuse.ch Auth-Key configured (set TANDEM_ABUSECH_AUTH_KEY or ~/.tandem/security/abusech-auth-key)',
};

/**
 * Resolve the configured credential for a source kind, or null when none is set.
 * Read on every call so a newly added key takes effect without a restart.
 */
export function resolveBlocklistAuthKey(kind: BlocklistAuthKeyKind): string | null {
  const location = AUTH_KEY_LOCATIONS[kind];
  const fromEnv = process.env[location.envVar]?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  try {
    const fromFile = fs.readFileSync(tandemDir('security', location.fileName), 'utf-8').trim();
    return fromFile || null;
  } catch {
    return null;
  }
}

/**
 * Why a source cannot run right now, or null when it is enabled.
 */
export function getBlocklistSourceDisabledReason(source: BlocklistSourceDefinition): string | null {
  if (!source.authKey || resolveBlocklistAuthKey(source.authKey)) {
    return null;
  }
  return MISSING_CREDENTIAL_MESSAGES[source.authKey];
}

export function isBlocklistSourceEnabled(source: BlocklistSourceDefinition): boolean {
  return getBlocklistSourceDisabledReason(source) === null;
}

/**
 * Build the download URL for a source, filling in its credential.
 */
function resolveSourceUrl(source: BlocklistSourceDefinition): string {
  if (!source.authKey) {
    return source.url;
  }
  const key = resolveBlocklistAuthKey(source.authKey);
  if (!key) {
    throw new Error(MISSING_CREDENTIAL_MESSAGES[source.authKey]);
  }
  return source.url.replace(AUTH_KEY_PLACEHOLDER, encodeURIComponent(key));
}

/**
 * Parse a downloaded or cached source using the parser configuration declared
 * on the source manifest.
 */
export function parseBlocklistContent(
  source: BlocklistSourceDefinition,
  content: string,
): ParsedBlocklistSource {
  switch (source.parser.type) {
    case 'hosts_file':
      return parseHostsFile(content);
    case 'domain_list':
      return parseDomainList(content);
    case 'url_list':
      return parseUrlList(content);
    case 'json':
      return parseJsonFeed(content, source.parser);
    case 'csv':
      return parseCsvFeed(content, source.parser);
  }
}

/**
 * Read and parse a cached source file with the same source manifest used by the
 * updater.
 */
export function parseBlocklistFile(
  source: BlocklistSourceDefinition,
  filePath: string,
): ParsedBlocklistSource {
  return parseBlocklistContent(source, fs.readFileSync(filePath, 'utf-8'));
}

/**
 * BlocklistUpdater — Automated blocklist download and refresh.
 *
 * Downloads blocklists from the configured sources, parses them through the
 * shared parser layer, syncs to DB, and triggers NetworkShield.reload() to
 * refresh the in-memory Set.
 *
 * Data is stored in ~/.tandem/security/blocklists/ (NOT in src/).
 */
export class BlocklistUpdater {
  private db: SecurityDB;
  private shield: NetworkShield;
  private dataDir: string;

  constructor(db: SecurityDB, shield: NetworkShield) {
    this.db = db;
    this.shield = shield;
    this.dataDir = tandemDir('security', 'blocklists');
    fs.mkdirSync(this.dataDir, { recursive: true });
  }

  /**
   * Update all blocklist sources: download, parse, sync to DB, reload shield.
   */
  async update(): Promise<UpdateResult> {
    this.purgeDisabledSources();
    return this.updateSources(BLOCKLIST_SOURCES.filter(isBlocklistSourceEnabled));
  }

  /**
   * Update only the sources that are currently due based on their refresh tier.
   */
  async updateDueSources(now = Date.now()): Promise<UpdateResult> {
    this.purgeDisabledSources();
    const dueSources = this.getSourceStatuses(now)
      .filter((status) => status.due)
      .map((status) => this.getSourceDefinition(status.name));

    return this.updateSources(dueSources);
  }

  getSourceStatuses(now = Date.now()): BlocklistSourceFreshness[] {
    return this.db.getBlocklistSourceFreshnessSnapshot(BLOCKLIST_SOURCES, now).map((status) => {
      const disabledReason = getBlocklistSourceDisabledReason(this.getSourceDefinition(status.name));
      return {
        ...status,
        due: disabledReason === null && status.due,
        enabled: disabledReason === null,
        disabledReason,
      };
    });
  }

  /**
   * Remove stored entries and cache files of sources that cannot run (missing
   * credential) and of retired feeds, so stale data stops blocking requests.
   * A source that is enabled but fails transiently keeps its last good data.
   */
  purgeDisabledSources(): void {
    for (const fileName of RETIRED_CACHE_FILE_NAMES) {
      this.removeCacheFile(fileName);
    }

    for (const source of BLOCKLIST_SOURCES) {
      if (isBlocklistSourceEnabled(source)) continue;
      this.db.syncBlocklistSource(source.name, [], source.category);
      if (this.removeCacheFile(source.cacheFileName)) {
        log.info(`${source.name}: disabled (no auth key), cached and stored entries purged`);
      }
    }
  }

  private removeCacheFile(fileName: string): boolean {
    const filePath = path.join(this.dataDir, fileName);
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    return true;
  }

  hasDueSources(now = Date.now()): boolean {
    return this.getSourceStatuses(now).some((status) => status.due);
  }

  private async updateSources(sources: BlocklistSourceDefinition[]): Promise<UpdateResult> {
    const results: UpdateResult = { sources: [], totalAdded: 0, totalRemoved: 0, errors: [] };
    let shouldReloadShield = false;

    for (const source of sources) {
      const attemptedAt = new Date().toISOString();
      const previousStatus = this.db.getBlocklistSourceFreshness(source);
      this.db.setBlocklistSourceFreshness(source.name, {
        lastAttempted: attemptedAt,
      });

      try {
        log.info(`Downloading ${source.name} from ${source.url}...`);
        const content = await this.download(resolveSourceUrl(source));
        const filePath = path.join(this.dataDir, source.cacheFileName);
        fs.writeFileSync(filePath, content);

        const parsed = parseBlocklistContent(source, content);
        const added = this.db.syncBlocklistSource(source.name, parsed.domains, source.category);
        const completedAt = new Date().toISOString();
        this.db.setBlocklistSourceFreshness(source.name, {
          lastAttempted: attemptedAt,
          lastUpdated: completedAt,
          lastError: null,
          consecutiveFailures: 0,
        });
        results.sources.push(this.createSourceResult(source, parsed.domains.length, added, true, null));
        results.totalAdded += added;
        shouldReloadShield = true;
        log.info(`${source.name}: ${parsed.domains.length} domains parsed, ${added} synced to DB`);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        results.errors.push(`${source.name}: ${errMsg}`);
        this.db.setBlocklistSourceFreshness(source.name, {
          lastAttempted: attemptedAt,
          lastError: errMsg,
          consecutiveFailures: previousStatus.consecutiveFailures + 1,
        });
        results.sources.push(this.createSourceResult(source, 0, 0, false, errMsg));
        log.error(`Failed to update ${source.name}:`, errMsg);
      }
    }

    if (shouldReloadShield) {
      this.shield.reload();
      this.db.setBlocklistMeta('lastUpdated', new Date().toISOString());
      log.info(`NetworkShield reloaded. Total added: ${results.totalAdded}, errors: ${results.errors.length}`);
    } else if (sources.length > 0) {
      log.info(`Blocklist update finished with no successful source refreshes. Errors: ${results.errors.length}`);
    }

    return results;
  }

  private getSourceDefinition(sourceName: string): BlocklistSourceDefinition {
    const source = BLOCKLIST_SOURCES.find((candidate) => candidate.name === sourceName);
    if (!source) {
      throw new Error(`Unknown blocklist source: ${sourceName}`);
    }
    return source;
  }

  private createSourceResult(
    source: BlocklistSourceDefinition,
    domains: number,
    added: number,
    success: boolean,
    error: string | null,
  ): BlocklistSourceUpdateResult {
    return {
      name: source.name,
      refreshTier: source.refreshTier,
      domains,
      added,
      success,
      error,
    };
  }

  /**
   * Simple HTTPS GET with timeout. Follows redirects (up to 3).
   */
  private download(url: string, redirects = 0): Promise<string> {
    if (redirects > 3) {
      return Promise.reject(new Error('Too many redirects'));
    }

    return new Promise((resolve, reject) => {
      const req = https.get(url, { timeout: DOWNLOAD_TIMEOUT }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          resolve(this.download(res.headers.location, redirects + 1));
          return;
        }

        if (res.statusCode && res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }

        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        res.on('error', reject);
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Download timeout'));
      });
      req.on('error', reject);
    });
  }
}

function createParsedBlocklistSource(): ParsedBlocklistSource {
  return { domains: [], blockedIpOrigins: [], skipped: 0 };
}

function parseHostsFile(content: string): ParsedBlocklistSource {
  const result = createParsedBlocklistSource();
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2 && (parts[0] === '0.0.0.0' || parts[0] === '127.0.0.1')) {
      const domain = normalizeDomainCandidate(parts[1]);
      if (domain && domain !== 'localhost') {
        result.domains.push(domain);
      }
    }
  }
  return result;
}

function parseDomainList(content: string): ParsedBlocklistSource {
  const result = createParsedBlocklistSource();
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const domain = normalizeDomainCandidate(line);
    if (domain && !line.trim().startsWith('#') && !line.trim().startsWith('//')) {
      result.domains.push(domain);
    }
  }
  return result;
}

function parseUrlList(content: string): ParsedBlocklistSource {
  const result = createParsedBlocklistSource();
  const seenDomains = new Set<string>();
  const seenIpOrigins = new Set<string>();
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    addUrlValue(result, trimmed, seenDomains, seenIpOrigins);
  }
  return result;
}

function parseJsonFeed(content: string, parser: JsonBlocklistParser): ParsedBlocklistSource {
  const parsed = JSON.parse(content) as unknown;
  const result = createParsedBlocklistSource();
  const seenDomains = new Set<string>();
  const seenIpOrigins = new Set<string>();
  const valueType = parser.valueType ?? 'domain';
  const records = resolveJsonRecords(parsed, parser.recordPath);

  for (const record of records) {
    if (!matchesJsonFilters(record, parser.filters)) {
      continue;
    }

    const values = parser.fieldPaths && parser.fieldPaths.length > 0
      ? parser.fieldPaths.flatMap((fieldPath) => resolveJsonPathValues(record, fieldPath))
      : [record];
    for (const value of values) {
      addConfiguredValue(result, value, valueType, seenDomains, seenIpOrigins);
    }
  }

  return result;
}

function parseCsvFeed(content: string, parser: CsvBlocklistParser): ParsedBlocklistSource {
  const requiresHeader = csvParserRequiresHeader(parser);
  if ((parser.hasHeader ?? requiresHeader) === false && requiresHeader) {
    throw new Error('CSV parser for string columns or filters requires a header row');
  }

  const result = createParsedBlocklistSource();
  const seenDomains = new Set<string>();
  const seenIpOrigins = new Set<string>();
  const delimiter = parser.delimiter ?? DEFAULT_CSV_DELIMITER;
  const hasHeader = parser.hasHeader ?? requiresHeader;
  const valueType = parser.valueType ?? 'domain';
  const lines = content.split(/\r?\n/);
  let columnIndex = typeof parser.column === 'number' ? parser.column : null;
  let resolvedFilters = hasHeader ? [] : resolveCsvFilters(parser.filters);
  let headerProcessed = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (!headerProcessed && hasHeader) {
      const header = tryParseCsvHeader(trimmed, delimiter, parser);
      if (header) {
        columnIndex = header.columnIndex;
        resolvedFilters = header.filters;
        headerProcessed = true;
      }
      continue;
    }

    if (trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    const cells = parseCsvLine(line, delimiter);
    headerProcessed = true;
    if (columnIndex === null || columnIndex < 0 || columnIndex >= cells.length) continue;
    if (!matchesCsvFilters(cells, resolvedFilters)) continue;
    addConfiguredValue(result, cells[columnIndex], valueType, seenDomains, seenIpOrigins);
  }

  if (hasHeader && !headerProcessed) {
    throw new Error('CSV header row not found');
  }

  return result;
}

function addConfiguredValue(
  result: ParsedBlocklistSource,
  value: unknown,
  valueType: BlocklistValueType,
  seenDomains: Set<string>,
  seenIpOrigins: Set<string>,
): void {
  if (typeof value !== 'string') return;

  if (valueType === 'url') {
    addUrlValue(result, value, seenDomains, seenIpOrigins);
    return;
  }

  const domain = normalizeDomainCandidate(value);
  if (!domain || seenDomains.has(domain)) return;
  seenDomains.add(domain);
  result.domains.push(domain);
}

function addUrlValue(
  result: ParsedBlocklistSource,
  value: string,
  seenDomains: Set<string>,
  seenIpOrigins: Set<string>,
): void {
  try {
    const url = new URL(value.trim());
    const domain = normalizeDomainCandidate(url.hostname);
    if (!domain || seenDomains.has(domain)) return;
    if (isSafeUrlListDomain(domain)) {
      result.skipped++;
      return;
    }

    seenDomains.add(domain);
    result.domains.push(domain);

    if (isRawIpHost(domain)) {
      const origin = url.host.toLowerCase();
      if (!seenIpOrigins.has(origin)) {
        seenIpOrigins.add(origin);
        result.blockedIpOrigins.push(origin);
      }
    }
  } catch {
    // Not a valid URL, skip
  }
}

function normalizeDomainCandidate(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  if (!normalized || normalized.includes(' ') || !normalized.includes('.')) {
    return null;
  }
  return normalized;
}

function isSafeUrlListDomain(domain: string): boolean {
  if (URL_LIST_SAFE_DOMAINS.has(domain)) {
    return true;
  }

  const parts = domain.split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    if (URL_LIST_SAFE_DOMAINS.has(parts.slice(i).join('.'))) {
      return true;
    }
  }

  return false;
}

function isRawIpHost(domain: string): boolean {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(domain) || /^\[[\da-fA-F:]+\]$/.test(domain);
}

function matchesJsonFilters(record: unknown, filters?: JsonBlocklistRecordFilter[]): boolean {
  if (!filters || filters.length === 0) {
    return true;
  }

  return filters.every((filter) => resolveJsonPathValues(record, filter.fieldPath)
    .some((value) => matchesFilterValue(value, filter)));
}

interface ResolvedCsvFilter extends Omit<CsvBlocklistRecordFilter, 'column'> {
  columnIndex: number;
}

function csvParserRequiresHeader(parser: CsvBlocklistParser): boolean {
  return typeof parser.column === 'string'
    || (parser.filters?.some((filter) => typeof filter.column === 'string') ?? false);
}

interface ParsedCsvHeader {
  columnIndex: number;
  filters: ResolvedCsvFilter[];
}

function tryParseCsvHeader(line: string, delimiter: string, parser: CsvBlocklistParser): ParsedCsvHeader | null {
  const candidate = unwrapCsvHeaderLine(line);
  if (!candidate) {
    return null;
  }

  const cells = parseCsvLine(candidate, delimiter);
  try {
    return {
      columnIndex: resolveCsvColumnIndex(cells, parser.column),
      filters: resolveCsvFilters(parser.filters, cells),
    };
  } catch {
    return null;
  }
}

function unwrapCsvHeaderLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith('#')) {
    return trimmed.replace(/^#+\s*/, '');
  }

  if (trimmed.startsWith('//')) {
    return trimmed.replace(/^\/\/+\s*/, '');
  }

  return trimmed;
}

function resolveCsvFilters(filters?: CsvBlocklistRecordFilter[], header?: string[]): ResolvedCsvFilter[] {
  if (!filters || filters.length === 0) {
    return [];
  }

  return filters.map((filter) => ({
    columnIndex: resolveCsvColumnIndex(header ?? [], filter.column),
    equals: filter.equals,
    oneOf: filter.oneOf,
    min: filter.min,
  }));
}

function matchesCsvFilters(cells: string[], filters: ResolvedCsvFilter[]): boolean {
  if (filters.length === 0) {
    return true;
  }

  return filters.every((filter) => {
    if (filter.columnIndex < 0 || filter.columnIndex >= cells.length) {
      return false;
    }
    return matchesFilterValue(cells[filter.columnIndex], filter);
  });
}

function matchesFilterValue(
  value: unknown,
  filter: Pick<JsonBlocklistRecordFilter, 'equals' | 'oneOf' | 'min'>,
): boolean {
  const comparable = normalizeFilterComparable(value);
  if (comparable === null) {
    return false;
  }

  if (filter.equals !== undefined && !filterValuesEqual(comparable, filter.equals)) {
    return false;
  }

  if (filter.oneOf && filter.oneOf.length > 0 && !filter.oneOf.some((candidate) => filterValuesEqual(comparable, candidate))) {
    return false;
  }

  if (filter.min !== undefined) {
    const numericValue = typeof comparable === 'number' ? comparable : Number(comparable);
    if (!Number.isFinite(numericValue) || numericValue < filter.min) {
      return false;
    }
  }

  return true;
}

function normalizeFilterComparable(value: unknown): string | number | boolean | null {
  if (typeof value === 'string') {
    return value.trim();
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  return null;
}

function filterValuesEqual(left: string | number | boolean, right: string | number | boolean): boolean {
  return String(left) === String(right);
}

function resolveJsonRecords(value: unknown, recordPath?: string): unknown[] {
  if (!recordPath) {
    return Array.isArray(value) ? value : [value];
  }
  return resolveJsonPathValues(value, recordPath).flatMap(flattenJsonValues);
}

function resolveJsonPathValues(value: unknown, pathExpression: string): unknown[] {
  const segments = pathExpression.split('.').filter(Boolean);
  return getJsonPathValues(value, segments);
}

function getJsonPathValues(value: unknown, segments: string[]): unknown[] {
  if (segments.length === 0) {
    return flattenJsonValues(value);
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => getJsonPathValues(item, segments));
  }

  if (!value || typeof value !== 'object') {
    return [];
  }

  const [current, ...rest] = segments;
  return getJsonPathValues((value as Record<string, unknown>)[current], rest);
}

function flattenJsonValues(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenJsonValues(item));
  }
  return [value];
}

function resolveCsvColumnIndex(header: string[], column: string | number): number {
  if (typeof column === 'number') return column;
  const index = header.findIndex((cell) => cell.trim() === column);
  if (index === -1) {
    throw new Error(`CSV column "${column}" not found`);
  }
  return index;
}

function parseCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') {
      const nextChar = line[index + 1];
      if (inQuotes && nextChar === '"') {
        current += '"';
        index++;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }

    if (char === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = '';
      continue;
    }

    current += char;
  }

  cells.push(current.trim());
  return cells;
}
