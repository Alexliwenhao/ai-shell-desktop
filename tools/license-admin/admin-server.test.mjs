import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { startAdminServer } from './admin-server.ts'
import { verifyDesktopLicenseCode } from '../../shell-desktop/src/desktop-license-codec.ts'

const root = await mkdtemp(join(tmpdir(), 'ai-shell-license-admin-'))
const keyPath = join(root, 'private-key.pem')
const ledgerPath = join(root, 'ledger.json')
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
await writeFile(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 })
const publicKeyBase64 = Buffer.from(publicKey.export({ type: 'spki', format: 'der' })).toString('base64')
const server = await startAdminServer({
  keyPath,
  ledgerPath,
  uiPath: resolve(import.meta.dirname, 'admin-ui.html'),
})
const base = server.url.slice(0, server.url.indexOf('/#'))

after(async () => {
  await server.close()
  await rm(root, { recursive: true, force: true })
})

function authorized(init = {}) {
  return {
    ...init,
    headers: {
      Authorization: `Bearer ${server.token}`,
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(init.headers ?? {}),
    },
  }
}

test('serves the console and rejects unauthenticated API requests', async () => {
  const page = await fetch(`${base}/`)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /AI Shell Desktop · License 管理台/)
  const unauthorized = await fetch(`${base}/api/state`)
  assert.equal(unauthorized.status, 401)
})

test('issues a time-limited ASL2 code, records it, and verifies it', async () => {
  const machineCode = '7K2M9Q4RXT8V'
  const issuedResponse = await fetch(`${base}/api/issue`, authorized({
    method: 'POST',
    body: JSON.stringify({
      machineCode,
      customer: '测试客户',
      note: 'unit test',
      mode: 'days',
      days: 30,
    }),
  }))
  assert.equal(issuedResponse.status, 200, issuedResponse.status === 200 ? undefined : await issuedResponse.text())
  const issued = await issuedResponse.json()
  assert.match(issued.record.code, /^ASL2\./)
  assert.equal(issued.record.machineCode, machineCode)
  assert.equal(issued.record.customer, '测试客户')

  const verification = verifyDesktopLicenseCode(issued.record.code, {
    machineCode,
    publicKey: publicKeyBase64,
  })
  assert.equal(verification.status, 'valid')
  assert.equal(verification.claims.licenseId, issued.record.licenseId)
  assert.equal(verification.claims.expiresAt, issued.record.expiresAt)
  assert.ok(Date.parse(issued.record.expiresAt) > Date.now())

  const verifyResponse = await fetch(`${base}/api/verify`, authorized({
    method: 'POST',
    body: JSON.stringify({ machineCode, code: issued.record.code }),
  }))
  assert.equal(verifyResponse.status, 200)
  assert.equal((await verifyResponse.json()).status, 'valid')

  const state = await (await fetch(`${base}/api/state`, authorized())).json()
  assert.equal(state.records.length, 1)
  assert.equal(state.key.fingerprint.length, 16)
  assert.equal(state.key.publicKeyBase64, publicKeyBase64)

  const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.equal(ledger.version, 1)
  assert.equal(ledger.records[0].licenseId, issued.record.licenseId)
})

test('rejects invalid machine codes and bad validity combinations', async () => {
  const invalidMachine = await fetch(`${base}/api/issue`, authorized({
    method: 'POST',
    body: JSON.stringify({ machineCode: 'NOT-A-CODE', mode: 'days', days: 30 }),
  }))
  assert.equal(invalidMachine.status, 400)
  const badMode = await fetch(`${base}/api/issue`, authorized({
    method: 'POST',
    body: JSON.stringify({ machineCode: '7K2M9Q4RXT8V', mode: 'perpetual', days: 30 }),
  }))
  assert.equal(badMode.status, 400)
})
