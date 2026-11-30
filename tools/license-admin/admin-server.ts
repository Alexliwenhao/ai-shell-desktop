#!/usr/bin/env node
/**
 * Local license administration console for AI Shell Desktop.
 *
 * The private key stays in this Node process. The browser receives only the
 * public key, generated activation codes, and ledger records. The server binds
 * to 127.0.0.1, requires a per-session bearer token, and never makes outbound
 * requests.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  MAX_DESKTOP_LICENSE_CODE_LENGTH,
  createDesktopLicenseCode,
  normalizeDesktopLicenseCode,
  normalizeDesktopMachineCode,
  verifyDesktopLicenseCode,
  type DesktopLicenseClaims,
} from '../../shell-desktop/src/desktop-license-codec.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const DEFAULT_KEY_PATH = join(REPO_ROOT, 'license-keys', 'private-key.pem')
const DEFAULT_LEDGER_PATH = join(REPO_ROOT, 'license-keys', 'ledger.json')
const DEFAULT_UI_PATH = fileURLToPath(new URL('./admin-ui.html', import.meta.url))
const MAX_BODY_BYTES = 64 * 1024
const MAX_CUSTOMER_LENGTH = 200
const MAX_NOTE_LENGTH = 500
const MAX_DAYS = 3650
const LEDGER_VERSION = 1
const LICENSE_ID_PATTERN = /^[0-9a-f]{16}$/u
const CONTROL_CHARACTER_PATTERN = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/u

/** One issued code recorded in the vendor ledger. */
export interface AdminLedgerRecord {
  readonly licenseId: string
  readonly machineCode: string
  readonly customer?: string
  readonly note?: string
  readonly issuedAt: string
  readonly expiresAt?: string
  readonly code: string
}

/** On-disk ledger document. */
export interface AdminLedgerFile {
  readonly version: typeof LEDGER_VERSION
  readonly records: readonly AdminLedgerRecord[]
}

/** Loaded signing key metadata. */
interface SigningKey {
  readonly privateKey: KeyObject
  readonly publicKeyBase64: string
  readonly fingerprint: string
}

/** Options for one local admin server. */
export interface AdminServerOptions {
  readonly keyPath: string
  readonly ledgerPath: string
  readonly uiPath?: string
  readonly port?: number
}

/** Running admin server handle used by the CLI and tests. */
export interface AdminServerHandle {
  readonly url: string
  readonly port: number
  readonly token: string
  readonly publicKeyBase64: string
  readonly fingerprint: string
  close(): Promise<void>
}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'HttpError'
  }
}

/** Reload the Ed25519 signing key and derive its public metadata. */
export async function loadSigningKey(keyPath: string): Promise<SigningKey> {
  const pem = await readFile(keyPath, 'utf8')
  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(pem)
  } catch (cause) {
    throw new Error(`private key at ${keyPath} could not be parsed`, { cause })
  }
  const publicDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  return {
    privateKey,
    publicKeyBase64: Buffer.from(publicDer).toString('base64'),
    fingerprint: createHash('sha256').update(publicDer).digest('hex').slice(0, 16),
  }
}

/** Parse one fixed expiry date as the end of that UTC day. */
export function parseAdminExpiryDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value)
  if (match === null) throw new HttpError(400, 'expires must use YYYY-MM-DD')
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new HttpError(400, 'expires is not a real calendar date')
  }
  return date.toISOString()
}

/** Read the ledger, refusing to proceed when an existing file is corrupt. */
export async function readAdminLedger(path: string): Promise<AdminLedgerFile> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (cause) {
    if (isMissingFileError(cause)) return { version: LEDGER_VERSION, records: [] }
    throw new Error(`ledger at ${path} could not be read`, { cause })
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (cause) {
    throw new Error(`ledger at ${path} is not valid JSON; move it aside before issuing new codes`, { cause })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`ledger at ${path} has an unsupported shape`)
  }
  const record = value as Record<string, unknown>
  if (record.version !== LEDGER_VERSION || !Array.isArray(record.records)) {
    throw new Error(`ledger at ${path} must contain version ${String(LEDGER_VERSION)} and a records array`)
  }
  const records = record.records.map((entry, index) => {
    if (!isLedgerRecord(entry)) {
      throw new Error(`ledger at ${path} contains an invalid record at index ${String(index)}`)
    }
    return entry
  })
  return { version: LEDGER_VERSION, records }
}

