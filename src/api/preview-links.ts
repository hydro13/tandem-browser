/**
 * Signed preview links.
 *
 * Preview pages (`/preview/:id`) are opened in browser tabs, where the caller
 * cannot send an `Authorization: Bearer` header. Instead of leaving them
 * public, every preview URL handed out by the API carries a capability token
 * in the `pt` query parameter:
 *
 *   pt = base64url(HMAC-SHA256(secret, "preview:v1:<id>:<createdAt>"))
 *
 * - The token only grants read access to that one preview (page + meta).
 *   Creating, updating, deleting and listing previews still need a Bearer token.
 * - `createdAt` is part of the signed message, so a link stops working when its
 *   preview is deleted, even if a new preview later reuses the same id.
 * - The secret is derived from the local API token, so links survive restarts
 *   and are all revoked when `~/.tandem/api-token` is rotated.
 * - The `/previews/index` page has its own token, signed over a fixed label.
 */

import crypto from 'crypto';

export const PREVIEW_TOKEN_PARAM = 'pt';

const SECRET_LABEL = 'tandem-preview-links-v1';
const INDEX_MESSAGE = 'previews-index:v1';

let previewLinkSecret: Buffer | null = null;

/** Derive and store the signing secret. Called by the API server at startup. */
export function configurePreviewLinkSecret(apiToken: string): void {
  previewLinkSecret = crypto.createHmac('sha256', apiToken).update(SECRET_LABEL).digest();
}

function requireSecret(): Buffer {
  if (!previewLinkSecret) {
    throw new Error('Preview link secret is not configured');
  }
  return previewLinkSecret;
}

function sign(message: string): string {
  return crypto.createHmac('sha256', requireSecret()).update(message).digest('base64url');
}

function safeEqual(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Token for one preview, bound to its id and creation time. */
export function signPreviewToken(id: string, createdAt: string): string {
  return sign(`preview:v1:${id}:${createdAt}`);
}

/** Token for the browsable `/previews/index` page. */
export function signPreviewIndexToken(): string {
  return sign(INDEX_MESSAGE);
}

export function verifyPreviewToken(token: string, id: string, createdAt: string): boolean {
  if (!previewLinkSecret || !token) return false;
  return safeEqual(token, signPreviewToken(id, createdAt));
}

export function verifyPreviewIndexToken(token: string): boolean {
  if (!previewLinkSecret || !token) return false;
  return safeEqual(token, signPreviewIndexToken());
}

/** Append the preview token to a preview path or URL. */
export function withPreviewToken(urlOrPath: string, token: string): string {
  const separator = urlOrPath.includes('?') ? '&' : '?';
  return `${urlOrPath}${separator}${PREVIEW_TOKEN_PARAM}=${encodeURIComponent(token)}`;
}

/** Read the `pt` query value, ignoring repeated or non-string values. */
export function extractPreviewToken(query: unknown): string | null {
  if (!query || typeof query !== 'object') return null;
  const value = (query as Record<string, unknown>)[PREVIEW_TOKEN_PARAM];
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return null;
  return value;
}

export type PreviewLinkTarget =
  | { kind: 'preview'; id: string }
  | { kind: 'index' };

/**
 * Match the read-only preview routes that accept a signed link.
 * Only GET/HEAD on `/preview/:id`, `/preview/:id/meta` and `/previews/index`.
 */
export function matchPreviewLinkRoute(method: string, pathname: string): PreviewLinkTarget | null {
  if (method !== 'GET' && method !== 'HEAD') return null;
  if (pathname === '/previews/index') return { kind: 'index' };
  const match = /^\/preview\/([^/]+)(?:\/meta)?$/.exec(pathname);
  if (!match) return null;
  let id: string;
  try {
    id = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  return { kind: 'preview', id };
}

/** Test helper: clear the configured secret. */
export function resetPreviewLinkSecretForTests(): void {
  previewLinkSecret = null;
}
