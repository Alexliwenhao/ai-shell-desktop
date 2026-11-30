/**
 * Stable per-machine fingerprint used to bind one offline activation code.
 *
 * The primary source is an operating-system installation identifier, not a
 * random value stored inside Electron's userData tree: resetting the Desktop
 * data directory must not silently move a license to another machine code.
 *
 * Windows registry reads can be delayed by real-time malware scanning on a
 * cold start. A transient failure must never produce a different machine code,
 * so the primary source is retried and, if it still fails, startup stops with a
 * clear error instead of showing a fallback code that could not stay stable.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { arch, cpus, hostname } from 'node:os'
import { desktopMachineCodeFromFingerprint } from './desktop-license-codec.ts'

const WINDOWS_ATTEMPTS = 3
const UNIX_ATTEMPTS = 2
const COMMAND_TIMEOUT_MS = 10_000

/** Raised when a supported platform cannot provide its stable machine identity. */
export class DesktopMachineIdentityError extends Error {
  constructor(message: string, options: { readonly cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DesktopMachineIdentityError'
  }
}

/** Injectable fingerprint sources used by focused tests. */
export interface DesktopMachineFingerprintProviders {
  readonly platform?: NodeJS.Platform
  readonly windowsMachineGuid?: () => string | undefined
  readonly macPlatformUuid?: () => string | undefined
  readonly linuxMachineId?: () => string | undefined
  readonly fallbackSeed?: () => string
  /** Test-only escape hatch; production platforms never silently fall back. */
  readonly allowFallback?: boolean
}

/** One OS-level identity, or a deliberately narrow fallback on unsupported platforms. */
export function resolveDesktopMachineFingerprint(
  providers: DesktopMachineFingerprintProviders = {},
): string {
  const platform = providers.platform ?? process.platform
  const primary = platform === 'win32'
    ? (providers.windowsMachineGuid ?? readWindowsMachineGuid)()
    : platform === 'darwin'
      ? (providers.macPlatformUuid ?? readMacPlatformUuid)()
      : platform === 'linux'
        ? (providers.linuxMachineId ?? readLinuxMachineId)()
        : undefined
  if (primary !== undefined && primary.trim().length > 0) {
    return `${platform}:${primary.trim()}`
  }
  if (providers.allowFallback === true
    || (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux')) {
    return `${platform}:fallback:${(providers.fallbackSeed ?? readFallbackSeed)()}`
  }
  throw new DesktopMachineIdentityError(
    `${platform}: the operating-system machine identity is unavailable`,
  )
}

/** Return the grouped machine code shown by the activation window. */
export function desktopMachineCode(
  providers: DesktopMachineFingerprintProviders = {},
): string {
  return desktopMachineCodeFromFingerprint(resolveDesktopMachineFingerprint(providers))
}

function readWindowsMachineGuid(): string | undefined {
  let lastFailure: unknown
  for (let attempt = 0; attempt < WINDOWS_ATTEMPTS; attempt += 1) {
    try {
      const output = runCommand('reg.exe', [
        'query',
        'HKLM\\SOFTWARE\\Microsoft\\Cryptography',
        '/v',
        'MachineGuid',
      ])
      const match = /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{36})/u.exec(output)
      if (match?.[1] !== undefined) return match[1]
      lastFailure = new Error('reg.exe returned no MachineGuid value')
    } catch (cause) {
      lastFailure = cause
    }
  }
  throw new DesktopMachineIdentityError(
    'win32: the Windows MachineGuid could not be read',
    { cause: lastFailure },
  )
}

function readMacPlatformUuid(): string | undefined {
  let lastFailure: unknown
  for (let attempt = 0; attempt < UNIX_ATTEMPTS; attempt += 1) {
    try {
      const output = runCommand('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
      const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/u.exec(output)
      if (match?.[1] !== undefined) return match[1]
      lastFailure = new Error('ioreg returned no IOPlatformUUID value')
    } catch (cause) {
      lastFailure = cause
    }
  }
  throw new DesktopMachineIdentityError(
    'darwin: the IOPlatformUUID could not be read',
    { cause: lastFailure },
  )
}

function readLinuxMachineId(): string | undefined {
  for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const value = readFileSync(path, 'utf8').trim()
      if (value.length > 0) return value
    } catch {
      // Try the next standard location.
    }
  }
  try {
    const value = readFileSync('/sys/class/dmi/id/product_uuid', 'utf8').trim()
    if (value.length > 0) return value
  } catch {
    // Report one explicit error below.
  }
  throw new DesktopMachineIdentityError(
    'linux: /etc/machine-id, /var/lib/dbus/machine-id, and DMI product_uuid are unavailable',
  )
}

function readFallbackSeed(): string {
  return `${hostname()}|${arch()}|${cpus()[0]?.model ?? 'unknown-cpu'}`
}

function runCommand(file: string, args: readonly string[]): string {
  return execFileSync(file, args, {
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
}
