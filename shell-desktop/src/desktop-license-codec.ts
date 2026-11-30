/**
 * Offline, machine-bound license codes.
 *
 * An activation code is `ASL2.<base64url(payload || signature)>`:
 *
 *   payload:   [version:1][machine:8][licenseId:8][expiresAtSeconds:4]  (21 bytes)
 *   signature: Ed25519 over "AI Shell Desktop license v2\n" + payload    (64 bytes)
 *
 * The compact binary payload keeps codes around 120 characters. Customer
 * names and issue timestamps live in the vendor ledger, not in the signed code.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  KeyObject,
  randomBytes as nodeRandomBytes,
  sign as signBytes,
  verify as verifyBytes,
} from 'node:crypto'

/** Versioned text prefix that identifies one Desktop activation code. */
export const DESKTOP_LICENSE_PREFIX = 'ASL2'
/** Only version 2 codes are accepted by this build. */
export const DESKTOP_LICENSE_VERSION = 2
/** Domain separator signed together with the payload. */
export const DESKTOP_LICENSE_MESSAGE_PREFIX = 'AI Shell Desktop license v2\n'
/** Short, separator-free machine code length. */
export const DESKTOP_MACHINE_CODE_LENGTH = 12
/** Refuse oversized paste input before any decoding work. */
export const MAX_DESKTOP_LICENSE_CODE_LENGTH = 1024
/** Version + machine code + license id + expiry. */
export const DESKTOP_LICENSE_PAYLOAD_BYTES = 21
/** Raw Ed25519 signature length. */
export const DESKTOP_LICENSE_SIGNATURE_BYTES = 64
/** Payload plus signature inside one base64url blob. */
export const DESKTOP_LICENSE_BLOB_BYTES = DESKTOP_LICENSE_PAYLOAD_BYTES + DESKTOP_LICENSE_SIGNATURE_BYTES

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u
const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const CROCKFORD_INDEX: ReadonlyMap<string, number> = new Map(
  [...CROCKFORD_ALPHABET].map((character, index) => [character, index]),
)
const MACHINE_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{12}$/u
const LICENSE_ID_PATTERN = /^[0-9a-f]{16}$/u
const LICENSE_ID_BYTES = 8
const MACHINE_CODE_BYTES = 8
const PAYLOAD_FORMAT_VERSION = 1
const MAX_EXPIRY_SECONDS = 0xffff_ffff

/** Human-readable reasons a signed code cannot activate this machine. */
export type DesktopLicenseInvalidReason =
  | 'malformed'
  | 'signature'
  | 'machine-mismatch'
  | 'expired'

/** Signed claims recovered from one valid activation code. */
export interface DesktopLicenseClaims {
  readonly version: typeof DESKTOP_LICENSE_VERSION
  /** Stable 16-character lowercase hex identifier recorded in the vendor ledger. */
  readonly licenseId: string
  /** Short 12-character Crockford base32 machine code. */
  readonly machineCode: string
  /** Canonical ISO-8601 timestamp; absent means perpetual. */
  readonly expiresAt?: string
}

/** Inputs accepted by the vendor-side signing helper. */
export interface DesktopLicenseIssue {
  readonly machineCode: string
  readonly licenseId?: string
  readonly expiresAt?: string
}

/** Result of checking one activation code against a machine and clock. */
export type DesktopLicenseVerification =
  | { readonly status: 'valid'; readonly claims: DesktopLicenseClaims }
  | {
      readonly status: 'invalid'
      readonly reason: DesktopLicenseInvalidReason
      readonly claims?: DesktopLicenseClaims
    }

/** Clock used by the pure signing helper. */
export interface DesktopLicenseCreationOptions {
  readonly now?: number
  readonly randomBytes?: (size: number) => Buffer
}

/** Machine and clock inputs used by one verification. */
export interface DesktopLicenseVerificationOptions {
  readonly machineCode: string
  readonly publicKey: KeyObject | string | Buffer
  readonly now?: number
}

/** Encode a stable machine fingerprint as a short, separator-free code. */
export function desktopMachineCodeFromFingerprint(fingerprint: string): string {
  if (fingerprint.length === 0) throw new Error('machine fingerprint must not be empty')
  const digest = createHash('sha256')
    .update('ai-shell-desktop:machine:v1\0', 'utf8')
    .update(fingerprint, 'utf8')
    .digest()
  return encodeCrockford(digest.subarray(0, MACHINE_CODE_BYTES)).slice(0, DESKTOP_MACHINE_CODE_LENGTH)
}

