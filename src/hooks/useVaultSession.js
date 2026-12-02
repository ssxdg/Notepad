import { useCallback, useEffect, useRef, useState } from 'react'

const INITIAL_STATUS = {
  state: 'loading',
  reason: 'startup',
  idleTimeoutMinutes: 15,
  retryAfterMs: 0,
}

function mapInspectionToStatus(result) {
  if (result?.state === 'missing') return { ...INITIAL_STATUS, ...result, state: 'create' }
  if (result?.state === 'plaintext') {
    return { ...INITIAL_STATUS, ...result, state: 'migrate' }
  }
  if (result?.state === 'locked') return { ...INITIAL_STATUS, ...result, state: 'locked' }
  if (result?.state === 'unlocked') return { ...INITIAL_STATUS, ...result.status, state: 'unlocked' }
  return {
    ...INITIAL_STATUS,
    state: 'error',
    error: result?.error || '无法确认本地密码库状态。',
  }
}

export function useVaultSession() {
  const isBrowser = Boolean(window.electronAPI?.isBrowser)
  const [status, setStatus] = useState(INITIAL_STATUS)
  const [data, setData] = useState(null)
  const lastTouchRef = useRef(0)
  const statusEpochRef = useRef(0)

  const inspect = useCallback(async () => {
    const epoch = ++statusEpochRef.current
    if (!window.electronAPI?.inspectVault) {
      setStatus({ ...INITIAL_STATUS, state: 'error', error: '当前环境不支持本地密码库。' })
      return
    }
    try {
      setStatus(previous => ({ ...previous, state: 'loading', error: '' }))
      const result = await window.electronAPI.inspectVault()
      if (epoch !== statusEpochRef.current) return
      setData(result?.state === 'unlocked' ? result.data : null)
      setStatus(mapInspectionToStatus(result))
    } catch (error) {
      if (epoch !== statusEpochRef.current) return
      setStatus({ ...INITIAL_STATUS, state: 'error', error: error.message })
    }
  }, [])

  useEffect(() => {
    inspect()
    return window.electronAPI?.onVaultStatusChanged?.((nextStatus) => {
      const epoch = ++statusEpochRef.current
      if (nextStatus?.state === 'locked') setData(null)
      // 桌面会话也可能由浏览器连接或系统免密打开，收到解锁通知后补取数据，避免停留在加载页。
      if (!isBrowser && nextStatus?.state === 'unlocked') {
        window.electronAPI.inspectVault().then(result => {
          if (epoch === statusEpochRef.current && result?.state === 'unlocked') setData(result.data)
        }).catch(error => {
          if (epoch === statusEpochRef.current) setStatus(previous => ({ ...previous, error: error.message }))
        })
      }
      setStatus(previous => ({ ...previous, ...nextStatus }))
    })
  }, [inspect, isBrowser])

  const openVault = useCallback(async (method, password, remember) => {
    statusEpochRef.current++
    try {
      const result = await method(password, remember)
      statusEpochRef.current++
      if (result?.warning) await window.electronAPI.showMessageBox?.({ type: 'warning', message: result.warning })
      if (result?.success) {
        setData(result.data)
        setStatus(previous => ({
          ...previous,
          ...result.status,
          state: 'unlocked',
          reason: null,
          error: '',
          failureCount: 0,
          retryAfterMs: 0,
        }))
      } else {
        setData(null)
        setStatus(previous => ({
          ...previous,
          state: previous.state === 'create' || previous.state === 'migrate' ? previous.state : 'locked',
          error: result?.error || '密码库操作失败。',
          retryAfterMs: result?.retryAfterMs || 0,
        }))
      }
      return result
    } catch (error) {
      const result = { success: false, error: error.message }
      setStatus(previous => ({ ...previous, error: error.message }))
      return result
    }
  }, [])

  const unlock = useCallback((password, remember) => (
    openVault(window.electronAPI.unlockVault, password, remember)
  ), [openVault])

  const create = useCallback((password, remember) => (
    openVault(window.electronAPI.createVault, password, remember)
  ), [openVault])

  const migrate = useCallback((password, remember) => (
    openVault(window.electronAPI.migrateVault, password, remember)
  ), [openVault])

  const lock = useCallback(async (reason = 'manual') => {
    statusEpochRef.current++
    const result = await window.electronAPI?.lockVault?.(reason)
    setData(null)
    setStatus(previous => ({ ...previous, state: 'locked', reason, error: '', retryAfterMs: 0 }))
    return result
  }, [])

  const touch = useCallback(() => {
    const now = Date.now()
    if (now - lastTouchRef.current < 1000) return
    lastTouchRef.current = now
    void window.electronAPI?.touchVault?.()
  }, [])

  useEffect(() => {
    if (status.state !== 'unlocked') return undefined
    const events = ['pointerdown', 'keydown']
    events.forEach(eventName => window.addEventListener(eventName, touch, { passive: true }))
    return () => events.forEach(eventName => window.removeEventListener(eventName, touch))
  }, [status.state, touch])

  const setIdleTimeoutMinutes = useCallback(async (minutes) => {
    const result = await window.electronAPI?.setVaultIdleTimeout?.(minutes)
    if (result?.success) setStatus(previous => ({ ...previous, ...result.status }))
    return result
  }, [])

  const updateSecurity = useCallback(async (currentPassword, options) => {
    const result = await window.electronAPI?.updateVaultSecurity?.(currentPassword, options)
    if (result?.success) setStatus(previous => ({ ...previous, ...result.status }))
    return result
  }, [])

  return {
    isBrowser,
    status,
    data,
    inspect,
    unlock,
    create,
    migrate,
    lock,
    touch,
    setIdleTimeoutMinutes,
    updateSecurity,
  }
}
