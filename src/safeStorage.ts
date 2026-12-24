// Turns whatever Cursor stored under `cursorAuth/accessToken` into a usable
// JWT. No vscode dependency, and every OS call goes through `deps`, so each
// platform's lookup can be unit-tested from any platform.

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  SafeStorageBlob,
  SafeStorageKey,
  SignInProblem,
  decodeJwtPayload,
  decryptSafeStorageBlob,
  deriveCbcKey,
  parseSafeStorageValue,
  storedTokenFormat,
} from './authCore';

export interface CommandResult {
  /** Exit status, or an errno string such as `ENOENT` when it never ran. */
  code: number | string;
  stdout: string;
}

export interface SafeStorageDeps {
  platform: NodeJS.Platform;
  run(file: string, args: string[], env?: Record<string, string>): Promise<CommandResult>;
  readFile(file: string): string;
}

export type StoredToken = { token: string } | { problem: SignInProblem };

type Logger = (msg: string) => void;

const MAC_SERVICE = 'Cursor Safe Storage';
const MAC_ACCOUNTS = ['Cursor Key', 'Cursor'];
/** `security` exit status for "no such item". Anything else is a refusal. */
const MAC_ITEM_NOT_FOUND = 44;

const LIBSECRET_APPLICATIONS = ['cursor', 'Cursor'];
/**
 * `[folder, entry]`. Cursor 3.36 on KDE creates both pairs, but only the
 * Chromium one (inherited by every Electron app) opens its token. Don't drop it
 * for looking generic; the Cursor pair is kept in case another build swaps them.
 */
const KWALLET_ENTRIES: Array<[string, string]> = [
  ['Chromium Keys', 'Chromium Safe Storage'],
  ['Cursor Keys', 'Cursor Safe Storage'],
];

async function networkWallet(deps: SafeStorageDeps): Promise<string> {
  for (const version of ['6', '5']) {
    const reply = await deps.run('dbus-send', [
      '--session', '--print-reply=literal', `--dest=org.kde.kwalletd${version}`,
      `/modules/kwalletd${version}`, 'org.kde.KWallet.networkWallet',
    ]);
    if (reply.code === 0 && reply.stdout.trim()) return reply.stdout.trim();
  }
  return 'kdewallet';
}

/**
 * The AES key sits in `<Cursor user data>/Local State` as base64 of "DPAPI"
 * followed by a DPAPI blob that only the current Windows user can unwrap.
 */