/**
 * Normalize operator input into the canonical 12-character form.
 *
 * Whitespace and hyphens are ignored and visually ambiguous characters are
 * folded only after uppercasing, so pasted and typed codes are equivalent.
 */
export function normalizeDesktopMachineCode(value: string): string | undefined {
  const compact = value
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[\s-]+/gu, '')
    .replaceAll('O', '0')
    .replaceAll('I', '1')
    .replaceAll('L', '1')
    .replaceAll('U', 'V')
  return MACHINE_CODE_PATTERN.test(compact) ? compact : undefined
}

/** Remove benign paste whitespace and reject oversized input. */
export function normalizeDesktopLicenseCode(value: string): string | undefined {
  const normalized = value.replace(/^\uFEFF/u, '').replace(/\s+/gu, '').trim()
  return normalized.length === 0 || normalized.length > MAX_DESKTOP_LICENSE_CODE_LENGTH
    ? undefined
    : normalized
}

/** Resolve a public key from PEM/DER or a base64 SPKI value. */
export function desktopLicensePublicKey(value: KeyObject | string | Buffer): KeyObject {
  if (value instanceof KeyObject) return value
  if (typeof value === 'string' && value.includes('BEGIN PUBLIC KEY')) {
    return createPublicKey(value)
  }
  if (typeof value === 'string') {
    return createPublicKey({
      key: Buffer.from(value, 'base64'),
      format: 'der',
      type: 'spki',
    })
  }
  return createPublicKey(value)
}

/**
 * Sign one activation code.
 *
 * This helper is shared by the vendor tooling and focused tests. The packaged
 * application never holds the private key.
 */
export function createDesktopLicenseCode(
  issue: DesktopLicenseIssue,
  privateKey: KeyObject | string | Buffer,
  options: DesktopLicenseCreationOptions = {},
): { readonly code: string; readonly claims: DesktopLicenseClaims } {
  const machineCode = normalizeDesktopMachineCode(issue.machineCode)
  if (machineCode === undefined) {
    throw new Error(`machine code must be ${String(DESKTOP_MACHINE_CODE_LENGTH)} Crockford base32 characters`)
  }
  const licenseId = issue.licenseId === undefined
    ? (options.randomBytes ?? nodeRandomBytes)(LICENSE_ID_BYTES).toString('hex')
    : normalizeLicenseId(issue.licenseId)
  if (licenseId === undefined) {
    throw new Error('licenseId must be 16 lowercase hexadecimal characters')
  }
  const now = options.now ?? Date.now()
  let expiresAt: string | undefined
  let expiresAtSeconds = 0
  if (issue.expiresAt !== undefined) {
    const expiresAtMs = parseCanonicalTimestamp(issue.expiresAt)
    if (expiresAtMs === undefined) {
      throw new Error('expiresAt must be an ISO-8601 UTC timestamp')
    }
    if (expiresAtMs <= now) {
      throw new Error('expiresAt must be in the future')
    }
    expiresAtSeconds = Math.floor(expiresAtMs / 1000)
    if (expiresAtSeconds > MAX_EXPIRY_SECONDS) {
      throw new Error('expiresAt is beyond the supported year 2106 limit')
    }
    expiresAt = new Date(expiresAtSeconds * 1000).toISOString()
  }
  const payload = Buffer.alloc(DESKTOP_LICENSE_PAYLOAD_BYTES)
  payload[0] = PAYLOAD_FORMAT_VERSION
  writeMachineCode(payload, 1, machineCode)
  writeLicenseId(payload, 9, licenseId)
  payload.writeUInt32BE(expiresAtSeconds, 17)
  const key = privateKey instanceof KeyObject ? privateKey : createPrivateKey(privateKey)
  const signature = signBytes(null, signedMessage(payload), key)
  const blob = Buffer.concat([payload, signature])
  return Object.freeze({
    code: `${DESKTOP_LICENSE_PREFIX}.${blob.toString('base64url')}`,
    claims: Object.freeze({
      version: DESKTOP_LICENSE_VERSION,
      licenseId,
      machineCode,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    }),
  })
}

