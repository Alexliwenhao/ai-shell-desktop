import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => {
  type Listener = (event: { preventDefault(): void }, href: string) => void
  const windows: BrowserWindow[] = []
  class BrowserWindow {
    readonly onceListeners = new Map<string, (...args: unknown[]) => void>()
    readonly listeners = new Map<string, (...args: unknown[]) => void>()
    readonly webListeners = new Map<string, Listener>()
    readonly webContents = {
      setWindowOpenHandler: vi.fn(),
      on: vi.fn((event: string, listener: Listener) => { this.webListeners.set(event, listener) }),
    }
    accessibleTitle = ''
    destroyed = false
    readonly isDestroyed = vi.fn(() => this.destroyed)
    readonly show = vi.fn()
    readonly focus = vi.fn()
    readonly restore = vi.fn()
    readonly removeMenu = vi.fn()
    readonly destroy = vi.fn(() => { this.destroyed = true })
    readonly loadFile = vi.fn(async () => {})
    readonly once = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      this.onceListeners.set(event, listener)
    })
    readonly on = vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      this.listeners.set(event, listener)
    })
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
      windows.push(this)
    }
  }
  return {
    app: { isHidden: vi.fn(() => false), show: vi.fn() },
    BrowserWindow,
    windows,
    clipboard: { writeText: vi.fn() },
  }
})

vi.mock('electron', () => ({
  app: electron.app,
  BrowserWindow: electron.BrowserWindow,
  clipboard: electron.clipboard,
}))

import {
  DesktopLicenseWindow,
  parseDesktopLicenseWindowAction,
} from '../src/license-window.ts'
import { LicenseActivationView, decodeLicenseWindowState, licenseActionHref } from '../src/native-ui/license/App.tsx'
import { desktopLicenseCopy } from '../src/license-copy.ts'
import type { DesktopLicenseWindowState } from '../src/license-window.ts'

describe('license window navigation', () => {
  it('accepts only bounded local action URLs', () => {
    expect(parseDesktopLicenseWindowAction('shell-desktop-license://activate?code=ASL2.abc.def')).toEqual({
      action: 'activate',
      code: 'ASL2.abc.def',
    })
    expect(parseDesktopLicenseWindowAction('shell-desktop-license://copy?code=')).toEqual({
      action: 'copy',
      code: '',
    })
    expect(parseDesktopLicenseWindowAction('shell-desktop-license://quit')).toEqual({ action: 'quit' })
    expect(parseDesktopLicenseWindowAction('https://activate?code=ASL2.abc.def')).toBeUndefined()
    expect(parseDesktopLicenseWindowAction('shell-desktop-license://activate?code=a&extra=b')).toBeUndefined()
    expect(parseDesktopLicenseWindowAction('shell-desktop-license://quit?code=a')).toBeUndefined()
    expect(parseDesktopLicenseWindowAction(`shell-desktop-license://activate?code=${'a'.repeat(9000)}`)).toBeUndefined()
  })
})