async function windowsKey(dbPath: string, deps: SafeStorageDeps, log: Logger): Promise<SafeStorageKey | null> {
  const localStatePath = path.join(path.dirname(dbPath), '..', '..', 'Local State');
  let wrapped: Buffer;
  try {
    const localState = JSON.parse(deps.readFile(localStatePath));
    wrapped = Buffer.from(String(localState?.os_crypt?.encrypted_key ?? ''), 'base64');
  } catch (e) {
    log(`Could not read ${localStatePath}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  if (wrapped.subarray(0, 5).toString('latin1') !== 'DPAPI') return null;

  const script =
    'Add-Type -AssemblyName System.Security; [Convert]::ToBase64String(' +
    '[Security.Cryptography.ProtectedData]::Unprotect(' +
    "[Convert]::FromBase64String($env:CURSOR_USAGE_DPAPI_BLOB), $null, 'CurrentUser'))";
  const unwrapped = await deps.run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { CURSOR_USAGE_DPAPI_BLOB: wrapped.subarray(5).toString('base64') },
  );
  const key = unwrapped.code === 0 ? Buffer.from(unwrapped.stdout.trim(), 'base64') : null;
  return key?.length === 32 ? { scheme: 'aes-256-gcm', key } : null;
}

/**
 * Every key that might open the value, cheapest and likeliest first. Lazy, so
 * a secret store is only asked once the candidates before it have failed —
 * each question can be a prompt on the user's screen.
 */
async function* candidateKeys(
  version: string,
  dbPath: string,
  deps: SafeStorageDeps,
  log: Logger,
): AsyncGenerator<SafeStorageKey> {
  if (deps.platform === 'darwin') {
    for (const account of MAC_ACCOUNTS) {
      const found = await deps.run('security', ['find-generic-password', '-s', MAC_SERVICE, '-a', account, '-w']);
      if (found.code === 0 && found.stdout.trim()) {
        yield deriveCbcKey(found.stdout.trim(), 1003);
      } else if (found.code !== MAC_ITEM_NOT_FOUND) {
        log(`Keychain access to "${MAC_SERVICE}" was refused or failed (${found.code}).`);
        return;
      }
    }
  } else if (deps.platform === 'win32') {
    const key = await windowsKey(dbPath, deps, log);
    if (key) yield key;
  } else if (deps.platform === 'linux') {
    // v10 means Cursor found no keyring and used Chromium's fixed secret.
    if (version === 'v10') {
      yield deriveCbcKey('peanuts', 1);
      return;
    }
    for (const application of LIBSECRET_APPLICATIONS) {
      const found = await deps.run('secret-tool', ['lookup', 'application', application]);
      if (found.code === 'ENOENT') {
        log('secret-tool is not installed (package libsecret-tools or libsecret).');
        break;
      }
      if (found.code === 0 && found.stdout.trim()) yield deriveCbcKey(found.stdout.trim(), 1);
    }
    const wallet = await networkWallet(deps);
    for (const [folder, entry] of KWALLET_ENTRIES) {
      for (const bin of ['kwallet-query', 'kwallet-query6']) {
        const found = await deps.run(bin, ['-r', entry, '-f', folder, wallet]);
        const secret = found.stdout.trim();
        // kwallet-query exits 0 and prints a sentence when the entry is
        // missing. The real secret is base64, so it has no spaces.
        if (found.code === 0 && secret && !/\s/.test(secret)) yield deriveCbcKey(secret, 1);
      }
    }
  }
}

function openWith(blob: SafeStorageBlob, key: SafeStorageKey): string | null {
  const token = decryptSafeStorageBlob(blob, key);
  // A wrong CBC key can survive the padding check, so require a real JWT.
  return token && decodeJwtPayload(token)?.sub ? token : null;
}

export function createSafeStorageReader(deps: SafeStorageDeps) {
  const keys = new Map<string, SafeStorageKey>();
  const failures = new Map<string, SignInProblem>();
  const inflight = new Map<string, Promise<StoredToken>>();

  async function unlock(blob: SafeStorageBlob, format: string, cacheKey: string, dbPath: string, log: Logger): Promise<StoredToken> {
    let sawKey = false;
    for await (const key of candidateKeys(blob.version, dbPath, deps, log)) {
      sawKey = true;
      const token = openWith(blob, key);
      if (token) {
        keys.set(cacheKey, key);
        log(`Opened the encrypted Cursor sign-in (${deps.platform}, ${blob.version}).`);
        return { token };
      }
    }
    const problem: SignInProblem = { kind: sawKey ? 'undecryptable' : 'locked', format };
    failures.set(cacheKey, problem);
    log(sawKey
      ? `No key from the OS secret store opened the Cursor access token (${deps.platform}, ${blob.version}).`
      : `Could not read Cursor's safe-storage key from the OS secret store (${deps.platform}, ${blob.version}).`);
    return { problem };
  }

  return {
    async read(stored: string, dbPath: string, log: Logger): Promise<StoredToken> {
      if (decodeJwtPayload(stored)?.sub) return { token: stored };

      const format = storedTokenFormat(stored);
      const blob = parseSafeStorageValue(stored);
      if (!blob) {
        log(`Cursor access token is in a format this version does not understand (${format}).`);
        return { problem: { kind: 'unknown-format', format } };
      }

      const cacheKey = `${dbPath}|${blob.version}`;
      const cached = keys.get(cacheKey);
      if (cached) {
        const token = openWith(blob, cached);
        if (token) return { token };
        keys.delete(cacheKey);
      }

      const failed = failures.get(cacheKey);
      if (failed) return { problem: failed };

      // The status bar and dashboard load together; they share one unlock so
      // the user sees one prompt.
      let pending = inflight.get(cacheKey);
      if (!pending) {
        pending = unlock(blob, format, cacheKey, dbPath, log).finally(() => inflight.delete(cacheKey));
        inflight.set(cacheKey, pending);
      }
      return pending;
    },

    /** Forget refusals, so an explicit Refresh asks the secret store again. */
    retry(): void {
      failures.clear();
    },
  };
}

export const safeStorage = createSafeStorageReader({
  platform: process.platform,
  run: (file, args, env) =>
    new Promise((resolve) => {
      execFile(
        file,
        args,
        { timeout: 60_000, env: { ...process.env, ...env }, windowsHide: true },
        (err, stdout) => resolve({ code: err ? (err as NodeJS.ErrnoException).code ?? 'killed' : 0, stdout }),
      );
    }),
  readFile: (file) => fs.readFileSync(file, 'utf8'),
});
