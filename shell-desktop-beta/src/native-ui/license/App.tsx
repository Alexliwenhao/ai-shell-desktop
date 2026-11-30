import { useEffect, useState } from 'react'
import { AlertTriangle, Check, Copy, KeyRound, MonitorSmartphone, ShieldCheck } from 'lucide-react'
import { Alert, AlertDescription } from '../components/ui/alert.tsx'
import { Button } from '../components/ui/button.tsx'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../components/ui/card.tsx'
import { ScrollArea } from '../components/ui/scroll-area.tsx'
import { DesktopFrame } from '../shared/DesktopFrame.tsx'
import { desktopLicenseCopy, type DesktopLicenseCopy } from '../../license-copy.ts'
import type { DesktopLicenseWindowState } from '../../license-window.ts'
import type { DesktopLocale } from '../../runtime.ts'

const SCHEME = 'shell-desktop-license:'

/** Build one bounded action URL emitted by the local document. */
export function licenseActionHref(
  action: 'activate' | 'copy' | 'quit',
  code?: string,
): string {
  const url = new URL(`${SCHEME}//${action}`)
  if (code !== undefined) url.searchParams.set('code', code)
  return url.href
}

/** Decode the window state passed by the main process. */
export function decodeLicenseWindowState(search: string): DesktopLicenseWindowState | undefined {
  const encoded = new URLSearchParams(search).get('state')
  if (encoded === null || encoded.length > 256_000) return undefined
  try {
    const normalized = encoded.replaceAll('-', '+').replaceAll('_', '/')
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
    const value: unknown = JSON.parse(new TextDecoder().decode(
      Uint8Array.from(atob(padded), character => character.charCodeAt(0)),
    ))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    const record = value as Record<string, unknown>
    if (typeof record.machineCode !== 'string'
      || typeof record.productName !== 'string'
      || typeof record.code !== 'string'
      || typeof record.busy !== 'boolean'
      || typeof record.copied !== 'boolean') {
      return undefined
    }
    return value as DesktopLicenseWindowState
  } catch {
    return undefined
  }
}

export interface LicenseActivationViewProps {
  readonly state: DesktopLicenseWindowState
  readonly copy: DesktopLicenseCopy
  readonly onActivate: (code: string) => void
  readonly onCopy: (code: string) => void
  readonly onQuit: () => void
}

/** Pure activation surface; all navigation is delegated to the harness. */
export function LicenseActivationView({
  state,
  copy,
  onActivate,
  onCopy,
  onQuit,
}: LicenseActivationViewProps): JSX.Element {
  const [code, setCode] = useState(state.code)
  const [error, setError] = useState(state.error)
  const [busy, setBusy] = useState(state.busy)
  const [copied, setCopied] = useState(state.copied)
  useEffect(() => {
    document.title = copy.windowTitle
  }, [copy.windowTitle])
  const submit = (): void => {
    if (busy) return
    if (code.trim().length === 0) {
      setError(copy.errors.empty)
      return
    }
    setError(undefined)
    setCopied(false)
    setBusy(true)
    onActivate(code)
  }
  return <>
    <DesktopFrame />
    <main className="dshNativeContent h-screen overflow-hidden p-5 sm:p-6">
      <section className="mx-auto flex h-full w-full max-w-2xl flex-col gap-4">
        <header className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">{copy.title}</h1>
          <p className="text-sm text-muted-foreground">{state.productName} · {copy.subtitle}</p>
        </header>
        <ScrollArea className="min-h-0 flex-1 pr-3">
          <div className="space-y-4 pb-1">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <MonitorSmartphone className="size-4" />{copy.machineCodeLabel}
                </CardTitle>
                <CardDescription>{copy.machineCodeHint}</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/40 p-3">
                  <code className="min-w-0 flex-1 font-mono text-sm font-semibold tracking-[0.18em] select-all">
                    {state.machineCode}
                  </code>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => { setCopied(false); onCopy(code) }}
                  >
                    {copied ? <Check /> : <Copy />}{copied ? copy.copied : copy.copy}
                  </Button>
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <KeyRound className="size-4" />{copy.activationCodeLabel}
                </CardTitle>
                <CardDescription>{copy.activationCodeHint}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <textarea
                  autoFocus
                  className="min-h-32 w-full resize-y rounded-lg border border-input bg-transparent px-3 py-2 font-mono text-xs leading-relaxed break-all shadow-xs outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={busy}
                  onChange={event => { setCode(event.target.value) }}
                  placeholder={copy.activationCodePlaceholder}
                  spellCheck={false}
                  value={code}
                />
                {error === undefined ? null : <Alert variant="destructive">
                  <AlertTriangle className="size-4" />
                  <AlertDescription>{error}</AlertDescription>
                </Alert>}
                {copied ? <p className="flex items-center gap-1.5 text-sm text-emerald-600 dark:text-emerald-400">
                  <Check className="size-4" />{copy.copied}
                </p> : null}
              </CardContent>
            </Card>
          </div>
        </ScrollArea>
        <footer className="flex shrink-0 items-center justify-between gap-2 border-t pt-4">
          <Button variant="ghost" disabled={busy} onClick={onQuit}>{copy.quit}</Button>
          <Button disabled={busy} onClick={submit}>{busy ? copy.activating : copy.activate}</Button>
        </footer>
        <p className="flex items-start gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />{copy.offlineNotice}
        </p>
      </section>
    </main>
  </>
}

/** Decode the local document state and render the activation surface. */
export function LicenseApp(): JSX.Element {
  const state = decodeLicenseWindowState(window.location.search)
  const locale: DesktopLocale = state?.locale
    ?? (new URLSearchParams(window.location.search).get('locale') === 'zh' ? 'zh' : 'en')
  const copy = desktopLicenseCopy(locale)
  if (state === undefined) {
    return <><DesktopFrame /><main className="dshNativeContent flex h-screen flex-col items-center justify-center gap-4 p-6 text-center">
      <Alert variant="destructive" className="max-w-md">
        <AlertTriangle className="size-4" />
        <AlertDescription>{desktopLicenseCopy('en').errors.unknown}</AlertDescription>
      </Alert>
      <Button variant="outline" onClick={() => { window.location.href = licenseActionHref('quit') }}>{desktopLicenseCopy('en').quit}</Button>
    </main></>
  }
  return <LicenseActivationView
    copy={copy}
    onActivate={next => { window.location.href = licenseActionHref('activate', next) }}
    onCopy={next => { window.location.href = licenseActionHref('copy', next) }}
    onQuit={() => { window.location.href = licenseActionHref('quit') }}
    state={state}
  />
}
