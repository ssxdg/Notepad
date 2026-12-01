const assert = require('assert')
const fs = require('fs')
const path = require('path')
const { createBridgeServer } = require('../electron/bridgeServer')

const SECRET = 'security-boundary-secret'
const DATA = {
  schemaVersion: 3,
  tabs: [{
    id: 'security-tab',
    accounts: [{
      id: 'security-account',
      username: 'security-user',
      password: SECRET,
      loginTargets: [{ type: 'website', origin: 'https://example.com', enabled: true }],
    }],
  }],
}

function request(action, overrides = {}) {
  return { requestId: 'security-request', action, origin: 'https://example.com', ...overrides }
}

async function verifyBrowserBridge() {
  const { createBrowserBridge } = require('../electron/browserBridge')
  let unlocked = false
  let writes = 0
  const bridge = createBrowserBridge({
    getStatus: () => ({ state: unlocked ? 'unlocked' : 'locked', idleTimeoutMinutes: 15 }),
    handlers: {
      inspectVault: async () => ({ state: 'locked' }),
      unlockVault: async password => {
        if (password !== 'browser-test-password') return { success: false, error: '密码错误' }
        unlocked = true
        return { success: true, data: DATA }
      },
      writeVaultData: async () => { writes++; return { success: true } },
      lockVault: async () => { unlocked = false; return { success: true } },
    },
  })
  const port = await bridge.start(0)
  const endpoint = `http://127.0.0.1:${port}/api/vault`
  const call = (method, args = [], token = '', headers = {}) => fetch(endpoint, {
    method: 'POST',
    headers: { Origin: 'http://localhost:7331', 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify({ method, args }),
  })
  try {
    const hostile = await call('unlockVault', ['browser-test-password'], '', { Origin: 'https://evil.example' })
    assert.strictEqual(hostile.status, 403)
    assert.strictEqual(JSON.stringify(await hostile.json()).includes(SECRET), false)
    assert.strictEqual((await call('inspectVault', [], '', { Origin: '' })).status, 403)
    const rebindingStatus = await new Promise((resolve, reject) => {
      const request = require('http').request(endpoint, {
        method: 'POST', headers: { Host: `evil.example:${port}`, Origin: 'http://localhost:7331', 'Content-Type': 'application/json' },
      }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)) })
      request.on('error', reject)
      request.end(JSON.stringify({ method: 'inspectVault' }))
    })
    assert.strictEqual(rebindingStatus, 403)
    assert.strictEqual((await call('inspectVault', [], '', { 'Content-Type': 'text/plain' })).status, 415)
    const inspection = await call('inspectVault').then(response => response.json())
    assert.strictEqual(inspection.state, 'locked')
    assert.strictEqual(JSON.stringify(inspection).includes(SECRET), false)
    assert.strictEqual((await call('writeVaultData').then(response => response.json())).code, 'LOCKED')
    assert.strictEqual(writes, 0)
    assert.strictEqual((await call('unlockVault', ['wrong']).then(response => response.json())).success, false)
    const authenticated = await call('unlockVault', ['browser-test-password']).then(response => response.json())
    assert.strictEqual(authenticated.data.tabs[0].accounts[0].password, SECRET)
    assert.ok(authenticated.sessionToken)
    assert.strictEqual((await call('writeVaultData', [], 'forged').then(response => response.json())).code, 'LOCKED')
    assert.strictEqual((await call('writeVaultData', [], authenticated.sessionToken).then(response => response.json())).success, true)
    assert.strictEqual(writes, 1)
    assert.strictEqual((await call('openUrl', [], authenticated.sessionToken)).status, 400)
    const response = await call('getStatus', [], authenticated.sessionToken)
    assert.strictEqual(response.headers.get('cache-control'), 'no-store')
    assert.strictEqual(response.headers.get('access-control-allow-origin'), 'http://localhost:7331')
    assert.strictEqual((await response.json()).state, 'unlocked')
    bridge.revokeSessions()
    assert.strictEqual((await call('getStatus', [], authenticated.sessionToken).then(response => response.json())).state, 'locked')
    assert.strictEqual((await call('writeVaultData', [], authenticated.sessionToken).then(response => response.json())).code, 'LOCKED')
  } finally { await bridge.stop() }
}

async function main() {
  await verifyBrowserBridge()
  const locked = createBridgeServer({
    userSid: 'S-1-5-21-security',
    isUnlocked: () => false,
    getVaultData: async () => DATA,
  })
  const lockedResult = await locked.handleMessage({
    token: locked.sessionToken,
    request: request('getCredential', { accountId: 'security-account' }),
  })
  assert.strictEqual(lockedResult.code, 'LOCKED')
  assert.strictEqual(JSON.stringify(lockedResult).includes(SECRET), false)

  const unlocked = createBridgeServer({
    userSid: 'S-1-5-21-security',
    isUnlocked: () => true,
    getVaultData: async () => DATA,
  })
  const phishing = await unlocked.handleMessage({
    token: unlocked.sessionToken,
    request: request('getCredential', {
      origin: 'https://example.com.evil.test',
      accountId: 'security-account',
    }),
  })
  assert.strictEqual(phishing.code, 'NOT_FOUND')
  assert.strictEqual(JSON.stringify(phishing).includes(SECRET), false)

  const forgedMessage = await unlocked.handleMessage({
    token: 'forged-token',
    request: request('getCredential', { accountId: 'security-account' }),
  })
  assert.strictEqual(forgedMessage.code, 'AUTH_FAILED')
  assert.strictEqual(JSON.stringify(forgedMessage).includes(SECRET), false)

  const workerSource = fs.readFileSync(path.join(__dirname, '..', 'browser-extension', 'service-worker.js'), 'utf8')
  assert.match(workerSource, /sender\.url/)
  assert.doesNotMatch(workerSource, /message\.origin/)

  const fillerSource = fs.readFileSync(path.join(__dirname, '..', 'native-bridge', 'Automation', 'CredentialFiller.cs'), 'utf8')
  assert.match(fillerSource, /foreground-changed/)
  assert.match(fillerSource, /ExpectedExecutablePath/)
  assert.doesNotMatch(fillerSource, /Console\.(Write|WriteLine).*Password/)

  console.log('security boundary verification passed')
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
