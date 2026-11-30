/**
 * Desktop license state stored below Electron's userData directory.
 *
 * The activation code is signed and machine-bound, so the file is not secret;
 * its integrity is enforced by Ed25519 verification on every startup. A
 * monotonic last-seen timestamp makes a clock rollback detectable while the
 * license is still valid.
 */

import { chmod, lstat, mkdir, open, readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import {
  MAX_DESKTOP_LICENSE_CODE_LENGTH,
  normalizeDesktopLicenseCode,
  verifyDesktopLicenseCode,
  type DesktopLicenseClaims,
  type DesktopLicenseInvalidReason,
} from './desktop-license-codec.ts'
import { DESKTOP_LICENSE_PUBLIC_KEY_SPKI } from './desktop-license-public-key.ts'

/** Relative location of the stored activation code. */
export const DESKTOP_LICENSE_RELATIVE_PATH = join('license', 'activation.key')
/** Relative location of the monotonic clock state. */
export const DESKTOP_LICENSE_CLOCK_RELATIVE_PATH = join('license', 'last-seen.json')
/** Refuse oversized activation files before parsing them. */
export const MAX_DESKTOP_LICENSE_FILE_BYTES = MAX_DESKTOP_LICENSE_CODE_LENGTH * 2
/** Bound the tiny clock state document. */
export const MAX_DESKTOP_LICENSE_CLOCK_BYTES = 512
/** Allow ordinary clock corrections without treating them as tampering. */
export const DESKTOP_LICENSE_CLOCK_ROLLBACK_TOLERANCE_MS = 24 * 60 * 60 * 1000

const PRIVATE_DIRECTORY_MODE = 0o700
const PRIVATE_FILE_MODE = 0o600
const CLOCK_STATE_VERSION = 1

/** Reasons shown by the activation window, including the clock guard. */
export type DesktopLicenseStateInvalidReason =
  | DesktopLicenseInvalidReason
  | 'clock-rollback'

/** One validated or rejected license read. */
export type DesktopLicenseState =
  | { readonly status: 'valid'; readonly claims: DesktopLicenseClaims }
  | { readonly status: 'missing' }
  | {
      readonly status: 'invalid'
      readonly reason: DesktopLicenseStateInvalidReason
      readonly claims?: DesktopLicenseClaims
    }

/** Inputs for reading or activating a license. */
export interface DesktopLicensePathOptions {
  readonly machineCode: string
  /** Test-only override; packaged builds always use the embedded public key. */
  readonly publicKey?: string
  readonly now?: number
}

/** Return the exact private activation path for one userData directory. */
export function desktopLicensePath(userDataDirectory: string): string {
  return resolveUserDataPath(userDataDirectory, DESKTOP_LICENSE_RELATIVE_PATH)
}

/** Return the exact clock-state path for one userData directory. */
export function desktopLicenseClockPath(userDataDirectory: string): string {
  return resolveUserDataPath(userDataDirectory, DESKTOP_LICENSE_CLOCK_RELATIVE_PATH)
}

/**
 * Whether this process must show the activation window.
 *
 * Packaged builds always enforce the license. Development builds are left
 * usable for plugin work unless `DSH_DESKTOP_LICENSE_ENFORCE=1` explicitly asks
 * for the gate.
 */
export function shouldEnforceDesktopLicense(options: {
  readonly isPackaged: boolean
  readonly environment?: Readonly<Record<string, string | undefined>>
}): boolean {
  const environment = options.environment ?? process.env
  return options.isPackaged || environment.DSH_DESKTOP_LICENSE_ENFORCE === '1'
}

/** Read and validate the activation code without modifying it. */
export async function readDesktopLicenseState(
  userDataDirectory: string,
  options: DesktopLicensePathOptions,
): Promise<DesktopLicenseState> {
  const stored = await readStoredLicenseCode(desktopLicensePath(userDataDirectory))
  if (stored.status === 'missing') return { status: 'missing' }
  if (stored.status === 'unreadable') return { status: 'invalid', reason: 'malformed' }
  const now = options.now ?? Date.now()
  const verification = verifyDesktopLicenseCode(stored.code, {
    machineCode: options.machineCode,
    publicKey: options.publicKey ?? DESKTOP_LICENSE_PUBLIC_KEY_SPKI,
    now,
  })
  if (verification.status !== 'valid') return verification
  const previous = await readClockState(desktopLicenseClockPath(userDataDirectory))
  if (previous !== undefined && now + DESKTOP_LICENSE_CLOCK_ROLLBACK_TOLERANCE_MS < previous) {
    return { status: 'invalid', reason: 'clock-rollback', claims: verification.claims }
  }
  await writeClockState(desktopLicenseClockPath(userDataDirectory), Math.max(now, previous ?? 0))
  return verification
}

/**
 * Verify and persist one activation code.
 *
 * The code is written only after the signature, machine binding, expiry, and
 * clock guard all pass. A rejected paste leaves the previous valid file alone.
 */
export async function activateDesktopLicense(
  userDataDirectory: string,
  code: string,
  options: DesktopLicensePathOptions,
): Promise<DesktopLicenseState> {
  const normalized = normalizeDesktopLicenseCode(code)
  if (normalized === undefined) return { status: 'invalid', reason: 'malformed' }
  const now = options.now ?? Date.now()
  const verification = verifyDesktopLicenseCode(normalized, {
    machineCode: options.machineCode,
    publicKey: options.publicKey ?? DESKTOP_LICENSE_PUBLIC_KEY_SPKI,
    now,
  })
  if (verification.status !== 'valid') return verification
  const previous = await readClockState(desktopLicenseClockPath(userDataDirectory))
  if (previous !== undefined && now + DESKTOP_LICENSE_CLOCK_ROLLBACK_TOLERANCE_MS < previous) {
    return { status: 'invalid', reason: 'clock-rollback', claims: verification.claims }
  }
  const path = desktopLicensePath(userDataDirectory)
  const directory = dirname(path)
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  try {
    await chmod(directory, PRIVATE_DIRECTORY_MODE)
  } catch {
    // Windows does not expose POSIX modes.
  }
  await writeFileAtomic(path, `${normalized}\n`, {
    mode: PRIVATE_FILE_MODE,
    dirMode: PRIVATE_DIRECTORY_MODE,
  })
  await writeClockState(desktopLicenseClockPath(userDataDirectory), Math.max(now, previous ?? 0))
  return verification
}

function resolveUserDataPath(userDataDirectory: string, relativePath: string): string {
  if (userDataDirectory.length === 0
    || /[\0\r\n]/u.test(userDataDirectory)
    || !isAbsolute(userDataDirectory)) {
    throw new Error('Desktop userData must be an absolute path without control characters.')
  }
  return join(resolve(userDataDirectory), relativePath)
}

type StoredLicenseCode =
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' }
  | { readonly status: 'read'; readonly code: string }

async function readStoredLicenseCode(path: string): Promise<StoredLicenseCode> {
  let stat: Awaited<ReturnType<typeof lstat>>
  try {
    stat = await lstat(path)
  } catch (cause) {
    return isMissingFileError(cause)
      ? { status: 'missing' }
      : { status: 'unreadable' }
  }
  if (!stat.isFile() || stat.isSymbolicLink()
    || stat.size === 0 || stat.size > MAX_DESKTOP_LICENSE_FILE_BYTES) {
    return { status: 'unreadable' }
  }
  const handle = await open(path, 'r')
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.size > MAX_DESKTOP_LICENSE_FILE_BYTES
      || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      return { status: 'unreadable' }
    }
    const buffer = Buffer.alloc(MAX_DESKTOP_LICENSE_FILE_BYTES + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0)
    if (bytesRead > MAX_DESKTOP_LICENSE_FILE_BYTES) return { status: 'unreadable' }
    return {
      status: 'read',
      code: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)),
    }
  } catch {
    return { status: 'unreadable' }
  } finally {
    await handle.close()
  }
}

async function readClockState(path: string): Promise<number | undefined> {
  let stat: Awaited<ReturnType<typeof lstat>>
  try {
    stat = await lstat(path)
  } catch {
    return undefined
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_DESKTOP_LICENSE_CLOCK_BYTES) {
    return undefined
  }
  let value: unknown
  try {
    value = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  return record.version === CLOCK_STATE_VERSION
    && typeof record.lastSeenAt === 'number'
    && Number.isSafeInteger(record.lastSeenAt)
    && record.lastSeenAt >= 0
    ? record.lastSeenAt
    : undefined
}

async function writeClockState(path: string, lastSeenAt: number): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
    await writeFileAtomic(path, `${JSON.stringify({
      version: CLOCK_STATE_VERSION,
      lastSeenAt,
    })}\n`, {
      mode: PRIVATE_FILE_MODE,
      dirMode: PRIVATE_DIRECTORY_MODE,
    })
  } catch {
    // Clock persistence is best-effort; the signed code remains authoritative.
  }
}

function isMissingFileError(cause: unknown): boolean {
  return cause !== null && typeof cause === 'object'
    && 'code' in cause
    && (cause as { code?: unknown }).code === 'ENOENT'
}