/** Append one record with an atomic replacement of the ledger file. */
export async function appendAdminLedgerRecord(
  path: string,
  record: AdminLedgerRecord,
): Promise<AdminLedgerFile> {
  const current = await readAdminLedger(path)
  const next: AdminLedgerFile = Object.freeze({
    version: LEDGER_VERSION,
    records: Object.freeze([...current.records, record]),
  })
  await writeAdminLedger(path, next)
  return next
}

/** Start the local console and return its one-session URL. */
export async function startAdminServer(options: AdminServerOptions): Promise<AdminServerHandle> {
  const keyPath = resolve(options.keyPath)
  const ledgerPath = resolve(options.ledgerPath)
  const uiPath = resolve(options.uiPath ?? DEFAULT_UI_PATH)
  const uiHtml = await readFile(uiPath, 'utf8')
  let key = await loadSigningKey(keyPath)
  // Read once at startup so a corrupt ledger fails before the UI opens.
  await readAdminLedger(ledgerPath)
  const token = randomBytes(32).toString('base64url')
  let actualPort = 0

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch(cause => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      const status = cause instanceof HttpError ? cause.status : 500
      if (status === 500) {
        process.stderr.write(`license-admin: ${cause instanceof Error ? cause.stack ?? cause.message : String(cause)}\n`)
      }
      sendJson(response, status, {
        error: cause instanceof HttpError ? cause.message : 'internal server error',
      })
    })
  })

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const host = request.headers.host ?? ''
    if (host !== `127.0.0.1:${String(actualPort)}` && host !== `localhost:${String(actualPort)}`) {
      throw new HttpError(403, 'unexpected Host header')
    }
    const origin = request.headers.origin
    if (origin !== undefined
      && origin !== `http://127.0.0.1:${String(actualPort)}`
      && origin !== `http://localhost:${String(actualPort)}`) {
      throw new HttpError(403, 'unexpected Origin header')
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; font-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      })
      response.end(uiHtml)
      return
    }
    if (request.method === 'GET' && url.pathname === '/favicon.ico') {
      response.writeHead(204)
      response.end()
      return
    }
    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'not found')
    if (!isAuthorized(request, token)) throw new HttpError(401, 'missing or invalid session token')
    if (request.method === 'GET' && url.pathname === '/api/state') {
      const ledger = await readAdminLedger(ledgerPath)
      sendJson(response, 200, {
        key: {
          path: keyPath,
          publicKeyBase64: key.publicKeyBase64,
          fingerprint: key.fingerprint,
        },
        ledger: { path: ledgerPath },
        records: ledger.records,
      })
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/issue') {
      const body = await readJsonBody(request)
      const issued = await issueRecord(body, key, ledgerPath)
      sendJson(response, 200, issued)
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/verify') {
      const body = await readJsonBody(request)
      const code = requiredString(body, 'code', MAX_DESKTOP_LICENSE_CODE_LENGTH)
      const machineCode = requiredString(body, 'machineCode', 32)
      if (normalizeDesktopLicenseCode(code) === undefined) throw new HttpError(400, 'activation code is empty or too long')
      const result = verifyDesktopLicenseCode(code, {
        machineCode,
        publicKey: key.publicKeyBase64,
      })
      sendJson(response, 200, result)
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/key/reload') {
      key = await loadSigningKey(keyPath)
      sendJson(response, 200, {
        key: {
          path: keyPath,
          publicKeyBase64: key.publicKeyBase64,
          fingerprint: key.fingerprint,
        },
      })
      return
    }
    throw new HttpError(404, 'not found')
  }

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    await closeServer(server)
    throw new Error('license-admin: server did not expose a TCP port')
  }
  actualPort = address.port
  return {
    url: `http://127.0.0.1:${String(actualPort)}/#token=${token}`,
    port: actualPort,
    token,
    publicKeyBase64: key.publicKeyBase64,
    fingerprint: key.fingerprint,
    close: async () => { await closeServer(server) },
  }
}

