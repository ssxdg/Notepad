const MAX_RETRY_DELAY_MS = 30_000

function isValidIdleTimeoutMinutes(minutes) {
  return Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440
}

class VaultSession {
  constructor({
    unlock,
    lock,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    idleTimeoutMinutes = 15,
    onStateChange = () => {},
  }) {
    if (typeof unlock !== 'function' || typeof lock !== 'function') {
      throw new Error('VaultSession 需要 unlock 和 lock 函数。')
    }
    if (!isValidIdleTimeoutMinutes(idleTimeoutMinutes)) {
      throw new Error('自动锁定时间必须是 1 到 1440 分钟或不自动锁定。')
    }

    this.unlockHandler = unlock
    this.lockHandler = lock
    this.now = now
    this.setTimer = setTimer
    this.clearTimer = clearTimer
    this.idleTimeoutMinutes = idleTimeoutMinutes
    this.onStateChange = onStateChange
    this.state = 'locked'
    this.reason = 'startup'
    this.data = null
    this.failureCount = 0
    this.retryAt = 0
    this.idleTimer = null
    // 会话边界发生变化后，旧解锁请求不得恢复已锁定或已替换的会话。
    this.generation = 0
  }

  getStatus() {
    return {
      state: this.state,
      reason: this.reason,
      failureCount: this.failureCount,
      retryAfterMs: Math.max(0, this.retryAt - this.now()),
      idleTimeoutMinutes: this.idleTimeoutMinutes,
    }
  }

  getData() {
    return this.state === 'unlocked' ? this.data : null
  }

  async requireData() {
    const data = this.getData()
    if (!data) throw new Error('密码库尚未解锁。')
    return data
  }

  async unlock(password) {
    const retryAfterMs = Math.max(0, this.retryAt - this.now())
    if (retryAfterMs > 0) {
      return {
        success: false,
        throttled: true,
        retryAfterMs,
        error: `请等待 ${Math.ceil(retryAfterMs / 1000)} 秒后重试。`,
      }
    }

    const generation = this.generation
    let result
    try {
      result = await this.unlockHandler(password)
    } catch (error) {
      result = { success: false, error: error.message }
    }

    if (generation !== this.generation) {
      if (this.state === 'locked') await this.lockHandler('stale-unlock')
      return { success: false, cancelled: true, error: '密码库状态已变化，请重新解锁。' }
    }

    if (!result?.success || !result.data) {
      this.state = 'locked'
      this.reason = 'failed'
      this.data = null
      this.failureCount += 1
      const retryDelay = Math.min(this.failureCount * 1000, MAX_RETRY_DELAY_MS)
      this.retryAt = this.now() + retryDelay
      this.notifyStateChange()
      return {
        success: false,
        error: result?.error || '无法解锁密码库。',
        retryAfterMs: retryDelay,
      }
    }

    if (this.state === 'unlocked') {
      // 其他窗口重新验证主密码时保留当前会话与数据，避免使已经排队的编辑保存失效。
      this.touch()
      return { success: true, data: this.data }
    }
    this.adoptData(result.data)
    return { success: true, data: this.data }
  }

  adoptData(data) {
    if (!data || typeof data !== 'object') throw new Error('不能用空数据解锁密码库会话。')
    this.generation++
    this.state = 'unlocked'
    this.reason = null
    this.data = data
    this.failureCount = 0
    this.retryAt = 0
    this.scheduleIdleLock()
    this.notifyStateChange()
  }

  replaceData(data) {
    if (this.state !== 'unlocked') throw new Error('密码库尚未解锁。')
    if (!data || typeof data !== 'object') throw new Error('不能用空数据更新密码库会话。')
    this.data = data
  }

  async lock(reason = 'manual') {
    // 不自动锁定表示当前机器可信；系统锁屏不结束会话，手动锁定和退出仍生效。
    if (reason === 'system' && this.idleTimeoutMinutes === 0) return { success: true }
    this.generation++
    this.clearIdleTimer()
    this.state = 'locked'
    this.reason = reason
    this.data = null
    this.notifyStateChange()
    return await this.lockHandler(reason)
  }

  touch() {
    if (this.state === 'unlocked') this.scheduleIdleLock()
  }

  setIdleTimeoutMinutes(minutes) {
    if (!isValidIdleTimeoutMinutes(minutes)) {
      throw new Error('自动锁定时间必须是 1 到 1440 分钟或不自动锁定。')
    }
    this.idleTimeoutMinutes = minutes
    if (this.state === 'unlocked') this.scheduleIdleLock()
  }

  clearIdleTimer() {
    if (this.idleTimer !== null) {
      this.clearTimer(this.idleTimer)
      this.idleTimer = null
    }
  }

  scheduleIdleLock() {
    this.clearIdleTimer()
    if (this.idleTimeoutMinutes === 0) return
    this.idleTimer = this.setTimer(() => {
      this.idleTimer = null
      void this.lock('idle')
    }, this.idleTimeoutMinutes * 60 * 1000)
  }

  notifyStateChange() {
    this.onStateChange(this.getStatus())
  }

  dispose() {
    this.clearIdleTimer()
    this.data = null
  }
}

module.exports = { VaultSession, isValidIdleTimeoutMinutes }
