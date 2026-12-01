// 开发浏览器复用 electronAPI 的业务接口，令牌只保存在页面内存，不保存主密码或密码库副本。
export function installBrowserBridge() {
  let sessionToken = ''
  const statusListeners = new Set()
  const notifyStatus = status => statusListeners.forEach(listener => listener(status))

  const invoke = async (method, ...args) => {
    const requestToken = sessionToken
    try {
      const response = await fetch('http://127.0.0.1:7332/api/vault', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${requestToken}` },
        body: JSON.stringify({ method, args }),
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      })
      const result = await response.json()
      // 忽略上次会话迟到的锁定响应，避免覆盖用户刚完成的新一次解锁。
      if (result?.code === 'LOCKED' && requestToken !== sessionToken) return { success: false, stale: true }
      if (result?.sessionToken) {
        sessionToken = result.sessionToken
        delete result.sessionToken
      }
      if (result?.code === 'LOCKED' || (method === 'lockVault' && result?.success)) {
        sessionToken = ''
        notifyStatus({ state: 'locked', reason: 'browser-session' })
      }
      return result
    } catch {
      if (requestToken !== sessionToken) return { success: false, stale: true }
      sessionToken = ''
      const error = '无法连接桌面密码库。请保持桌面应用运行；若刚更新程序，请从托盘完整退出后重新启动。'
      notifyStatus({ state: 'locked', reason: 'disconnected', error })
      return { success: false, error }
    }
  }

  window.electronAPI = {
    isBrowser: true,
    ...Object.fromEntries([
      'inspectVault', 'unlockVault', 'createVault', 'migrateVault', 'lockVault',
      'touchVault', 'setVaultIdleTimeout', 'writeVaultData', 'copySecret',
      'normalizeWebsiteTarget', 'getAppIcon', 'readCustomThemes', 'clipboardHistoryAction',
    ].map(method => [method, (...args) => invoke(method, ...args)])),
    onVaultStatusChanged: callback => {
      statusListeners.add(callback)
      // 轮询不刷新空闲计时；桌面锁定、断开连接或令牌失效时及时清除网页中的敏感数据。
      let pending = false
      const timer = setInterval(async () => {
        if (!sessionToken || pending) return
        pending = true
        try {
          const status = await invoke('getStatus')
          if (status?.state) callback(status)
        } finally { pending = false }
      }, 1000)
      return () => { clearInterval(timer); statusListeners.delete(callback) }
    },
  }
}
