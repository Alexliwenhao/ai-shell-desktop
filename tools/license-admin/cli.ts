#!/usr/bin/env node
/**
 * Offline license administration for AI Shell Desktop.
 *
 * The private key is never part of the application or this repository. Keep it
 * offline, back it up, and only use it on the vendor workstation that issues
 * machine-bound activation codes.
 */

import { generateKeyPairSync } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { stdin, stdout } from 'node:process'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import {
  DESKTOP_LICENSE_PREFIX,
  MAX_DESKTOP_LICENSE_CODE_LENGTH,
  createDesktopLicenseCode,
  normalizeDesktopLicenseCode,
  normalizeDesktopMachineCode,
  verifyDesktopLicenseCode,
} from '../../shell-desktop/src/desktop-license-codec.ts'

const USAGE = `AI Shell Desktop license administration

Usage:
  node tools/license-admin/cli.ts keygen --out <directory> [--force]
  node tools/license-admin/cli.ts issue --key <private-key.pem> [options]
  node tools/license-admin/cli.ts verify --key <public-key.pem> --code <code> --machine <code>

Issue options:
  --machine <code>       Machine code shown by the activation window (12 characters)
  --customer <name>      Customer or order name, recorded in your ledger only
  --days <n>             Validity in days (default 365)
  --expires <YYYY-MM-DD> Fixed expiry date, interpreted as the end of that UTC day
  --perpetual            Issue a code without an expiry
  --license-id <id>      16 lowercase hexadecimal characters (default: random)
  --out <file>           Also write the activation code to a file

If --machine is omitted, issue asks for it interactively.

Environment:
  The tool reads and writes local files only. It never contacts a network.
`

interface CliOptions {
  readonly force?: boolean
  readonly key?: string
  readonly out?: string
  readonly machine?: string
  readonly customer?: string
  readonly days?: string
  readonly expires?: string
  readonly perpetual?: boolean
  readonly licenseId?: string
  readonly code?: string
  readonly codeFile?: string
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      force: { type: 'boolean' },
      key: { type: 'string' },
      out: { type: 'string' },
      machine: { type: 'string' },
      customer: { type: 'string' },
      days: { type: 'string' },
      expires: { type: 'string' },
      perpetual: { type: 'boolean' },
      'license-id': { type: 'string' },
      code: { type: 'string' },
      'code-file': { type: 'string' },
    },
  })
  if (parsed.values.help === true) {
    stdout.write(USAGE)
    return 0
  }
  const command = parsed.positionals[0]
  const options: CliOptions = {
    ...(parsed.values.force === undefined ? {} : { force: parsed.values.force }),
    ...(parsed.values.key === undefined ? {} : { key: parsed.values.key }),
    ...(parsed.values.out === undefined ? {} : { out: parsed.values.out }),
    ...(parsed.values.machine === undefined ? {} : { machine: parsed.values.machine }),
    ...(parsed.values.customer === undefined ? {} : { customer: parsed.values.customer }),
    ...(parsed.values.days === undefined ? {} : { days: parsed.values.days }),
    ...(parsed.values.expires === undefined ? {} : { expires: parsed.values.expires }),
    ...(parsed.values.perpetual === undefined ? {} : { perpetual: parsed.values.perpetual }),
    ...(parsed.values['license-id'] === undefined ? {} : { licenseId: parsed.values['license-id'] }),
    ...(parsed.values.code === undefined ? {} : { code: parsed.values.code }),
    ...(parsed.values['code-file'] === undefined ? {} : { codeFile: parsed.values['code-file'] }),
  }
  if (command === 'keygen') return await keygen(options)
  if (command === 'issue') return await issue(options)
  if (command === 'verify') return await verify(options)
  stdout.write(USAGE)
  return command === undefined ? 1 : 2
}

