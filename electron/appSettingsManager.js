const fs = require('fs')
const path = require('path')

const DEFAULT_APP_SETTINGS = Object.freeze({ idleTimeoutMinutes: 15, iconId: 4 })

function isValidIconId(value) {
  return Number.isInteger(value) && value >= 1 && value <= 4
}

function isValidTheme(value) {
  return ['secure', 'compact', 'warm'].includes(value) || (typeof value === 'string' && /^custom:[a-z][a-z0-9-]{2,31}$/.test(value))
}

function isValidIdleTimeoutMinutes(value) {
  return Number.isInteger(value) && value >= 0 && value <= 1440
}

function normalizeIdleTimeoutMinutes(value, fallback = DEFAULT_APP_SETTINGS.idleTimeoutMinutes) {
  return isValidIdleTimeoutMinutes(value) ? value : fallback
}

function getDefaultSettingsFile() {
  const { app } = require('electron')
  return path.join(app.getPath('userData'), 'safe_vault_settings.json')
}

function createAppSettingsManager({ settingsFile, fsApi = fs, safeStorageApi } = {}) {
  const targetFile = settingsFile || getDefaultSettingsFile()

  function readSettings() {
    try {
      const parsed = JSON.parse(fsApi.readFileSync(targetFile, 'utf8'))
      return {
        idleTimeoutMinutes: normalizeIdleTimeoutMinutes(parsed?.idleTimeoutMinutes),
        iconId: isValidIconId(parsed?.iconId) ? parsed.iconId : DEFAULT_APP_SETTINGS.iconId,
        // 仅保留系统加密后的凭据；旧配置无需迁移，也不保存明文主密码。
        ...(typeof parsed?.protectedPassword === 'string' ? { protectedPassword: parsed.protectedPassword } : {}),
        ...(isValidTheme(parsed?.theme) ? { theme: parsed.theme } : {}),
      }
    } catch {
      return { ...DEFAULT_APP_SETTINGS }
    }
  }

  function canRememberPassword() {
    return Boolean(safeStorageApi?.isEncryptionAvailable())
      && safeStorageApi.getSelectedStorageBackend?.() !== 'basic_text'
  }

  function rememberPassword(password) {
    if (!canRememberPassword()) return { success: false, error: '系统加密服务不可用，无法开启本机免密。' }
    if (typeof password !== 'string' || !password) return { success: false, error: '主密码不能为空。' }
    try {
      const settings = { ...readSettings(), idleTimeoutMinutes: 0,
        protectedPassword: safeStorageApi.encryptString(password).toString('base64') }
      fsApi.mkdirSync(path.dirname(targetFile), { recursive: true })
      fsApi.writeFileSync(`${targetFile}.tmp`, JSON.stringify(settings, null, 2), 'utf8')
      fsApi.renameSync(`${targetFile}.tmp`, targetFile)
      return { success: true }
    } catch (error) {
      return { success: false, error: error.message }
    }
  }

  function readRememberedPassword() {
    const settings = readSettings()
    if (settings.idleTimeoutMinutes !== 0 || !settings.protectedPassword || !canRememberPassword()) return null
    return safeStorageApi.decryptString(Buffer.from(settings.protectedPassword, 'base64'))
  }

  function saveIdleTimeoutMinutes(minutes, { forgetPassword = false } = {}) {
    if (!isValidIdleTimeoutMinutes(minutes)) {
      return { success: false, error: '自动锁定时间必须是 1 到 1440 分钟，或选择不自动锁定。' }
    }
    try {
      fsApi.mkdirSync(path.dirname(targetFile), { recursive: true })
      const temporaryFile = `${targetFile}.tmp`
      const settings = { ...readSettings(), idleTimeoutMinutes: minutes }
      // 恢复定时锁定时同时撤销重启免密，避免下次启动绕过用户的锁定选择。
      if (minutes > 0 || forgetPassword) delete settings.protectedPassword
      fsApi.writeFileSync(temporaryFile, JSON.stringify(settings, null, 2), 'utf8')
      fsApi.renameSync(temporaryFile, targetFile)
      return { success: true, settings }
    } catch (error) {
      return { success: false, error: error.message }
    }
  }

  function saveIconId(iconId) {
    if (!isValidIconId(iconId)) return { success: false, error: '无效的图标选项。' }
    try {
      fsApi.mkdirSync(path.dirname(targetFile), { recursive: true })
      const temporaryFile = `${targetFile}.tmp`
      // 与自动锁定设置写入同一文件时保留其他设置，避免切换图标覆盖锁定时间。
      const settings = { ...readSettings(), iconId }
      fsApi.writeFileSync(temporaryFile, JSON.stringify(settings, null, 2), 'utf8')
      fsApi.renameSync(temporaryFile, targetFile)
      return { success: true, settings }
    } catch (error) {
      return { success: false, error: error.message }
    }
  }

  function saveTheme(theme) {
    if (!isValidTheme(theme)) return { success: false, error: '无效的主题选项。' }
    try {
      // 封面在解锁前无法读取业务数据，仅在独立配置中保留不含敏感信息的主题引用。
      const settings = { ...readSettings(), theme }
      fsApi.mkdirSync(path.dirname(targetFile), { recursive: true })
      fsApi.writeFileSync(`${targetFile}.tmp`, JSON.stringify(settings, null, 2), 'utf8')
      fsApi.renameSync(`${targetFile}.tmp`, targetFile)
      return { success: true, theme }
    } catch (error) {
      return { success: false, error: error.message }
    }
  }

  return { readSettings, saveIdleTimeoutMinutes, saveIconId, saveTheme, canRememberPassword, rememberPassword, readRememberedPassword }
}

module.exports = {
  DEFAULT_APP_SETTINGS,
  createAppSettingsManager,
  normalizeIdleTimeoutMinutes,
  isValidIconId,
}
