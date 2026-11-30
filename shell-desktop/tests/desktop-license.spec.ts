import { generateKeyPairSync } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DESKTOP_LICENSE_BLOB_BYTES,
  DESKTOP_LICENSE_PAYLOAD_BYTES,
  MAX_DESKTOP_LICENSE_CODE_LENGTH,
  createDesktopLicenseCode,
  desktopMachineCodeFromFingerprint,
  normalizeDesktopLicenseCode,
  normalizeDesktopMachineCode,
  verifyDesktopLicenseCode,
} from '../src/desktop-license-codec.ts'
import {
  DESKTOP_LICENSE_CLOCK_ROLLBACK_TOLERANCE_MS,
  activateDesktopLicense,
  desktopLicenseClockPath,
  desktopLicensePath,
  readDesktopLicenseState,
  shouldEnforceDesktopLicense,
} from '../src/desktop-license.ts'
import {
  DesktopMachineIdentityError,
  desktopMachineCode,
  resolveDesktopMachineFingerprint,
} from '../src/desktop-machine-code.ts'

const MACHINE = '7K2M9Q4RXT8V'
const OTHER_MACHINE = 'AAAABBBBCCCC'
const LICENSE_ID = '0011223344556677'
const NOW = Date.parse('2026-11-30T00:00:00.000Z')
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function userData(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'shell-desktop-license-'))
  temporaryRoots.push(root)
  return root
}

function issue(options: {
  readonly machineCode?: string
  readonly expiresAt?: string
} = {}): string {
  return createDesktopLicenseCode({
    machineCode: options.machineCode ?? MACHINE,
    licenseId: LICENSE_ID,
    ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
  }, privateKey, { now: NOW }).code
}

describe('Desktop license codec', () => {
  it('normalizes short machine codes and derives stable per-fingerprint values', () => {
    expect(normalizeDesktopMachineCode('7k2m9q4rxt8v')).toBe(MACHINE)
    expect(normalizeDesktopMachineCode('7K2M 9Q4R XT8V')).toBe(MACHINE)
    expect(normalizeDesktopMachineCode('7K2M9Q4RXT8O')).toBe('7K2M9Q4RXT80')
    expect(normalizeDesktopMachineCode('7K2M9Q4RXT8')).toBeUndefined()
    expect(normalizeDesktopMachineCode('7K2M9Q4RXT8VV')).toBeUndefined()
    expect(normalizeDesktopMachineCode('7K2M9Q4RXT8!')).toBeUndefined()
    const first = desktopMachineCodeFromFingerprint('machine-a')
    expect(first).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/u)
    expect(desktopMachineCodeFromFingerprint('machine-a')).toBe(first)
    expect(desktopMachineCodeFromFingerprint('machine-b')).not.toBe(first)
  })

  it('signs and verifies one short machine-bound code', () => {
    const code = issue({ expiresAt: new Date(NOW + 60_000).toISOString() })
    expect(code.startsWith('ASL2.')).toBe(true)
    expect(code.length).toBeLessThan(140)
    const result = verifyDesktopLicenseCode(code, {
      machineCode: '7k2m9q4rxt8v',
      publicKey: publicPem,
      now: NOW,
    })
    expect(result.status).toBe('valid')
    if (result.status !== 'valid') return
    expect(result.claims).toEqual({
      version: 2,
      licenseId: LICENSE_ID,
      machineCode: MACHINE,
      expiresAt: new Date(NOW + 60_000).toISOString(),
    })
  })

  it('rejects tampered payloads and signatures', () => {
    const code = issue()
    const [prefix, blobText] = code.split('.')
    expect(prefix).toBe('ASL2')
    if (blobText === undefined) throw new Error('unexpected code shape')
    const blob = Buffer.from(blobText, 'base64url')
    expect(blob.length).toBe(DESKTOP_LICENSE_BLOB_BYTES)
    const tamperedPayload = Buffer.from(blob)
    tamperedPayload[1] = (tamperedPayload[1] ?? 0) ^ 1
    expect(verifyDesktopLicenseCode(`${prefix}.${tamperedPayload.toString('base64url')}`, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    })).toMatchObject({ status: 'invalid', reason: 'signature' })
    const tamperedSignature = Buffer.from(blob)
    tamperedSignature[DESKTOP_LICENSE_PAYLOAD_BYTES] = (tamperedSignature[DESKTOP_LICENSE_PAYLOAD_BYTES] ?? 0) ^ 1
    expect(verifyDesktopLicenseCode(`${prefix}.${tamperedSignature.toString('base64url')}`, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    })).toMatchObject({ status: 'invalid', reason: 'signature' })
  })

  it('rejects malformed, mismatched, and expired codes', () => {
    expect(verifyDesktopLicenseCode('not-a-license', {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    })).toMatchObject({ status: 'invalid', reason: 'malformed' })
    expect(verifyDesktopLicenseCode(`ASL1.${'A'.repeat(MAX_DESKTOP_LICENSE_CODE_LENGTH)}`, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    })).toMatchObject({ status: 'invalid', reason: 'malformed' })
    expect(verifyDesktopLicenseCode(`ASL2.${'A'.repeat(MAX_DESKTOP_LICENSE_CODE_LENGTH)}`, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    })).toMatchObject({ status: 'invalid', reason: 'malformed' })
    expect(verifyDesktopLicenseCode(issue(), {
      machineCode: OTHER_MACHINE,
      publicKey: publicPem,
      now: NOW,
    })).toMatchObject({ status: 'invalid', reason: 'machine-mismatch' })
    const code = issue({ expiresAt: new Date(NOW + 1_000).toISOString() })
    expect(verifyDesktopLicenseCode(code, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW + 2_000,
    })).toMatchObject({ status: 'invalid', reason: 'expired' })
  })

  it('removes benign paste whitespace before decoding', () => {
    const code = issue()
    const wrapped = `  ${code.slice(0, 20)}\n${code.slice(20)}  `
    expect(normalizeDesktopLicenseCode(wrapped)).toBe(code)
    expect(verifyDesktopLicenseCode(wrapped, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    }).status).toBe('valid')
  })
})