async function keygen(options: CliOptions): Promise<number> {
  const directory = resolve(options.out ?? 'license-keys')
  const privatePath = join(directory, 'private-key.pem')
  const publicPath = join(directory, 'public-key.pem')
  const publicTextPath = join(directory, 'public-key.txt')
  if (options.force !== true) {
    for (const path of [privatePath, publicPath, publicTextPath]) {
      try {
        await readFile(path)
        throw new Error(`refusing to overwrite ${path}; pass --force to replace the key pair`)
      } catch (cause) {
        if (!isMissingFile(cause)) throw cause
      }
    }
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const publicDer = publicKey.export({ type: 'spki', format: 'der' })
  const publicBase64 = Buffer.from(publicDer).toString('base64')
  await writeFile(privatePath, privatePem, { mode: 0o600 })
  await writeFile(publicPath, publicPem, { mode: 0o644 })
  await writeFile(publicTextPath, `${publicBase64}\n`, { mode: 0o644 })
  try {
    await chmod(privatePath, 0o600)
  } catch {
    // Windows does not expose POSIX modes; the file still stays outside git.
  }
  stdout.write(`Wrote a new Ed25519 key pair:\n`)
  stdout.write(`  private key: ${privatePath}\n`)
  stdout.write(`  public key:  ${publicPath}\n`)
  stdout.write(`  public SPKI: ${publicTextPath}\n\n`)
  stdout.write(`Embed this value in shell-desktop/src/desktop-license-public-key.ts:\n`)
  stdout.write(`DESKTOP_LICENSE_PUBLIC_KEY_SPKI = '${publicBase64}'\n\n`)
  stdout.write(`Keep the private key offline. Do not commit it; losing it means you must issue a new key and re-sign every active license.\n`)
  return 0
}

async function issue(options: CliOptions): Promise<number> {
  if (options.key === undefined) throw new Error('issue requires --key <private-key.pem>')
  const privateKey = await readFile(resolve(options.key), 'utf8')
  let machineCode = options.machine
  if (machineCode === undefined) {
    const terminal = createInterface({ input: stdin, output: stdout })
    try {
      machineCode = await terminal.question('Machine code shown by the activation window: ')
    } finally {
      terminal.close()
    }
  }
  const normalizedMachine = normalizeDesktopMachineCode(machineCode ?? '')
  if (normalizedMachine === undefined) {
    throw new Error('machine code must contain 12 Crockford base32 characters, e.g. 7K2M9Q4RXT8V')
  }
  const now = Date.now()
  let expiresAt: string | undefined
  if (options.perpetual === true) {
    if (options.expires !== undefined || options.days !== undefined) {
      throw new Error('--perpetual cannot be combined with --days or --expires')
    }
  } else if (options.expires !== undefined) {
    if (options.days !== undefined) throw new Error('--expires cannot be combined with --days')
    expiresAt = parseExpiryDate(options.expires)
  } else {
    const days = options.days === undefined ? 365 : Number(options.days)
    if (!Number.isSafeInteger(days) || days <= 0) throw new Error('--days must be a positive integer')
    expiresAt = new Date(now + days * 24 * 60 * 60 * 1000).toISOString()
  }
  const created = createDesktopLicenseCode({
    machineCode: normalizedMachine,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(options.licenseId === undefined ? {} : { licenseId: options.licenseId }),
  }, privateKey, { now })
  if (options.out !== undefined) {
    await writeFile(resolve(options.out), `${created.code}\n`, { mode: 0o600 })
  }
  stdout.write(`Machine code: ${created.claims.machineCode}\n`)
  stdout.write(`License ID:   ${created.claims.licenseId}\n`)
  if (options.customer !== undefined) stdout.write(`Customer:     ${options.customer}\n`)
  stdout.write(`Issued at:    ${new Date(now).toISOString()}\n`)
  stdout.write(`Expires at:   ${created.claims.expiresAt ?? 'never (perpetual)'}\n\n`)
  stdout.write(`Activation code (${DESKTOP_LICENSE_PREFIX}):\n`)
  stdout.write(`${created.code}\n`)
  if (options.out !== undefined) stdout.write(`\nWrote ${resolve(options.out)}\n`)
  return 0
}

async function verify(options: CliOptions): Promise<number> {
  if (options.key === undefined) throw new Error('verify requires --key <public-key.pem>')
  const publicKey = await readFile(resolve(options.key), 'utf8')
  const code = options.codeFile === undefined
    ? options.code
    : await readFile(resolve(options.codeFile), 'utf8')
  if (code === undefined) throw new Error('verify requires --code <code> or --code-file <file>')
  if (normalizeDesktopLicenseCode(code) === undefined) {
    throw new Error(`activation code must be 1-${String(MAX_DESKTOP_LICENSE_CODE_LENGTH)} characters`)
  }
  if (options.machine === undefined) throw new Error('verify requires --machine <code>')
  const result = verifyDesktopLicenseCode(code, {
    machineCode: options.machine,
    publicKey,
  })
  if (result.status === 'valid') {
    stdout.write(`valid\n${JSON.stringify(result.claims, null, 2)}\n`)
    return 0
  }
  stdout.write(`invalid: ${result.reason}\n`)
  if (result.claims !== undefined) stdout.write(`${JSON.stringify(result.claims, null, 2)}\n`)
  return 1
}

function parseExpiryDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value)
  if (match === null) throw new Error('--expires must use YYYY-MM-DD')
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error('--expires is not a real calendar date')
  }
  return date.toISOString()
}

function isMissingFile(cause: unknown): boolean {
  return cause !== null && typeof cause === 'object'
    && 'code' in cause && (cause as { code?: unknown }).code === 'ENOENT'
}

void main(process.argv.slice(2)).then(
  code => { process.exitCode = code },
  cause => {
    process.stderr.write(`license-admin: ${cause instanceof Error ? cause.message : String(cause)}\n`)
    process.exitCode = 1
  },
)