/** Check one activation code against the current machine and clock. */
export function verifyDesktopLicenseCode(
  code: string,
  options: DesktopLicenseVerificationOptions,
): DesktopLicenseVerification {
  const normalized = normalizeDesktopLicenseCode(code)
  if (normalized === undefined) return { status: 'invalid', reason: 'malformed' }
  const parts = normalized.split('.')
  if (parts.length !== 2 || parts[0] !== DESKTOP_LICENSE_PREFIX) {
    return { status: 'invalid', reason: 'malformed' }
  }
  const blobText = parts[1]
  if (blobText === undefined || !BASE64URL_PATTERN.test(blobText)) {
    return { status: 'invalid', reason: 'malformed' }
  }
  const blob = Buffer.from(blobText, 'base64url')
  if (blob.length !== DESKTOP_LICENSE_BLOB_BYTES
    || blob.toString('base64url') !== blobText) {
    return { status: 'invalid', reason: 'malformed' }
  }
  const payload = blob.subarray(0, DESKTOP_LICENSE_PAYLOAD_BYTES)
  const signature = blob.subarray(DESKTOP_LICENSE_PAYLOAD_BYTES)
  const key = desktopLicensePublicKey(options.publicKey)
  if (signature.length !== DESKTOP_LICENSE_SIGNATURE_BYTES
    || !verifyBytes(null, signedMessage(payload), key, signature)) {
    return { status: 'invalid', reason: 'signature' }
  }
  const claims = parsePayload(payload)
  if (claims === undefined) return { status: 'invalid', reason: 'malformed' }
  const expectedMachine = normalizeDesktopMachineCode(options.machineCode)
  if (expectedMachine === undefined) return { status: 'invalid', reason: 'malformed' }
  if (claims.machineCode !== expectedMachine) {
    return { status: 'invalid', reason: 'machine-mismatch', claims }
  }
  const now = options.now ?? Date.now()
  if (claims.expiresAt !== undefined) {
    const expiresAtMs = parseCanonicalTimestamp(claims.expiresAt)
    if (expiresAtMs === undefined) return { status: 'invalid', reason: 'malformed' }
    if (now >= expiresAtMs) {
      return { status: 'invalid', reason: 'expired', claims }
    }
  }
  return { status: 'valid', claims }
}

function signedMessage(payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(DESKTOP_LICENSE_MESSAGE_PREFIX, 'utf8'), payload])
}

function parsePayload(payload: Buffer): DesktopLicenseClaims | undefined {
  if (payload.length !== DESKTOP_LICENSE_PAYLOAD_BYTES || payload[0] !== PAYLOAD_FORMAT_VERSION) {
    return undefined
  }
  const machineCode = readMachineCode(payload, 1)
  if (!MACHINE_CODE_PATTERN.test(machineCode)) return undefined
  const licenseId = payload.subarray(9, 9 + LICENSE_ID_BYTES).toString('hex')
  if (!LICENSE_ID_PATTERN.test(licenseId)) return undefined
  const expiresAtSeconds = payload.readUInt32BE(17)
  const expiresAt = expiresAtSeconds === 0
    ? undefined
    : new Date(expiresAtSeconds * 1000).toISOString()
  return Object.freeze({
    version: DESKTOP_LICENSE_VERSION,
    licenseId,
    machineCode,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  })
}

function normalizeLicenseId(value: string): string | undefined {
  const normalized = value.trim().toLowerCase()
  return LICENSE_ID_PATTERN.test(normalized) ? normalized : undefined
}

function parseCanonicalTimestamp(value: string): number | undefined {
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return undefined
  return new Date(parsed).toISOString() === value ? parsed : undefined
}

function writeMachineCode(buffer: Buffer, offset: number, code: string): void {
  let value = 0n
  for (const character of code) {
    value = (value << 5n) | BigInt(CROCKFORD_INDEX.get(character) ?? 0)
  }
  buffer.writeBigUInt64BE(value, offset)
}

function readMachineCode(buffer: Buffer, offset: number): string {
  const value = buffer.readBigUInt64BE(offset)
  let output = ''
  for (let shift = 55n; shift >= 0n; shift -= 5n) {
    output += CROCKFORD_ALPHABET[Number((value >> shift) & 31n)]
  }
  return output
}

function writeLicenseId(buffer: Buffer, offset: number, licenseId: string): void {
  buffer.write(licenseId, offset, LICENSE_ID_BYTES, 'hex')
}

function encodeCrockford(bytes: Buffer): string {
  let output = ''
  let value = 0
  let bits = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      output += CROCKFORD_ALPHABET[(value >>> bits) & 31]
    }
  }
  if (bits > 0) output += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31]
  return output
}
