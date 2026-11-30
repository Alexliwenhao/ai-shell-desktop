/** Localized copy for the pre-startup activation window. */

import type { DesktopLicenseStateInvalidReason } from './desktop-license.ts'
import type { DesktopLocale } from './runtime.ts'

export type DesktopLicenseErrorKey =
  | DesktopLicenseStateInvalidReason
  | 'empty'
  | 'unknown'

export interface DesktopLicenseCopy {
  readonly windowTitle: string
  readonly title: string
  readonly subtitle: string
  readonly machineCodeLabel: string
  readonly machineCodeHint: string
  readonly copy: string
  readonly copied: string
  readonly activationCodeLabel: string
  readonly activationCodeHint: string
  readonly activationCodePlaceholder: string
  readonly activate: string
  readonly activating: string
  readonly quit: string
  readonly offlineNotice: string
  readonly machineIdentityUnavailable: string
  readonly errors: Readonly<Record<DesktopLicenseErrorKey, string>>
}

const english: DesktopLicenseCopy = {
  windowTitle: 'Activate AI Shell Desktop',
  title: 'Activate AI Shell Desktop',
  subtitle: 'This device is not activated yet. Send the machine code below to your license provider, then paste the activation code you receive.',
  machineCodeLabel: 'Machine code for this device',
  machineCodeHint: 'The code is derived from this computer and stays the same across app updates and data resets.',
  copy: 'Copy',
  copied: 'Copied',
  activationCodeLabel: 'Activation code',
  activationCodeHint: 'Paste the complete code starting with ASL2.',
  activationCodePlaceholder: 'ASL2.…',
  activate: 'Activate',
  activating: 'Checking…',
  quit: 'Quit',
  offlineNotice: 'The activation code is verified offline. No license data leaves this computer.',
  machineIdentityUnavailable: 'AI Shell Desktop could not read this device’s stable identity. Restart the app. If the problem continues, check whether security software is blocking the system machine identity service.',
  errors: {
    empty: 'Paste an activation code before activating.',
    malformed: 'This activation code is not valid. Copy the complete code and try again.',
    signature: 'This activation code failed its signature check. Request a new code from your license provider.',
    'machine-mismatch': 'This activation code belongs to a different machine. Send the machine code shown above to your license provider.',
    expired: 'This activation code has expired. Request a renewed code from your license provider.',
    'clock-rollback': 'The system clock moved backwards after this license was last used. Correct the date and time, then try again.',
    unknown: 'The activation code could not be verified. Try again or contact your license provider.',
  },
}

const chinese: DesktopLicenseCopy = {
  windowTitle: '激活 AI Shell Desktop',
  title: '激活 AI Shell Desktop',
  subtitle: '此设备尚未激活。请将下方机器码发送给授权方，收到激活码后粘贴到下方完成激活。',
  machineCodeLabel: '本机机器码',
  machineCodeHint: '机器码由这台电脑生成，应用升级或重置数据后保持不变。',
  copy: '复制',
  copied: '已复制',
  activationCodeLabel: '激活码',
  activationCodeHint: '请粘贴以 ASL2 开头的完整激活码。',
  activationCodePlaceholder: 'ASL2.…',
  activate: '激活',
  activating: '正在校验…',
  quit: '退出',
  offlineNotice: '激活码在本机离线校验，授权信息不会上传到网络。',
  machineIdentityUnavailable: '无法读取本机的稳定标识。请重启应用；如果问题仍然存在，请检查安全软件是否拦截了系统机器标识服务。',
  errors: {
    empty: '请先粘贴激活码。',
    malformed: '激活码格式不正确，请复制完整激活码后重试。',
    signature: '激活码签名校验失败，请向授权方重新申请。',
    'machine-mismatch': '该激活码不属于这台机器，请将上方机器码发送给授权方重新申请。',
    expired: '该激活码已过期，请向授权方申请续期。',
    'clock-rollback': '检测到系统时间被回拨，请将日期和时间校正后重试。',
    unknown: '激活码校验失败，请重试或联系授权方。',
  },
}

/** Return the activation-window copy for one Desktop locale. */
export function desktopLicenseCopy(locale: DesktopLocale): DesktopLicenseCopy {
  return locale === 'zh' ? chinese : english
}