async function issueRecord(
  body: Record<string, unknown>,
  key: SigningKey,
  ledgerPath: string,
): Promise<{ readonly record: AdminLedgerRecord; readonly claims: DesktopLicenseClaims }> {
  const machineCode = normalizeDesktopMachineCode(requiredString(body, 'machineCode', 32))
  if (machineCode === undefined) {
    throw new HttpError(400, 'machine code must be 12 Crockford base32 characters')
  }
  const customer = optionalText(body, 'customer', MAX_CUSTOMER_LENGTH)
  const note = optionalText(body, 'note', MAX_NOTE_LENGTH)
  const licenseId = optionalText(body, 'licenseId', 16)
  if (licenseId !== undefined && !LICENSE_ID_PATTERN.test(licenseId.toLowerCase())) {
    throw new HttpError(400, 'license ID must be 16 hexadecimal characters')
  }
  const now = Date.now()
  const mode = body.mode ?? 'days'
  let expiresAt: string | undefined
  if (mode === 'perpetual') {
    if (body.days !== undefined || body.expires !== undefined) {
      throw new HttpError(400, 'perpetual cannot be combined with days or expires')
    }
  } else if (mode === 'expires') {
    const expires = requiredString(body, 'expires', 10)
    expiresAt = parseAdminExpiryDate(expires)
    if (Date.parse(expiresAt) <= now) throw new HttpError(400, 'expiry date must be in the future')
  } else if (mode === 'days') {
    const days = body.days === undefined ? 365 : Number(body.days)
    if (!Number.isSafeInteger(days) || days <= 0 || days > MAX_DAYS) {
      throw new HttpError(400, `days must be an integer from 1 to ${String(MAX_DAYS)}`)
    }
    expiresAt = new Date(now + days * 24 * 60 * 60 * 1000).toISOString()
  } else {
    throw new HttpError(400, 'mode must be days, expires, or perpetual')
  }
  let created: { readonly code: string; readonly claims: DesktopLicenseClaims }
  try {
    created = createDesktopLicenseCode({
      machineCode,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      ...(licenseId === undefined ? {} : { licenseId: licenseId.toLowerCase() }),
    }, key.privateKey, { now })
  } catch (cause) {
    throw new HttpError(400, cause instanceof Error ? cause.message : 'activation code could not be created')
  }
  const record: AdminLedgerRecord = Object.freeze({
    licenseId: created.claims.licenseId,
    machineCode: created.claims.machineCode,
    ...(customer === undefined ? {} : { customer }),
    ...(note === undefined ? {} : { note }),
    issuedAt: new Date(now).toISOString(),
    ...(created.claims.expiresAt === undefined ? {} : { expiresAt: created.claims.expiresAt }),
    code: created.code,
  })
  try {
    await appendAdminLedgerRecord(ledgerPath, record)
  } catch (cause) {
    throw new HttpError(500, cause instanceof Error ? cause.message : 'ledger could not be written')
  }
  return { record, claims: created.claims }
}

function isLedgerRecord(value: unknown): value is AdminLedgerRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.licenseId === 'string'
    && LICENSE_ID_PATTERN.test(record.licenseId)
    && typeof record.machineCode === 'string'
    && normalizeDesktopMachineCode(record.machineCode) === record.machineCode
    && (record.customer === undefined || typeof record.customer === 'string')
    && (record.note === undefined || typeof record.note === 'string')
    && typeof record.issuedAt === 'string'
    && Number.isFinite(Date.parse(record.issuedAt))
    && (record.expiresAt === undefined
      || (typeof record.expiresAt === 'string' && Number.isFinite(Date.parse(record.expiresAt))))
    && typeof record.code === 'string'
    && record.code.startsWith('ASL2.')
}

async function writeAdminLedger(path: string, ledger: AdminLedgerFile): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
  try {
    await chmod(path, 0o600)
  } catch {
    // Windows does not expose POSIX modes.
  }
}

function requiredString(body: Record<string, unknown>, key: string, maxLength: number): string {
  const value = body[key]
  if (typeof value !== 'string') throw new HttpError(400, `${key} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new HttpError(400, `${key} is required`)
  if (trimmed.length > maxLength) throw new HttpError(400, `${key} is too long`)
  if (CONTROL_CHARACTER_PATTERN.test(trimmed)) throw new HttpError(400, `${key} contains control characters`)
  return trimmed
}

function optionalText(body: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  const value = body[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new HttpError(400, `${key} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.length > maxLength) throw new HttpError(400, `${key} is too long`)
  if (CONTROL_CHARACTER_PATTERN.test(trimmed)) throw new HttpError(400, `${key} contains control characters`)
  return trimmed
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = request.headers['content-type'] ?? ''
  if (!String(contentType).toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body is too large')
    chunks.push(buffer)
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'request body must be valid JSON')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'request body must be a JSON object')
  }
  return value as Record<string, unknown>
}

function isAuthorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const provided = Buffer.from(header.slice('Bearer '.length), 'utf8')
  const expected = Buffer.from(token, 'utf8')
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  })
  response.end(body)
}

function isMissingFileError(cause: unknown): boolean {
  return cause !== null && typeof cause === 'object'
    && 'code' in cause && (cause as { code?: unknown }).code === 'ENOENT'
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise(resolveClose => {
    server.close(() => { resolveClose() })
  })
}

function openBrowser(url: string): void {
  const command = process.platform === 'win32'
    ? 'cmd'
    : process.platform === 'darwin'
      ? 'open'
      : 'xdg-open'
  const args = process.platform === 'win32'
    ? ['/c', 'start', '', url]
    : [url]
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
  } catch {
    // The URL is already printed; opening the browser is a convenience.
  }
}

/** CLI entry point used by `corepack yarn license:admin`. */
export async function runAdminCli(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      key: { type: 'string' },
      ledger: { type: 'string' },
      port: { type: 'string' },
      'no-open': { type: 'boolean' },
    },
  })
  if (parsed.values.help === true) {
    process.stdout.write(`AI Shell Desktop license admin

Usage:
  node tools/license-admin/admin-server.ts [--key <private-key.pem>] [--ledger <ledger.json>] [--port <n>] [--no-open]

Defaults:
  key     license-keys/private-key.pem
  ledger  license-keys/ledger.json
  port    an available local port

The console binds to 127.0.0.1 only. Keep the private key offline and back up the ledger.
`)
    return 0
  }
  const keyPath = parsed.values.key === undefined
    ? DEFAULT_KEY_PATH
    : resolve(parsed.values.key)
  const ledgerPath = parsed.values.ledger === undefined
    ? DEFAULT_LEDGER_PATH
    : resolve(parsed.values.ledger)
  const port = parsed.values.port === undefined ? 0 : Number(parsed.values.port)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error('--port must be an integer from 0 to 65535')
  }
  let server: AdminServerHandle
  try {
    server = await startAdminServer({ keyPath, ledgerPath, port })
  } catch (cause) {
    if (isMissingFileError(cause)) {
      process.stderr.write(`license-admin: private key not found at ${keyPath}\n`)
      process.stderr.write('Create a key pair first:\n  corepack yarn license:keygen\n')
      return 1
    }
    throw cause
  }
  process.stdout.write('AI Shell Desktop license admin\n')
  process.stdout.write(`URL:          ${server.url}\n`)
  process.stdout.write(`Key:          ${keyPath}\n`)
  process.stdout.write(`Fingerprint:  ${server.fingerprint}\n`)
  process.stdout.write(`Public SPKI:  ${server.publicKeyBase64}\n`)
  process.stdout.write(`Ledger:       ${ledgerPath}\n\n`)
  process.stdout.write('Open the URL above. Press Ctrl+C to stop.\n')
  if (parsed.values['no-open'] !== true) openBrowser(server.url)
  let closing = false
  let releaseStop: (() => void) | undefined
  const stopped = new Promise<void>(resolveStop => { releaseStop = resolveStop })
  const stop = async (code: number): Promise<void> => {
    if (closing) return
    closing = true
    await server.close()
    process.exitCode = code
    releaseStop?.()
  }
  process.once('SIGINT', () => { void stop(0) })
  process.once('SIGTERM', () => { void stop(0) })
  // Keep the process alive until a signal closes the listener.
  await stopped
  return 0
}

const invokedPath = process.argv[1] === undefined ? undefined : resolve(process.argv[1])
if (invokedPath !== undefined && invokedPath === fileURLToPath(import.meta.url)) {
  void runAdminCli(process.argv.slice(2)).then(
    code => { process.exitCode = code },
    cause => {
      process.stderr.write(`license-admin: ${cause instanceof Error ? cause.stack ?? cause.message : String(cause)}\n`)
      process.exitCode = 1
    },
  )
}
