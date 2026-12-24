// Pure auth helpers — no vscode dependency so they can be unit-tested.

import { createDecipheriv, pbkdf2Sync } from 'crypto';

export interface CursorSession {
  /** Value of the WorkosCursorSessionToken cookie: `{userId}%3A%3A{jwt}` */
  cookieValue: string;
  userId: string;
  email?: string;
  source: 'ide' | 'manual';
}

export interface JwtPayload {
  sub?: string;
  exp?: number;
  [key: string]: unknown;
}

export function decodeJwtPayload(token: string): JwtPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

/** `auth0|user_XXXX` -> `user_XXXX` */
export function userIdFromSub(sub: string): string {
  const idx = sub.indexOf('|');
  return idx >= 0 ? sub.slice(idx + 1) : sub;
}

export function buildCookieValue(userId: string, token: string): string {
  return `${userId}%3A%3A${token}`;
}

/** Prefix Cursor 3.27+ puts on secrets it encrypts with Electron safeStorage. */
export const SAFE_STORAGE_PREFIX = 'cursor-safe-storage:v1:';

export function isSafeStorageValue(value: string): boolean {
  return value.startsWith(SAFE_STORAGE_PREFIX);
}

/**
 * The base64 payload behind the prefix is a Chromium OSCrypt blob: a 3-byte
 * version tag (`v10`, or `v11` on Linux with a keyring) followed by ciphertext.
 */
export interface SafeStorageBlob {
  version: string;
  ciphertext: Buffer;
}

export function parseSafeStorageValue(value: string): SafeStorageBlob | null {
  if (!isSafeStorageValue(value)) return null;
  const blob = Buffer.from(value.slice(SAFE_STORAGE_PREFIX.length).trim(), 'base64');
  if (blob.length <= 3) return null;
  const version = blob.subarray(0, 3).toString('latin1');
  if (!/^v1\d$/.test(version)) return null;
  return { version, ciphertext: blob.subarray(3) };
}

/**
 * macOS and Linux: AES-128-CBC, IV of 16 spaces, key = PBKDF2-SHA1 of the OS
 * secret with salt "saltysalt" (1003 iterations on macOS, 1 on Linux).
 * Windows: AES-256-GCM with the DPAPI-unwrapped key from `Local State`;
 * ciphertext is a 12-byte nonce, the encrypted data, then a 16-byte tag.
 */
export type SafeStorageKey =
  | { scheme: 'aes-128-cbc'; key: Buffer }
  | { scheme: 'aes-256-gcm'; key: Buffer };

export function deriveCbcKey(secret: string, iterations: number): SafeStorageKey {
  return { scheme: 'aes-128-cbc', key: pbkdf2Sync(secret, 'saltysalt', iterations, 16, 'sha1') };
}

/** Returns null on a wrong key or corrupt blob. */
export function decryptSafeStorageBlob(blob: SafeStorageBlob, key: SafeStorageKey): string | null {
  try {
    let plain: Buffer;
    if (key.scheme === 'aes-128-cbc') {
      const decipher = createDecipheriv('aes-128-cbc', key.key, Buffer.alloc(16, 0x20));
      plain = Buffer.concat([decipher.update(blob.ciphertext), decipher.final()]);
    } else {
      const nonce = blob.ciphertext.subarray(0, 12);
      const tag = blob.ciphertext.subarray(blob.ciphertext.length - 16);
      const data = blob.ciphertext.subarray(12, blob.ciphertext.length - 16);
      const decipher = createDecipheriv('aes-256-gcm', key.key, nonce);
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(data), decipher.final()]);
    }
    return plain.toString('utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Why a stored Cursor sign-in could not be turned into a usable token. */
export interface SignInProblem {
  /** locked: no key available. undecryptable: no key fits. unknown-format: Cursor changed it. */
  kind: 'locked' | 'undecryptable' | 'unknown-format';
  /** The storage scheme's tag only — never any part of the token. */
  format: string;
}

export function storedTokenFormat(value: string): string {
  return /^cursor-safe-storage:v\d{1,3}(?=:)/.exec(value)?.[0] ?? 'unrecognised';
}

export function describeSignInProblem(problem: SignInProblem, platform: string): string {
  if (problem.kind !== 'locked') {
    return "Can't read the sign-in this Cursor version stores. Please report it, or set a session token manually.";
  }
  const hint = platform === 'darwin'
    ? 'Allow access to "Cursor Safe Storage" when macOS asks, then click Refresh.'
    : platform === 'linux'
      ? 'Unlock your keyring (GNOME keyring also needs the secret-tool command), then click Refresh.'
      : 'Click Refresh to try again.';
  return `Couldn't unlock your Cursor sign-in. ${hint} Or set a session token manually.`;
}

/** A pre-filled GitHub issue the user reviews before sending. Holds no token or account data. */
export function signInIssueUrl(
  problem: SignInProblem,
  env: { extension: string; editor: string; platform: string },
): string {
  // encodeURIComponent, not URLSearchParams: its "+" for a space comes out
  // literally once VS Code has re-encoded the URI.
  const fields = {
    title: `Can't read Cursor sign-in (${problem.kind}, ${env.platform})`,
    body: [
      `- Extension: ${env.extension}`,
      `- Editor: ${env.editor}`,
      `- Platform: ${env.platform}`,
      `- Problem: ${problem.kind}`,
      `- Stored format: ${problem.format}`,
      '',
      'Anything else (Linux desktop, keyring, what changed recently):',
    ].join('\n'),
  };
  const query = Object.entries(fields).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return `https://github.com/iair0007/cursor-usage/issues/new?${query}`;
}

/**
 * Accepts what a user might paste for the manual fallback: the raw cookie
 * value (`user_x%3A%3Aey...` or `user_x::ey...`), a `name=value` pair, or a
 * bare JWT.
 */
export function normalizeManualToken(input: string): string | null {
  let v = input.trim();
  if (!v) return null;
  const eq = v.indexOf('=');
  if (v.toLowerCase().startsWith('workoscursorsessiontoken=')) v = v.slice(eq + 1).trim();
  v = v.replace(/::/g, '%3A%3A');
  if (v.includes('%3A%3A')) return v;
  // Bare JWT: derive the userId from its payload.
  const payload = decodeJwtPayload(v);
  if (payload?.sub) return buildCookieValue(userIdFromSub(payload.sub), v);
  return null;
}