describe('DesktopLicenseWindow', () => {
  it('quits without starting the application', async () => {
    electron.windows.length = 0
    vi.clearAllMocks()
    const window = new DesktopLicenseWindow({
      locale: 'en',
      productName: 'AI Shell Desktop',
      machineCode: '7K2M9Q4RXT8V',
      activate: async () => ({ ok: true }),
    })
    const result = window.run()
    const browserWindow = electron.windows[0]
    expect(browserWindow).toBeDefined()
    const navigate = browserWindow?.webContents.on.mock.calls.find(call => call[0] === 'will-navigate')?.[1]
    expect(navigate).toBeDefined()
    navigate?.({ preventDefault: vi.fn() }, 'shell-desktop-license://quit')
    await expect(result).resolves.toBe('quit')
    expect(browserWindow?.destroy).toHaveBeenCalled()
  })

  it('activates only after the submitted code is accepted', async () => {
    electron.windows.length = 0
    vi.clearAllMocks()
    const activate = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: 'machine-mismatch' })
      .mockResolvedValueOnce({ ok: true })
    const window = new DesktopLicenseWindow({
      locale: 'en',
      productName: 'AI Shell Desktop',
      machineCode: '7K2M9Q4RXT8V',
      activate,
    })
    const result = window.run()
    const browserWindow = electron.windows[0]
    const navigate = browserWindow?.webContents.on.mock.calls.find(call => call[0] === 'will-navigate')?.[1]
    expect(navigate).toBeDefined()
    navigate?.({ preventDefault: vi.fn() }, 'shell-desktop-license://activate?code=ASL2.bad.code')
    await vi.waitFor(() => { expect(activate).toHaveBeenCalledTimes(1) })
    await vi.waitFor(() => { expect(browserWindow?.loadFile.mock.calls.length).toBeGreaterThanOrEqual(2) })
    expect(browserWindow?.destroyed).toBe(false)
    navigate?.({ preventDefault: vi.fn() }, 'shell-desktop-license://activate?code=ASL2.good.code')
    await expect(result).resolves.toBe('activated')
    expect(activate).toHaveBeenCalledTimes(2)
    expect(browserWindow?.destroyed).toBe(true)
  })

  it('copies the machine code without activating', async () => {
    electron.windows.length = 0
    vi.clearAllMocks()
    const activate = vi.fn()
    const window = new DesktopLicenseWindow({
      locale: 'zh',
      productName: 'AI Shell Desktop',
      machineCode: '7K2M9Q4RXT8V',
      activate,
    })
    const result = window.run()
    const browserWindow = electron.windows[0]
    const navigate = browserWindow?.webContents.on.mock.calls.find(call => call[0] === 'will-navigate')?.[1]
    navigate?.({ preventDefault: vi.fn() }, 'shell-desktop-license://copy?code=ASL2.partial')
    await vi.waitFor(() => { expect(electron.clipboard.writeText).toHaveBeenCalledWith('7K2M9Q4RXT8V') })
    expect(activate).not.toHaveBeenCalled()
    expect(browserWindow?.destroyed).toBe(false)
    navigate?.({ preventDefault: vi.fn() }, 'shell-desktop-license://quit')
    await expect(result).resolves.toBe('quit')
  })
})

describe('license activation native UI', () => {
  const state: DesktopLicenseWindowState = {
    locale: 'en',
    productName: 'AI Shell Desktop',
    machineCode: '7K2M9Q4RXT8V',
    code: '',
    busy: false,
    copied: false,
    error: 'This activation code belongs to a different machine.',
  }

  it('builds bounded local action links', () => {
    expect(licenseActionHref('activate', 'ASL2.abc.def')).toBe('shell-desktop-license://activate?code=ASL2.abc.def')
    expect(licenseActionHref('quit')).toBe('shell-desktop-license://quit')
  })

  it('decodes the state passed by the main process', () => {
    const encoded = Buffer.from(JSON.stringify(state), 'utf8').toString('base64url')
    expect(decodeLicenseWindowState(`?state=${encoded}`)).toEqual(state)
    expect(decodeLicenseWindowState('?state=not-base64')).toBeUndefined()
    expect(decodeLicenseWindowState('?state=')).toBeUndefined()
  })

  it('renders the machine code, activation field, and error copy', () => {
    vi.stubGlobal('window', { location: { search: '' } })
    try {
      const markup = renderToStaticMarkup(createElement(LicenseActivationView, {
        state,
        copy: desktopLicenseCopy('en'),
        onActivate: vi.fn(),
        onCopy: vi.fn(),
        onQuit: vi.fn(),
      }))
      expect(markup).toContain('7K2M9Q4RXT8V')
      expect(markup).toContain('Activation code')
      expect(markup).toContain('different machine')
      expect(markup).toContain('Activate')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
