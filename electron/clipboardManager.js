const DEFAULT_SECRET_TTL_MS = 30_000
const { randomUUID, createHash } = require('crypto')
const MAX_TEXT_LENGTH = 1_000_000
const DEFAULT_HISTORY_SHORTCUT = 'CommandOrControl+Shift+V'

function createClipboardManager({
  readText,
  writeText,
  readImage = () => null,
  writeImage = () => { throw new Error('当前环境不支持复制图片。') },
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  loadHistory = () => null,
  saveHistory = () => {},
  onHistoryChange = () => {},
  maxHistory = 100,
} = {}) {
  if (typeof readText !== 'function' || typeof writeText !== 'function') {
    throw new Error('ClipboardManager 需要 readText 和 writeText 函数。')
  }

  let ownedSecret = null
  let clearTimerId = null
  let lastKey = readCurrent().key
  let state = { enabled: true, shortcut: DEFAULT_HISTORY_SHORTCUT, items: [] }
  let loadError = ''
  try {
    const saved = loadHistory()
    const seen = new Set()
    const items = (Array.isArray(saved?.items) ? saved.items : []).filter(item => {
      if (typeof item?.id !== 'string') return false
      const key = item.type === 'image' ? item.imageKey : `text:${item.text}`
      const valid = item.type === 'image'
        ? typeof item.imageKey === 'string' && /^data:image\/png;base64,/.test(item.imageData || '')
        : typeof item.text === 'string' && item.text.length > 0 && item.text.length <= MAX_TEXT_LENGTH
      if (!valid || seen.has(key)) return false
      seen.add(key)
      return true
    }).map(item => ({ ...item, type: item.type === 'image' ? 'image' : 'text', pinned: item.pinned === true,
      copiedAt: Number.isFinite(item.copiedAt) ? item.copiedAt : Date.now() }))
    let ordinaryCount = 0
    state = {
      enabled: saved?.enabled !== false,
      shortcut: typeof saved?.shortcut === 'string' ? saved.shortcut : DEFAULT_HISTORY_SHORTCUT,
      // 固定项永久保留，数量上限仅约束未固定记录，升级旧历史时也不裁掉固定项。
      items: items.filter(item => item.pinned || ordinaryCount++ < maxHistory),
    }
  } catch (error) {
    // 读取失败时禁止后续覆盖存储，防止损坏文件或系统解密异常造成历史丢失。
    loadError = `读取剪贴板历史失败：${error.message}`
  }

  function readCurrent() {
    const image = readImage()
    if (image && !image.isEmpty()) {
      const { width, height } = image.getSize()
      // 位图指纹用于去重，只有内容变化时才编码 PNG 和缩略图，减少轮询开销。
      const key = `image:${width}x${height}:${createHash('sha256').update(image.toBitmap()).digest('hex')}`
      return { type: 'image', key, image, width, height }
    }
    const text = readText()
    return { type: 'text', key: `text:${text}`, text }
  }

  function getHistory() {
    return { ...state, items: state.items.map(item => ({ ...item })), error: loadError }
  }

  function commit(nextState) {
    if (loadError) throw new Error(loadError)
    saveHistory(nextState)
    state = nextState
    onHistoryChange()
  }

  function capture() {
    const current = readCurrent()
    if (current.key === lastKey) return
    if (!state.enabled || (current.type === 'text' && (!current.text.length || current.text.length > MAX_TEXT_LENGTH))) {
      lastKey = current.key
      return
    }
    const existing = state.items.find(item => current.type === 'image'
      ? item.type === 'image' && item.imageKey === current.key
      : item.type !== 'image' && item.text === current.text)
    const items = state.items.filter(item => item !== existing)
    if (!existing && items.filter(item => !item.pinned).length >= maxHistory) {
      const oldest = [...items].reverse().find(item => !item.pinned)
      items.splice(items.indexOf(oldest), 1)
    }
    const content = current.type === 'image' ? {
      type: 'image', imageKey: current.key, width: current.width, height: current.height,
      imageData: existing?.imageData || current.image.toDataURL(),
      previewData: existing?.previewData || current.image.resize({ width: Math.min(current.width, 480) }).toDataURL(),
    } : { type: 'text', text: current.text }
    items.unshift({ ...content, id: existing?.id || randomUUID(), pinned: existing?.pinned || false, copiedAt: Date.now() })
    commit({ ...state, items })
    lastKey = current.key
  }

  function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('无效的采集状态。')
    lastKey = readCurrent().key
    commit({ ...state, enabled })
  }

  function setShortcut(shortcut) {
    commit({ ...state, shortcut })
  }

  function requireItem(id) {
    const item = state.items.find(entry => entry.id === id)
    if (!item) throw new Error('剪贴板记录不存在或已被删除。')
    return item
  }

  function setPinned(id, pinned) {
    requireItem(id)
    if (typeof pinned !== 'boolean') throw new Error('无效的固定状态。')
    let ordinaryCount = 0
    const items = state.items.map(item => item.id === id ? { ...item, pinned } : item)
      .filter(item => item.pinned || ordinaryCount++ < maxHistory)
    commit({ ...state, items })
  }

  function removeHistory(id) {
    if (requireItem(id).pinned) throw new Error('请先取消固定，再删除这条内容。')
    commit({ ...state, items: state.items.filter(item => item.id !== id) })
  }

  function clearHistory() {
    commit({ ...state, items: state.items.filter(item => item.pinned) })
    lastKey = readCurrent().key
  }

  function copyHistory(id) {
    const item = requireItem(id)
    // 从历史再次复制仍计为一次使用，保留固定状态并更新最近复制顺序。
    commit({ ...state, items: [{ ...item, copiedAt: Date.now() }, ...state.items.filter(entry => entry.id !== id)] })
    if (item.type === 'image') writeImage(item.imageData)
    else writeText(item.text)
    cancelTimer()
    ownedSecret = null
    lastKey = readCurrent().key
    return { success: true }
  }

  function cancelTimer() {
    if (clearTimerId !== null) {
      clearTimer(clearTimerId)
      clearTimerId = null
    }
  }

  function clearOwnedSecret() {
    cancelTimer()
    if (ownedSecret === null) return false

    const secret = ownedSecret
    ownedSecret = null
    const current = readCurrent()
    if (current.type !== 'text' || current.text !== secret) return false
    writeText('')
    return true
  }

  function copySecret(value, ttlMs = DEFAULT_SECRET_TTL_MS) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error('复制内容不能为空。')
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error('剪贴板有效期必须大于 0。')
    }

    cancelTimer()
    writeText(value)
    ownedSecret = value
    clearTimerId = setTimer(() => {
      clearTimerId = null
      clearOwnedSecret()
    }, ttlMs)
    // 所有来源一视同仁；先安排原有清理定时器，确保历史写盘失败也不影响清理。
    capture()
    return { success: true, expiresInMs: ttlMs }
  }

  function dispose() {
    clearOwnedSecret()
  }

  return {
    copySecret, clearOwnedSecret, dispose, capture, getHistory,
    setEnabled, setShortcut, setPinned, removeHistory, clearHistory, copyHistory,
  }
}

module.exports = { createClipboardManager, DEFAULT_SECRET_TTL_MS, DEFAULT_HISTORY_SHORTCUT }
