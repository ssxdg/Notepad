const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

let settingsApi = {}
try {
  settingsApi = require('../electron/appSettingsManager')
} catch {}

assert.strictEqual(typeof settingsApi.createAppSettingsManager, 'function', 'app settings manager should exist')
assert.strictEqual(typeof settingsApi.normalizeIdleTimeoutMinutes, 'function', 'idle timeout validation should exist')

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'safevault-app-settings-'))
const settingsFile = path.join(directory, 'settings.json')

try {
  const manager = settingsApi.createAppSettingsManager({ settingsFile })
  assert.deepStrictEqual(manager.readSettings(), { idleTimeoutMinutes: 15, iconId: 4 })
  assert.deepStrictEqual(manager.saveIdleTimeoutMinutes(90), {
    success: true,
    settings: { idleTimeoutMinutes: 90, iconId: 4 },
  })
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { idleTimeoutMinutes: 90, iconId: 4 })
  assert.deepStrictEqual(manager.saveIconId(2).settings, { idleTimeoutMinutes: 90, iconId: 2 })
  assert.deepStrictEqual(manager.saveIdleTimeoutMinutes(0).settings, { idleTimeoutMinutes: 0, iconId: 2 })
  assert.strictEqual(manager.readSettings().idleTimeoutMinutes, 0)
  assert.strictEqual(manager.readSettings().iconId, 2)
  // 用真实加密替代系统密钥服务，验证凭据落盘、重启读取和关闭免密的行为。
  const crypto = require('crypto')
  const key = crypto.randomBytes(32)
  const safeStorageApi = {
    isEncryptionAvailable: () => true,
    encryptString: value => {
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
      return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()])
    },
    decryptString: value => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
      decipher.setAuthTag(value.subarray(-16))
      return Buffer.concat([decipher.update(value.subarray(12, -16)), decipher.final()]).toString('utf8')
    },
  }
  const trusted = settingsApi.createAppSettingsManager({ settingsFile, safeStorageApi })
  assert.strictEqual(trusted.saveTheme('compact').success, true)
  assert.strictEqual(settingsApi.createAppSettingsManager({ settingsFile }).readSettings().theme, 'compact')
  assert.strictEqual(trusted.saveTheme('custom:personal-theme').success, true)
  assert.strictEqual(trusted.saveTheme('unexpected').success, false)
  assert.strictEqual(trusted.rememberPassword('001234').success, true)
  assert.strictEqual(fs.readFileSync(settingsFile, 'utf8').includes('001234'), false)
  const restarted = settingsApi.createAppSettingsManager({ settingsFile, safeStorageApi })
  assert.strictEqual(restarted.readRememberedPassword(), '001234')
  assert.strictEqual(restarted.readSettings().theme, 'custom:personal-theme')
  assert.strictEqual(restarted.readSettings().idleTimeoutMinutes, 0)
  restarted.saveIconId(3)
  assert.strictEqual(restarted.readRememberedPassword(), '001234')
  restarted.saveIdleTimeoutMinutes(15)
  assert.strictEqual(restarted.readRememberedPassword(), null)
  assert.strictEqual(restarted.readSettings().protectedPassword, undefined)
  trusted.rememberPassword('001234')
  assert.strictEqual(trusted.saveIdleTimeoutMinutes(0, { forgetPassword: true }).success, true)
  assert.strictEqual(trusted.readRememberedPassword(), null)
  assert.strictEqual(trusted.readSettings().idleTimeoutMinutes, 0)
  const unavailable = settingsApi.createAppSettingsManager({ settingsFile })
  assert.strictEqual(unavailable.rememberPassword('001234').success, false)
  assert.strictEqual(unavailable.readRememberedPassword(), null)
  const insecure = settingsApi.createAppSettingsManager({ settingsFile, safeStorageApi: {
    ...safeStorageApi, getSelectedStorageBackend: () => 'basic_text',
  } })
  assert.strictEqual(insecure.rememberPassword('001234').success, false)
  assert.strictEqual(trusted.rememberPassword('001234').success, true)
  const broken = settingsApi.createAppSettingsManager({ settingsFile, safeStorageApi: {
    ...safeStorageApi, decryptString: () => { throw new Error('系统账户已变化') },
  } })
  assert.throws(() => broken.readRememberedPassword(), /系统账户已变化/)
  assert.deepStrictEqual(manager.saveIdleTimeoutMinutes(1441), {
    success: false,
    error: '自动锁定时间必须是 1 到 1440 分钟，或选择不自动锁定。',
  })
  fs.writeFileSync(settingsFile, '{invalid json', 'utf8')
  assert.deepStrictEqual(manager.readSettings(), { idleTimeoutMinutes: 15, iconId: 4 })
} finally {
  fs.rmSync(directory, { recursive: true, force: true })
}

console.log('app settings verification passed')
