import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, ConfigProvider, Empty, Input, Popconfirm, Segmented, Switch, theme } from 'antd'

const displayShortcut = value => (value || '').replace(/CommandOrControl|Control/g, 'Ctrl').replace(/Super|Meta/g, 'Win')

// 通过物理键位生成 Electron accelerator，避免中文输入法或 Shift 改变按键字符。
const getShortcut = event => {
  const modifiers = [event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Super'].filter(Boolean)
  let key = ''
  if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3)
  else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5)
  else if (/^(F[1-9]|F1[0-9]|F2[0-4]|Space|Enter|Insert|Home|End|PageUp|PageDown)$/.test(event.code)) key = event.code
  return key && (event.ctrlKey || event.altKey || event.metaKey) ? [...modifiers, key].join('+') : ''
}

function ClipboardHistory({ picker = false, showStatus }) {
  const [snapshot, setSnapshot] = useState({ items: [], enabled: true, shortcut: '', shortcutRegistered: false })
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [selectedId, setSelectedId] = useState(null)
  const [shortcut, setShortcut] = useState('')
  const [message, setMessage] = useState('')
  const [themeConfig, setThemeConfig] = useState({ algorithm: theme.darkAlgorithm })
  const searchRef = useRef(null)
  const requestRef = useRef(false)
  const listRef = useRef(null)
  const focusBeforeOpenRef = useRef(null)

  const applySnapshot = useCallback(result => {
    if (!result?.success) {
      setMessage(result?.error || '无法读取剪贴板历史。')
      if (result?.items) setSnapshot(previous => ({ ...previous, items: [] }))
      return
    }
    if (picker && result.appearance) {
      const root = document.querySelector('.app')
      if (root) {
        root.dataset.theme = result.appearance.theme
        root.removeAttribute('style')
        Object.entries(result.appearance.variables || {}).forEach(([key, value]) => root.style.setProperty(key, value))
      }
    }
    setSnapshot(result)
  }, [picker])

  // 后台新记录推送不能覆盖用户正在录入、尚未保存的快捷键。
  useEffect(() => { setShortcut(snapshot.shortcut) }, [snapshot.shortcut])

  const loadHistory = useCallback(async () => {
    if (!window.electronAPI?.clipboardHistoryAction) {
      setMessage('剪贴板历史需要在桌面应用中使用。')
      setLoading(false)
      return
    }
    try {
      applySnapshot(await window.electronAPI.clipboardHistoryAction('get'))
    } catch (error) {
      setMessage(`读取失败：${error.message}`)
    } finally {
      setLoading(false)
    }
  }, [applySnapshot])

  useEffect(() => {
    // 复用当前主题变量，并让 Ant Design 弹出层保持在同一个主题作用域内。
    const root = document.querySelector('.app')
    const updateTheme = () => {
      if (!root) return
      const styles = getComputedStyle(root)
      const channels = styles.backgroundColor.match(/[\d.]+/g)?.slice(0, 3).map(Number) || [0, 0, 0]
      const isLight = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722 > 140
      setThemeConfig({
        algorithm: isLight ? theme.defaultAlgorithm : theme.darkAlgorithm,
        token: {
          colorPrimary: styles.getPropertyValue('--accent').trim(),
          colorBgContainer: styles.getPropertyValue('--input-bg').trim(),
          colorBgElevated: styles.getPropertyValue('--surface-raised').trim(),
          colorText: styles.getPropertyValue('--text').trim(),
          colorTextSecondary: styles.getPropertyValue('--text-muted').trim(),
          colorBorder: styles.getPropertyValue('--border').trim(),
          fontFamily: '"Microsoft YaHei", "Segoe UI", sans-serif',
          borderRadius: 10, controlHeight: 36, controlHeightSM: 28,
        },
      })
    }
    updateTheme()
    const observer = new MutationObserver(updateTheme)
    if (root) observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'style'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    focusBeforeOpenRef.current = document.activeElement
    const stopHistory = window.electronAPI?.onClipboardHistoryChanged?.(applySnapshot)
    const stopShown = picker ? window.electronAPI?.onClipboardPickerShown?.(() => {
      setQuery('')
      setFilter('all')
      setSelectedId(null)
      setMessage('')
      void loadHistory()
      searchRef.current?.focus()
    }) : undefined
    void loadHistory()
    searchRef.current?.focus()
    return () => {
      stopHistory?.()
      stopShown?.()
      focusBeforeOpenRef.current?.focus?.()
    }
  }, [applySnapshot, loadHistory, picker])

  const items = useMemo(() => {
    const text = query.toLocaleLowerCase()
    return snapshot.items.filter(item => (filter !== 'pinned' || item.pinned) && (filter !== 'image' || item.type === 'image')
      && (item.type === 'image' ? `图片 png ${item.width} ${item.height}` : item.text).toLocaleLowerCase().includes(text))
      .sort((left, right) => Number(right.pinned) - Number(left.pinned) || right.copiedAt - left.copiedAt)
  }, [snapshot.items, filter, query])
  const currentId = items.some(item => item.id === selectedId) ? selectedId : items[0]?.id

  useEffect(() => {
    // 搜索和键盘移动后让选中项始终处于可见区域，避免长列表遮挡键盘焦点。
    listRef.current?.querySelector('[data-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [currentId])

  const runAction = async (action, payload) => {
    if (requestRef.current) return
    requestRef.current = true
    setBusy(true)
    setMessage('')
    try {
      const result = await window.electronAPI?.clipboardHistoryAction?.(action, payload)
      if (!result?.success) {
        setMessage(result?.error || '操作失败，请在桌面应用中重试。')
        return
      }
      if (result.items) applySnapshot(result)
      if (action === 'copy') {
        setMessage('已复制，可切回输入框按 Ctrl+V 粘贴。')
        showStatus?.('已复制到剪贴板')
      }
      if (action === 'paste' && !result.pasted) setMessage(result.message)
      if (action === 'shortcut') setMessage('快捷键已保存。')
    } catch (error) {
      setMessage(`操作失败：${error.message}`)
    } finally {
      requestRef.current = false
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!picker) return undefined
    const handleEscape = event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      // 关闭不依赖操作中的 busy 状态，搜索框和弹出确认框也不能吞掉 Esc。
      window.electronAPI?.clipboardHistoryAction?.('close').catch(error => setMessage(`关闭失败：${error.message}`))
    }
    window.addEventListener('keydown', handleEscape, true)
    return () => window.removeEventListener('keydown', handleEscape, true)
  }, [picker])

  const handleSelect = id => { void runAction(picker ? 'paste' : 'copy', { id }) }

  const handleKeyDown = event => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
    // 表单、操作按钮保留自己的回车行为，只有搜索框和列表参与快速选择。
    if (event.target.closest('button, .clipboard-shortcut-input') || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const index = items.findIndex(item => item.id === currentId)
      const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
      if (items[next]) setSelectedId(items[next].id)
    } else if (event.key === 'Enter' && currentId) {
      event.preventDefault()
      handleSelect(currentId)
    }
  }

  const pinnedCount = snapshot.items.filter(item => item.pinned).length

  return (
    <ConfigProvider theme={themeConfig} getPopupContainer={trigger => trigger?.closest('.clipboard-history') || document.body}>
      <section className={`clipboard-history${picker ? ' clipboard-picker' : ''}`} onKeyDown={handleKeyDown} aria-label="剪贴板历史">
        {/* 快捷弹窗只保留检索和记录操作，采集与快捷键配置统一放在程序内。 */}
        {!picker && <header className="clipboard-header">
          <div>
            <h2>剪贴板历史</h2>
            <p>文本与图片，点击即可复制使用</p>
          </div>
          <div className="clipboard-capture-toggle">
            <Switch checked={snapshot.enabled} disabled={loading || busy} onChange={enabled => runAction('enabled', { enabled })} aria-label="自动记录复制内容" />
            <span>{snapshot.enabled ? '正在记录' : '已暂停'}</span>
          </div>
        </header>}

        {!picker && <div className="clipboard-settings">
          <label htmlFor="clipboard-shortcut">全局快捷键</label>
          <Input id="clipboard-shortcut" className="clipboard-shortcut-input" readOnly value={displayShortcut(shortcut)}
            placeholder="点击后按下组合键" title="点击后按下 Ctrl / Alt / Win 与其他按键的组合" onKeyDown={event => {
              if (event.key === 'Tab') return
              event.preventDefault()
              event.stopPropagation()
              const value = getShortcut(event)
              if (value) setShortcut(value)
            }} />
          <Button disabled={loading || busy || !shortcut || (shortcut === snapshot.shortcut && snapshot.shortcutRegistered)}
            onClick={() => runAction('shortcut', { shortcut })}>保存快捷键</Button>
          <Button disabled={busy} onClick={() => runAction('open')}>打开快捷面板</Button>
        </div>}
        {!picker && !snapshot.shortcutRegistered && !loading && <p className="clipboard-warning">快捷键尚未启用，请设置一个未被占用的组合。</p>}

        <div className="clipboard-search">
          <Input.Search ref={searchRef} allowClear value={query} onChange={event => { setQuery(event.target.value); setSelectedId(null) }}
            onMouseDown={() => {
              if (!picker) return
              // 列表点击保持原程序焦点；只有明确点击搜索框才激活快捷窗口以接收文字输入。
              window.electronAPI?.clipboardHistoryAction?.('focus-search').then(result => {
                if (result?.success) searchRef.current?.focus()
              }).catch(error => setMessage(`激活搜索失败：${error.message}`))
            }}
            placeholder="搜索复制过的内容" aria-label="搜索剪贴板历史" aria-controls="clipboard-list" />
        </div>
        <div className="clipboard-toolbar">
          <Segmented value={filter} onChange={setFilter} aria-label="筛选剪贴板内容" options={[
            { label: '全部', value: 'all' }, { label: '图片', value: 'image' }, { label: `固定 ${pinnedCount}`, value: 'pinned' },
          ]} />
          <Popconfirm title="清空未固定的历史？" description="固定内容永久保留，系统剪贴板不受影响。" onConfirm={() => runAction('clear')} okText="清空" cancelText="取消">
            <Button disabled={busy || snapshot.items.length === pinnedCount}>清空历史</Button>
          </Popconfirm>
        </div>

        {(message || snapshot.error) && <p className="clipboard-message" role="status" aria-live="polite">{message || snapshot.error}</p>}

        <div className="clipboard-list" id="clipboard-list" ref={listRef} aria-busy={loading || busy}>
          {loading ? <p className="clipboard-empty">正在读取历史...</p> : !items.length ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query ? '没有找到匹配内容' : filter === 'pinned' ? '暂无固定内容' : filter === 'image' ? '暂无图片，复制图片或截图后会自动记录' : '暂无历史，复制文本或图片后会自动记录'} />
          ) : items.map(item => (
            <article key={item.id} className="clipboard-item" data-selected={item.id === currentId}>
              <button type="button" className="clipboard-item-content" disabled={busy} onFocus={() => setSelectedId(item.id)}
                onClick={() => handleSelect(item.id)} aria-label={`${picker ? '粘贴' : '复制'}：${item.type === 'image' ? '图片' : item.text.slice(0, 60)}`}>
                <span className="clipboard-item-meta">
                  <span>{item.pinned ? '已固定 · ' : ''}{new Date(item.copiedAt).toLocaleString('zh-CN', { hour12: false })}</span>
                  <span>{item.type === 'image' ? `${item.width} × ${item.height}` : `${item.text.length.toLocaleString()} 字符`}</span>
                </span>
                {item.type === 'image'
                  ? <span className="clipboard-image-preview"><img src={item.previewData} width={item.width} height={item.height} alt="复制的图片" loading="lazy" /></span>
                  : <span className="clipboard-item-text">{item.text.slice(0, 600)}</span>}
              </button>
              <div className="clipboard-item-actions">
                <Button size="small" type="primary" disabled={busy} onClick={() => handleSelect(item.id)}>{picker ? '粘贴' : '复制'}</Button>
                <Button size="small" disabled={busy} aria-pressed={item.pinned} onClick={() => runAction('pin', { id: item.id, pinned: !item.pinned })}>{item.pinned ? '取消固定' : '固定'}</Button>
                <Button size="small" danger disabled={busy || item.pinned} title={item.pinned ? '请先取消固定再删除' : '删除此条内容'} onClick={() => runAction('remove', { id: item.id })}>删除</Button>
              </div>
            </article>
          ))}
        </div>
        <footer className="clipboard-footer">
          <span>历史 {snapshot.items.length - pinnedCount} / 100 · 固定 {pinnedCount} 条，永久保留</span>
          {!picker && <span>↑ ↓ 选择 · Enter 复制</span>}
        </footer>
      </section>
    </ConfigProvider>
  )
}

export default ClipboardHistory
