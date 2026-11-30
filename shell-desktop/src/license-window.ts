/** Pre-startup activation window; the app never mounts the Host before it passes. */

import { clipboard, type BrowserWindow } from 'electron'
import { fileURLToPath } from 'node:url'
import {
  auxiliaryWindowChromeOptions,
  auxiliaryWindowHasCustomFrame,
} from './auxiliary-window-options.ts'
import {
  MAX_DESKTOP_LICENSE_CODE_LENGTH,
  normalizeDesktopLicenseCode,
} from './desktop-license-codec.ts'
import type { DesktopLicenseStateInvalidReason } from './desktop-license.ts'
import { revealApplication } from './electron-reveal.ts'
import { desktopLicenseCopy, type DesktopLicenseCopy } from './license-copy.ts'
import { createDesktopLocalWindow } from './local-window-policy.ts'
import type { DesktopLocale } from './runtime.ts'

const LICENSE_SCHEME = 'shell-desktop-license:'
const LICENSE_DOCUMENT = fileURLToPath(new URL('./native-ui/license.html', import.meta.url))

/** One bounded action emitted by the local activation document. */
export type DesktopLicenseWindowAction =
  | { readonly action: 'activate'; readonly code: string }
  | { readonly action: 'copy'; readonly code: string }
  | { readonly action: 'quit' }

/** Activation callback result consumed by the window. */
export type DesktopLicenseActivationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: DesktopLicenseStateInvalidReason }

/** Decoded state rendered by the activation document. */
export interface DesktopLicenseWindowState {
  readonly locale: DesktopLocale
  readonly productName: string
  readonly machineCode: string
  readonly code: string
  readonly busy: boolean
  readonly copied: boolean
  readonly error?: string
}

/** Inputs required by one activation window. */
export interface DesktopLicenseWindowOptions {
  readonly locale: DesktopLocale
  readonly productName: string
  readonly machineCode: string
  readonly initialReason?: DesktopLicenseStateInvalidReason
  readonly activate: (code: string) => Promise<DesktopLicenseActivationResult>
}

/** Result of the one-shot activation window. */
export type DesktopLicenseWindowResult = 'activated' | 'quit'

/** Parse only bounded navigation emitted by the local activation document. */
export function parseDesktopLicenseWindowAction(href: string): DesktopLicenseWindowAction | undefined {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return undefined
  }
  if (url.protocol !== LICENSE_SCHEME
    || url.username !== '' || url.password !== '' || url.port !== ''
    || url.pathname !== '' || url.hash !== '') {
    return undefined
  }
  const action = url.hostname
  const keys = [...url.searchParams.keys()]
  if (action === 'quit') return keys.length === 0 ? { action } : undefined
  if (action !== 'activate' && action !== 'copy') return undefined
  if (keys.length !== 1 || keys[0] !== 'code') return undefined
  const code = url.searchParams.get('code')
  if (code === null || code.length > MAX_DESKTOP_LICENSE_CODE_LENGTH) return undefined
  return { action, code }
}

/** One-shot activation surface that cannot be dismissed into an unlicensed app. */
export class DesktopLicenseWindow {
  private window: BrowserWindow | undefined
  private settled = false
  private busy = false
  private code = ''
  private copied = false
  private error: string | undefined
  private resolveResult: ((result: DesktopLicenseWindowResult) => void) | undefined
  private rejectResult: ((cause: unknown) => void) | undefined

  constructor(private readonly options: DesktopLicenseWindowOptions) {}

  async run(): Promise<DesktopLicenseWindowResult> {
    const copy = desktopLicenseCopy(this.options.locale)
    if (this.options.initialReason !== undefined) {
      this.error = copy.errors[this.options.initialReason]
    }
    const result = new Promise<DesktopLicenseWindowResult>((resolve, reject) => {
      this.resolveResult = resolve
      this.rejectResult = reject
    })
    const window = createDesktopLocalWindow({
      partition: 'shell-desktop-license',
      title: copy.windowTitle,
      ...auxiliaryWindowChromeOptions(process.platform, true),
      width: 680,
      height: 720,
      useContentSize: true,
      minWidth: 540,
      minHeight: 600,
      resizable: true,
      closable: true,
      minimizable: true,
      maximizable: false,
      fullscreenable: false,
      show: false,
      autoHideMenuBar: true,
      backgroundColor: '#202124',
    })
    this.window = window
    window.accessibleTitle = copy.windowTitle
    window.removeMenu()
    const navigate = (event: Electron.Event, href: string): void => {
      event.preventDefault()
      const action = parseDesktopLicenseWindowAction(href)
      if (action !== undefined) void this.handleAction(action, copy)
    }
    window.webContents.on('will-navigate', navigate)
    window.webContents.on('will-redirect', navigate)
    window.once('ready-to-show', () => {
      if (!this.settled && this.window === window && !window.isDestroyed()) {
        revealApplication(window)
      }
    })
    window.on('closed', () => {
      if (!this.settled) this.finish('quit')
    })
    void this.render().catch(cause => { this.fail(cause) })
    return await result
  }

  /** Reveal the window again, for example from a second-instance activation. */
  show(): void {
    const window = this.window
    if (window !== undefined && !window.isDestroyed()) revealApplication(window)
  }

  private async handleAction(
    action: DesktopLicenseWindowAction,
    copy: DesktopLicenseCopy,
  ): Promise<void> {
    if (this.busy || this.settled) return
    if (action.action === 'quit') {
      this.finish('quit')
      return
    }
    if (action.action === 'copy') {
      clipboard.writeText(this.options.machineCode)
      this.copied = true
      this.code = action.code
      await this.render()
      return
    }
    this.copied = false
    this.code = action.code
    if (normalizeDesktopLicenseCode(action.code) === undefined) {
      this.error = copy.errors.empty
      await this.render()
      return
    }
    this.busy = true
    this.error = undefined
    await this.render()
    try {
      const result = await this.options.activate(action.code)
      if (result.ok) {
        this.finish('activated')
        return
      }
      this.error = copy.errors[result.reason]
    } catch {
      this.error = copy.errors.unknown
    }
    this.busy = false
    await this.render()
  }

  private async render(): Promise<void> {
    const window = this.window
    if (window === undefined || window.isDestroyed()) return
    const state: DesktopLicenseWindowState = {
      locale: this.options.locale,
      productName: this.options.productName,
      machineCode: this.options.machineCode,
      code: this.code,
      busy: this.busy,
      copied: this.copied,
      ...(this.error === undefined ? {} : { error: this.error }),
    }
    const encoded = Buffer.from(JSON.stringify(state), 'utf8').toString('base64url')
    await window.loadFile(LICENSE_DOCUMENT, {
      query: {
        state: encoded,
        locale: this.options.locale,
        platform: process.platform,
        frame: String(auxiliaryWindowHasCustomFrame(process.platform, true)),
      },
    })
    this.copied = false
  }

  private finish(result: DesktopLicenseWindowResult): void {
    if (this.settled) return
    this.settled = true
    const window = this.window
    this.window = undefined
    if (window !== undefined && !window.isDestroyed()) window.destroy()
    this.resolveResult?.(result)
    this.resolveResult = undefined
    this.rejectResult = undefined
  }

  private fail(cause: unknown): void {
    if (this.settled) return
    this.settled = true
    const window = this.window
    this.window = undefined
    if (window !== undefined && !window.isDestroyed()) window.destroy()
    this.rejectResult?.(cause)
    this.resolveResult = undefined
    this.rejectResult = undefined
  }
}
