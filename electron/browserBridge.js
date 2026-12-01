const http = require('http')
const { randomBytes } = require('crypto')

const ALLOWED_ORIGINS = new Set(['http://localhost:7331', 'http://127.0.0.1:7331'])
const PUBLIC_METHODS = new Set(['inspectVault', 'unlockVault', 'createVault', 'migrateVault', 'getAppIcon', 'readCustomThemes'])
const ALLOWED_METHODS = new Set([
  ...PUBLIC_METHODS, 'getStatus', 'writeVaultData', 'lockVault', 'touchVault',
  'setVaultIdleTimeout', 'copySecret', 'normalizeWebsiteTarget', 'clipboardHistoryAction',
])
const MAX_BODY_BYTES = 16 * 1024 * 1024

// 仅供开发页面连接正在运行的桌面端，不另建文件读写或密码库会话。
function createBrowserBridge({ handlers, getStatus }) {
  const sessions = new Set()
  let server = null

  function revokeSessions() { sessions.clear() }

  async function handleRequest(request, response) {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const send = (status, value) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify(value))
    }
    // 同时校验 Host 和 Origin，阻止跨站请求及域名重绑定访问本机密码库。
    if (!/^127\.0\.0\.1:\d+$/.test(request.headers.host || '') || !ALLOWED_ORIGINS.has(request.headers.origin)) {
      send(403, { success: false, error: '不允许的浏览器来源。' })
      return
    }
    response.setHeader('Access-Control-Allow-Origin', request.headers.origin)
    response.setHeader('Vary', 'Origin')
    if (request.url !== '/api/vault') {
      send(404, { success: false, error: '接口不存在。' })
      return
    }
    if (request.method === 'OPTIONS') {
      response.setHeader('Access-Control-Allow-Methods', 'POST')
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
      response.writeHead(204)
      response.end()
      return
    }
    if (request.method !== 'POST') {
      send(405, { success: false, error: '仅支持 POST 请求。' })
      return
    }
    if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      send(415, { success: false, error: '需要 JSON 请求。' })
      return
    }
    try {
      const chunks = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          send(413, { success: false, error: '数据过大，请减少单次修改内容。' })
          return
        }
        chunks.push(chunk)
      }
      let payload
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
      catch { send(400, { success: false, error: '请求格式错误。' }); return }
      const { method, args = [] } = payload || {}
      if (!ALLOWED_METHODS.has(method) || !Array.isArray(args) || args.length > 3
        || (method !== 'getStatus' && typeof handlers[method] !== 'function')) {
        send(400, { success: false, error: '不支持的浏览器操作。' })
        return
      }
      const token = request.headers.authorization?.replace(/^Bearer /, '')
      const authenticated = sessions.has(token) && getStatus().state === 'unlocked'
      if (!PUBLIC_METHODS.has(method) && !authenticated) {
        send(200, { success: false, code: 'LOCKED', state: 'locked', reason: 'browser-session', error: '请重新输入主密码连接桌面密码库。' })
        return
      }
      if (method === 'getStatus') {
        send(200, getStatus())
        return
      }
      const result = await handlers[method](...args)
      if (['unlockVault', 'createVault', 'migrateVault'].includes(method) && result?.success) {
        if (getStatus().state !== 'unlocked') {
          send(200, { success: false, code: 'LOCKED', state: 'locked', error: '密码库已锁定，请重新连接。' })
          return
        }
        // 每次页面连接都重新验证主密码；令牌只在页面内存中保存，锁定时统一失效。
        const sessionToken = randomBytes(32).toString('base64url')
        if (sessions.size >= 32) sessions.delete(sessions.values().next().value)
        sessions.add(sessionToken)
        send(200, { ...result, status: getStatus(), sessionToken })
        return
      }
      if (getStatus().state !== 'unlocked') revokeSessions()
      // 异步操作期间若发生锁定，不再返回可能包含敏感内容的旧结果。
      if (!PUBLIC_METHODS.has(method) && method !== 'lockVault' && !sessions.has(token)) {
        send(200, { success: false, code: 'LOCKED', state: 'locked', error: '密码库已锁定，请重新连接。' })
        return
      }
      send(200, result)
    } catch {
      send(500, { success: false, error: '桌面密码库操作失败，请重试。' })
    }
  }

  async function start(port = 7332) {
    if (server) return server.address().port
    server = http.createServer((request, response) => { void handleRequest(request, response) })
    server.requestTimeout = 15_000
    server.headersTimeout = 10_000
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      // 不监听局域网，生产打包也不会启动此服务。
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
    return server.address().port
  }

  async function stop() {
    revokeSessions()
    if (!server) return
    const activeServer = server
    server = null
    await new Promise(resolve => {
      activeServer.close(resolve)
      activeServer.closeAllConnections?.()
    })
  }

  return { start, stop, revokeSessions }
}

module.exports = { createBrowserBridge }