describe('Desktop machine fingerprint', () => {
  it('uses the primary OS identity when it is available', () => {
    expect(resolveDesktopMachineFingerprint({
      platform: 'win32',
      windowsMachineGuid: () => ' aaaa-bbbb ',
    })).toBe('win32:aaaa-bbbb')
    expect(resolveDesktopMachineFingerprint({
      platform: 'darwin',
      macPlatformUuid: () => 'uuid-1',
    })).toBe('darwin:uuid-1')
    expect(resolveDesktopMachineFingerprint({
      platform: 'linux',
      linuxMachineId: () => 'machine-1',
    })).toBe('linux:machine-1')
  })

  it('never silently changes a supported platform to a fallback code', () => {
    expect(() => resolveDesktopMachineFingerprint({
      platform: 'win32',
      windowsMachineGuid: () => undefined,
    })).toThrow(DesktopMachineIdentityError)
    expect(resolveDesktopMachineFingerprint({
      platform: 'win32',
      windowsMachineGuid: () => undefined,
      fallbackSeed: () => 'host|cpu',
      allowFallback: true,
    })).toBe('win32:fallback:host|cpu')
    expect(resolveDesktopMachineFingerprint({
      platform: 'freebsd',
      fallbackSeed: () => 'host|cpu',
    })).toBe('freebsd:fallback:host|cpu')
    expect(desktopMachineCode({
      platform: 'linux',
      linuxMachineId: () => 'machine-1',
    })).toMatch(/^[0-9A-HJKMNP-TV-Z]{12}$/u)
  })
})

describe('Desktop license state', () => {
  it('reports missing state before activation', async () => {
    const root = await userData()
    await expect(readDesktopLicenseState(root, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    })).resolves.toEqual({ status: 'missing' })
  })

  it('persists a valid code and revalidates it on the next start', async () => {
    const root = await userData()
    const code = issue()
    const activated = await activateDesktopLicense(root, code, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    })
    expect(activated.status).toBe('valid')
    const stored = await readFile(desktopLicensePath(root), 'utf8')
    expect(stored.trim()).toBe(code)
    expect(await lstat(desktopLicensePath(root))).toMatchObject({ size: code.length + 1 })
    if (process.platform !== 'win32') {
      expect((await stat(join(root, 'license'))).mode & 0o777).toBe(0o700)
      expect((await stat(desktopLicensePath(root))).mode & 0o777).toBe(0o600)
    }
    await expect(readDesktopLicenseState(root, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW + 1_000,
    })).resolves.toMatchObject({ status: 'valid' })
  })

  it('leaves the previous valid code untouched when a new paste is rejected', async () => {
    const root = await userData()
    const code = issue()
    await activateDesktopLicense(root, code, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    })
    const before = await readFile(desktopLicensePath(root), 'utf8')
    const rejected = await activateDesktopLicense(root, issue({ machineCode: OTHER_MACHINE }), {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    })
    expect(rejected).toMatchObject({ status: 'invalid', reason: 'machine-mismatch' })
    expect(await readFile(desktopLicensePath(root), 'utf8')).toBe(before)
  })

  it('detects a clock rollback beyond the tolerance window', async () => {
    const root = await userData()
    await activateDesktopLicense(root, issue(), {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW,
    })
    const clockPath = desktopLicenseClockPath(root)
    expect(JSON.parse(await readFile(clockPath, 'utf8'))).toEqual({
      version: 1,
      lastSeenAt: NOW,
    })
    await expect(readDesktopLicenseState(root, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW - DESKTOP_LICENSE_CLOCK_ROLLBACK_TOLERANCE_MS - 1,
    })).resolves.toMatchObject({ status: 'invalid', reason: 'clock-rollback' })
    await expect(readDesktopLicenseState(root, {
      machineCode: MACHINE,
      publicKey: publicPem,
      now: NOW + 1_000,
    })).resolves.toMatchObject({ status: 'valid' })
  })
})

describe('Desktop license enforcement', () => {
  it('always enforces packaged builds and opts development builds in explicitly', () => {
    expect(shouldEnforceDesktopLicense({ isPackaged: false, environment: {} })).toBe(false)
    expect(shouldEnforceDesktopLicense({
      isPackaged: false,
      environment: { DSH_DESKTOP_LICENSE_ENFORCE: '1' },
    })).toBe(true)
    expect(shouldEnforceDesktopLicense({
      isPackaged: true,
      environment: { DSH_DESKTOP_LICENSE_ENFORCE: '0' },
    })).toBe(true)
  })
})
