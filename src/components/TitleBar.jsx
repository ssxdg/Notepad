import React, { useState, useEffect } from 'react'
import fullscreenIcon from '../images/全屏.png'

const IDLE_TIMEOUT_PRESETS = [5, 15, 30, 60]

function TitleBar({
  isBrowser = false,
  appIcon,
  iconId = 4,
  iconOptions = [],
  onIconChange,
  theme = 'secure',
  themeOptions = [],
  onThemeChange,
  onImportTheme,
  onDeleteTheme,
  canDeleteTheme = false,
  onLock,
  idleTimeoutMinutes = 15,
  onIdleTimeoutChange,
  onWindowClose,
}) {
  const [isAlwaysOnTop, setIsAlwaysOnTop] = useState(false)
  const [isIconMenuOpen, setIsIconMenuOpen] = useState(false)
  const [isFullScreen, setIsFullScreen] = useState(false)
  const [isMaximized, setIsMaximized] = useState(false)
  const [customIdleMinutes, setCustomIdleMinutes] = useState(() => String(idleTimeoutMinutes || 15))
  const [isCustomEditing, setIsCustomEditing] = useState(false)
  const timeoutMode = isCustomEditing
    ? 'custom'
    : idleTimeoutMinutes === 0
    ? 'never'
    : IDLE_TIMEOUT_PRESETS.includes(idleTimeoutMinutes) ? String(idleTimeoutMinutes) : 'custom'

  useEffect(() => {
    if (idleTimeoutMinutes > 0) setCustomIdleMinutes(String(idleTimeoutMinutes))
  }, [idleTimeoutMinutes])

  // 同步窗口状态
  useEffect(() => {
    if (isBrowser) return undefined
    const updateWindowState = async () => {
      if (window.electronAPI?.getWindowState) {
        try {
          const state = await window.electronAPI.getWindowState()
          setIsAlwaysOnTop(Boolean(state.isAlwaysOnTop))
          setIsFullScreen(Boolean(state.isFullScreen))
          setIsMaximized(Boolean(state.isMaximized))
        } catch {
          // 窗口状态同步失败时保留当前按钮状态，避免偶发 IPC 异常让置顶按钮闪回未选中。
        }
      }
    }

    updateWindowState()
    // 定期同步状态
    const interval = setInterval(updateWindowState, 500)
    return () => clearInterval(interval)
  }, [isBrowser])

  const handleMinimize = () => window.electronAPI?.minimize()

  const handleToggleMax = () => {
    window.electronAPI?.toggleMaximize()
    // 状态会通过定期同步更新
  }

  const handleClose = () => {
    // 关闭前优先交给 App flush 数据；兜底保留 Electron 原始关闭入口，避免非主界面环境按钮失效。
    if (onWindowClose) onWindowClose()
    else window.electronAPI?.close()
  }

  const handleToggleTop = async () => {
    const newVal = !isAlwaysOnTop
    if (!window.electronAPI?.toggleAlwaysOnTop) {
      setIsAlwaysOnTop(newVal)
      return
    }

    try {
      // 置顶状态以主进程返回值为准，确保按钮选中态和真实窗口控制逻辑保持一致。
      const state = await window.electronAPI.toggleAlwaysOnTop(newVal)
      setIsAlwaysOnTop(Boolean(state?.isAlwaysOnTop))
      setIsFullScreen(Boolean(state?.isFullScreen))
      setIsMaximized(Boolean(state?.isMaximized))
    } catch {
      // 如果主进程暂时没有响应，主动刷新一次状态，而不是让本地推测状态长期停留。
      try {
        const state = await window.electronAPI.getWindowState?.()
        if (state) setIsAlwaysOnTop(Boolean(state.isAlwaysOnTop))
      } catch {
        // 刷新失败时不再改动本地状态，等待下一轮定时同步恢复。
      }
    }
  }

  const handleTimeoutModeChange = (value) => {
    if (value === 'never') {
      setIsCustomEditing(false)
      onIdleTimeoutChange?.(0)
      return
    }
    if (value === 'custom') {
      setIsCustomEditing(true)
      setCustomIdleMinutes(idleTimeoutMinutes > 0 ? String(idleTimeoutMinutes) : '15')
      return
    }
    setIsCustomEditing(false)
    onIdleTimeoutChange?.(Number(value))
  }

  const applyCustomIdleTimeout = () => {
    const minutes = Number(customIdleMinutes)
    if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440) {
      setIsCustomEditing(false)
      onIdleTimeoutChange?.(minutes)
      return
    }
    setCustomIdleMinutes(idleTimeoutMinutes > 0 ? String(idleTimeoutMinutes) : '15')
    setIsCustomEditing(false)
  }

  return (
    <div className="titlebar">
      <div className="titlebar-left">
        <div className="titlebar-icon-picker">
          <button
            type="button"
            className="titlebar-icon-button"
            onClick={() => setIsIconMenuOpen(value => !value)}
            aria-label="切换应用图标"
            aria-expanded={isIconMenuOpen}
            title="切换应用图标"
          >
            <img src={appIcon} className="titlebar-icon" alt="" />
          </button>
          {isIconMenuOpen && (
            <div className="titlebar-icon-menu" role="group" aria-label="选择应用图标">
              {iconOptions.map(option => (
                <button
                  key={option.value}
                  type="button"
                  className={`titlebar-icon-option${iconId === option.value ? ' active' : ''}`}
                  onClick={() => {
                    onIconChange?.(option.value)
                    setIsIconMenuOpen(false)
                  }}
                  title={option.label}
                  aria-label={option.label}
                  aria-pressed={iconId === option.value}
                >
                  <img src={option.image} alt="" />
                </button>
              ))}
            </div>
          )}
        </div>
        <span className="titlebar-title">密码保险箱 v{__APP_VERSION__}{isBrowser ? ' · 浏览器连接' : ''}</span>
      </div>
      <div className="titlebar-controls">
        <select
          className="vault-timeout-select"
          value={timeoutMode}
          onChange={(event) => handleTimeoutModeChange(event.target.value)}
          title="无操作自动锁定时间"
        >
          {IDLE_TIMEOUT_PRESETS.map(minutes => (
            <option key={minutes} value={minutes}>{minutes} 分钟锁定</option>
          ))}
          <option value="custom">自定义时间</option>
          <option value="never">不自动锁定</option>
        </select>
        {timeoutMode === 'custom' && (
          <input
            className="vault-timeout-input"
            type="number"
            min="1"
            max="1440"
            step="1"
            value={customIdleMinutes}
            onChange={event => setCustomIdleMinutes(event.target.value)}
            onBlur={applyCustomIdleTimeout}
            onKeyDown={event => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
            aria-label="自定义自动锁定分钟数"
            title="输入 1 到 1440 分钟"
          />
        )}
        <button className="titlebar-btn" onClick={onLock} title="立即锁定密码库">
          🔒
        </button>
        <select
          className="theme-select"
          value={theme}
          onChange={(event) => onThemeChange?.(event.target.value)}
          title="主题"
        >
          {themeOptions.map(option => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <button
          className="titlebar-btn"
          onClick={onImportTheme}
          disabled={isBrowser}
          title={isBrowser ? '导入主题仅在桌面应用中可用' : '导入主题文件'}
        >
          🎨
        </button>
        {/* 只允许删除当前选中的导入主题，避免用户误删内置主题或不知道删除目标。 */}
        {canDeleteTheme && (
          <button
            className="titlebar-btn theme-delete-btn"
            onClick={onDeleteTheme}
            title="删除当前导入主题"
          >
            🗑️
          </button>
        )}
        <button
          className={`titlebar-btn${isAlwaysOnTop ? ' active' : ''}`}
          onClick={handleToggleTop}
          disabled={isBrowser}
          title={isBrowser ? '置顶仅在桌面应用中可用' : isAlwaysOnTop ? '取消置顶' : '置顶'}
        >
         📌
        </button>
        <button className="titlebar-btn" onClick={handleMinimize} disabled={isBrowser} title={isBrowser ? '最小化仅在桌面应用中可用' : '最小化'}>
          ─
        </button>
        <button 
          className="titlebar-btn" 
          onClick={handleToggleMax} 
          disabled={isBrowser}
          title={
            isBrowser ? '最大化仅在桌面应用中可用' : isFullScreen ? '退出全屏' :
            isMaximized ? '还原' : '最大化'
          }
        >
          {isFullScreen ? '🗖' : isMaximized ? '🗗' : '🗖'}
        </button>
        <button className="titlebar-btn close-btn" onClick={handleClose} disabled={isBrowser} title={isBrowser ? '请通过浏览器标签页关闭' : '关闭'}>
          ✕
        </button>
      </div>
    </div>
  )
}

export default TitleBar
