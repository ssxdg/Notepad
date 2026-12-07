import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import TitleBar from './components/TitleBar'
import Sidebar from './components/Sidebar'
import ContentArea from './components/ContentArea'
import ClipboardHistory from './components/ClipboardHistory'
import NotesPad from './components/NotesPad'
import BottomBar from './components/BottomBar'
import AppDialog from './components/AppDialog'
import VaultUnlock, { VaultSecuritySettings } from './components/VaultUnlock'
import BrowserExtensionSettings from './components/BrowserExtensionSettings'
import GitSyncSettings from './components/GitSyncSettings'
import GitSyncDialog from './components/GitSyncDialog'
import { useVaultSession } from './hooks/useVaultSession'
import iconOne from './images/icon-1.png'
import iconTwo from './images/icon-2.png'
import iconThree from './images/icon-3.png'
import iconFour from './images/icon.png'

const APP_ICON_OPTIONS = [
  { value: 1, label: '深色盾牌', image: iconOne },
  { value: 2, label: '蓝色玻璃锁', image: iconTwo },
  { value: 3, label: '紫色记事本', image: iconThree },
  { value: 4, label: '黑金文档锁', image: iconFour },
]

const generateId = () => Date.now().toString(36) + Math.random().toString(36).slice(2)
// 内置主题仍然保留为固定选项，自定义主题会在运行时追加到这个列表后面。
const BUILT_IN_THEME_OPTIONS = [
  { value: 'secure', label: '沉稳深海' },
  { value: 'compact', label: '奶油护眼' },
  { value: 'warm', label: '冷光赛博' },
]
const BUILT_IN_THEME_VALUES = new Set(BUILT_IN_THEME_OPTIONS.map(option => option.value))
const CUSTOM_THEME_PREFIX = 'custom:'
// 侧边栏在小窗口中会明显挤占内容区，因此把自动收起阈值集中成常量，后续调整窗口适配尺寸时只需要改这里。
const SIDEBAR_AUTO_COLLAPSE_WIDTH = 860

// 业务数据里只保存 custom:<id> 引用，这个工具函数负责从引用中取出本机主题库的 id。
const getCustomThemeId = (theme) => (
  typeof theme === 'string' && theme.startsWith(CUSTOM_THEME_PREFIX)
    ? theme.slice(CUSTOM_THEME_PREFIX.length)
    : ''
)

const createDefaultData = () => ({
  schemaVersion: 3,
  theme: 'secure',
  tabs: [{ id: 'default-tab', name: '默认', accounts: [], urls: [] }],
  notepads: [{ id: generateId(), name: '未命名', content: '', createdAt: '', updatedAt: '' }],
  activeNotepadId: null,
})

function App() {
  const {
    isBrowser,
    status: vaultStatus,
    data: vaultData,
    inspect: inspectVault,
    unlock: unlockVault,
    create: createVault,
    migrate: migrateVault,
    lock: lockVault,
    updateSecurity,
  } = useVaultSession()
  const [data, setData] = useState(null)
  const [customThemes, setCustomThemes] = useState([])
  const [iconId, setIconId] = useState(4)
  const [coverTheme, setCoverTheme] = useState('secure')
  const coverThemeEpochRef = useRef(0)
  const [activeTabId, setActiveTabId] = useState(null)
  const [activeSection, setActiveSection] = useState('tabs')
  // 账号区会在切换到记事本时卸载；视图模式放在 App 层才能让用户切回来时保留列表/卡片选择。
  const [contentViewMode, setContentViewMode] = useState('card')
  const [statusMsg, setStatusMsg] = useState('')
  const [dialog, setDialog] = useState(null)
  const [isBrowserSettingsOpen, setIsBrowserSettingsOpen] = useState(false)
  const [isGitSettingsOpen, setIsGitSettingsOpen] = useState(false)
  const [isSecuritySettingsOpen, setIsSecuritySettingsOpen] = useState(false)
  const [gitSyncAction, setGitSyncAction] = useState(null)
  const [gitSyncFeedback, setGitSyncFeedback] = useState(null)
  const gitSyncInFlightRef = useRef(false)
  const syncPasswordPendingRef = useRef(false)
  const syncWriteBlockedRef = useRef(false)
  const syncEpochRef = useRef(0)
  const [syncDialog, setSyncDialog] = useState(null)
  const [syncProgress, setSyncProgress] = useState(null)
  const syncProgressIdRef = useRef(null)
  useEffect(() => window.electronAPI?.onGitSyncProgress?.(update => {
    // 旧请求的迟到通知不允许写入新任务；分次更新时保留 PID 等已收到的信息。
    if (!update?.id || update.requestId !== syncProgressIdRef.current) return
    setSyncProgress(previous => {
      if (!previous || previous.requestId !== update.requestId) return previous
      const exists = previous.steps.some(step => step.id === update.id)
      const steps = exists ? previous.steps.map(step => step.id === update.id ? { ...step, ...update } : step)
        : [...previous.steps, update].slice(-100)
      return { ...previous, steps }
    })
  }), [])
  // 侧边栏收起状态只影响界面布局，不属于业务数据，保存在本地组件状态里即可避免写入用户数据文件。
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(() => (
    typeof window !== 'undefined' ? window.innerWidth <= SIDEBAR_AUTO_COLLAPSE_WIDTH : false
  ))
  const saveTimerRef = useRef(null)
  const browserSavePendingRef = useRef(false)
  const latestDataRef = useRef(null)
  const savedDataRef = useRef(null)
  const saveChainRef = useRef(Promise.resolve())
  const vaultEpochRef = useRef(0)
  const dataWriteProtectedRef = useRef(false)

  useEffect(() => {
    const syncSidebarWithWindowSize = () => {
      // 窗口缩小到阈值内时主动收起侧边栏，把主要内容区的可用宽度优先留给表格、卡片和记事本编辑器。
      if (window.innerWidth <= SIDEBAR_AUTO_COLLAPSE_WIDTH) {
        setIsSidebarCollapsed(true)
      }
    }

    syncSidebarWithWindowSize()
    window.addEventListener('resize', syncSidebarWithWindowSize)
    return () => window.removeEventListener('resize', syncSidebarWithWindowSize)
  }, [])

  const toggleSidebarCollapsed = useCallback(() => {
    // 保留手动开关入口，用户在大窗口或小窗口下都可以按自己的当前任务选择是否显示标签列表。
    setIsSidebarCollapsed(prev => !prev)
  }, [])

  useEffect(() => {
    // 图标设置独立于加密数据，锁定页和重新启动后仍使用用户选中的图标。
    if (!window.electronAPI?.getAppIcon) return
    window.electronAPI.getAppIcon().then(value => {
      if (APP_ICON_OPTIONS.some(option => option.value === value)) setIconId(value)
    }).catch(error => console.error('读取应用图标设置失败：', error))
  }, [])

  useEffect(() => {
    const loadThemes = async () => {
      const result = await window.electronAPI?.readCustomThemes?.()
      if (result?.success && Array.isArray(result.themes)) setCustomThemes(result.themes)
    }
    loadThemes()
  }, [])

  useEffect(() => {
    if (vaultStatus.state !== 'unlocked' || !vaultData) {
      vaultEpochRef.current++
      syncEpochRef.current++
      gitSyncInFlightRef.current = false
      syncWriteBlockedRef.current = false
      syncProgressIdRef.current = null
      setSyncProgress(null)
      setSyncDialog(null)
      setIsSecuritySettingsOpen(false)
      setGitSyncAction(null)
      setGitSyncFeedback(null)
      latestDataRef.current = null
      savedDataRef.current = null
      browserSavePendingRef.current = false
      setData(null)
      setActiveTabId(null)
      return
    }

    const loaded = { ...vaultData }
    if (!Array.isArray(loaded.tabs) || loaded.tabs.length === 0) loaded.tabs = createDefaultData().tabs
    if (!Array.isArray(loaded.notepads) || loaded.notepads.length === 0) {
      loaded.notepads = createDefaultData().notepads
    }
    if (!loaded.activeNotepadId || !loaded.notepads.some(note => note.id === loaded.activeNotepadId)) {
      loaded.activeNotepadId = loaded.notepads[0].id
    }
    dataWriteProtectedRef.current = false
    browserSavePendingRef.current = false
    latestDataRef.current = loaded
    savedDataRef.current = vaultData
    setData(loaded)
    setActiveTabId(loaded.tabs[0]?.id || null)
  }, [vaultData, vaultStatus.state])

  const showStatus = useCallback((msg) => {
    setStatusMsg(msg)
    setTimeout(() => setStatusMsg(''), 2000)
  }, [])

  const showInfo = useCallback((options) => {
    setDialog({ kind: 'info', type: 'info', ...options })
  }, [])

  const showConfirm = useCallback((options, onConfirm) => {
    setDialog({ kind: 'confirm', type: 'warning', confirmText: '确定', cancelText: '取消', ...options, onConfirm })
  }, [])

  const showPasswordPrompt = useCallback((options, onConfirm) => {
    setDialog({
      kind: 'prompt',
      type: 'warning',
      inputType: 'password',
      confirmText: '继续',
      cancelText: '取消',
      ...options,
      onConfirm,
    })
  }, [])

  const closeDialog = useCallback(() => {
    setDialog(null)
  }, [])

  const confirmDialog = useCallback((value, selectedValue) => {
    const action = dialog?.onConfirm
    setDialog(null)
    action?.(value, selectedValue)
  }, [dialog])

  const writeDataNow = useCallback(async (targetData = latestDataRef.current) => {
    if (!window.electronAPI?.writeVaultData || !targetData) return { success: true, skipped: true }
    // 同步期间禁止旧编辑快照自动保存，关闭窗口或退出也不例外。
    if (syncWriteBlockedRef.current) return { success: true, skipped: true }
    if (dataWriteProtectedRef.current) {
      // 读取失败后的保护模式禁止自动写盘，防止空白默认数据覆盖用户原始保险箱文件。
      showStatus('数据读取失败，已暂停自动保存')
      return { success: false, protected: true }
    }

    const epoch = vaultEpochRef.current
    const task = saveChainRef.current.then(async () => {
      if (epoch !== vaultEpochRef.current || syncWriteBlockedRef.current || !savedDataRef.current) return { success: true, skipped: true }
      // 旧 preload 只转发首参数，因此在首参数内也携带基线；归一化保存时不会写入该传输字段。
      const result = await window.electronAPI.writeVaultData({ ...targetData, __saveBase: savedDataRef.current }, savedDataRef.current)
      if (result?.success && epoch === vaultEpochRef.current) {
        if (latestDataRef.current === targetData) browserSavePendingRef.current = false
        // 仍在编辑时保留后续输入；下一次保存基于本次提交的界面快照继续合并。
        savedDataRef.current = targetData
        if (latestDataRef.current === targetData && result.data) {
          latestDataRef.current = result.data
          savedDataRef.current = result.data
          setData(result.data)
        }
      }
      return result
    })
    saveChainRef.current = task.catch(() => {})
    const result = await task
    if (result?.success === false) {
      showInfo({
        type: 'error',
        title: '保存失败',
        message: result.error || '无法写入本地数据文件。',
      })
    }
    return result || { success: true }
  }, [showInfo, showStatus])

  const flushScheduledSave = useCallback(async (targetData = latestDataRef.current) => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    // 导入、导出、关闭和退出都走这里，确保防抖队列里的最后一次修改先落盘。
    return await writeDataNow(targetData)
  }, [writeDataNow])

  const handleVaultLock = useCallback(async () => {
    await flushScheduledSave()
    await lockVault('manual')
  }, [flushScheduledSave, lockVault])

  const handleSecuritySave = useCallback(async (currentPassword, options) => {
    // 更换加密密码前先清空防抖保存队列，确保最近一次编辑也使用新密码保存。
    const flushed = await flushScheduledSave()
    if (flushed?.success === false) return { success: false, error: '当前数据尚未保存，暂不能修改安全设置。' }
    return await updateSecurity(currentPassword, options)
  }, [flushScheduledSave, updateSecurity])

  const scheduleSave = useCallback((newData) => {
    latestDataRef.current = newData
    browserSavePendingRef.current = true
    if (dataWriteProtectedRef.current) {
      // 保护模式下仍允许用户查看界面，但不写入磁盘，避免破坏可人工恢复的原始数据文件。
      showStatus('数据读取失败，已暂停自动保存')
      return
    }
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null
      if (window.electronAPI) {
        writeDataNow(newData)
      }
    }, 1000)
  }, [showStatus, writeDataNow])

  useEffect(() => {
    if (!isBrowser) return undefined
    // 浏览器关闭或刷新不会收到 Electron 的退出通知，尚未落盘时提示用户并立即提交保存。
    const handleBeforeUnload = event => {
      if (!browserSavePendingRef.current) return
      event.preventDefault()
      event.returnValue = ''
      void flushScheduledSave()
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [flushScheduledSave, isBrowser])

  const updateData = useCallback((newData) => {
    if (gitSyncInFlightRef.current) return
    const previous = latestDataRef.current
    if (previous && (newData.tabs !== previous.tabs || newData.notepads !== previous.notepads)) {
      setGitSyncFeedback({ type: 'info', text: '有本地修改，尚未同步。' })
    }
    latestDataRef.current = newData
    setData(newData)
    scheduleSave(newData)
  }, [scheduleSave])

  useEffect(() => {
    if (!window.electronAPI?.onVaultCredentialUpdated) return undefined
    return window.electronAPI.onVaultCredentialUpdated(update => {
      if (!update?.accountId || typeof update.newPassword !== 'string' || !latestDataRef.current) return
      const baseline = savedDataRef.current?.tabs.flatMap(tab => tab.accounts || []).find(account => account.id === update.accountId)
      const updatedData = {
        ...latestDataRef.current,
        tabs: latestDataRef.current.tabs.map(tab => ({
          ...tab,
          // 本地未保存的同字段修改留给主进程判断，不能先被插件事件从内存中抹掉。
          accounts: (tab.accounts || []).map(account => account.id === update.accountId && (account.password === baseline?.password || account.password === update.newPassword)
            ? { ...account, password: update.newPassword, updatedAt: update.updatedAt }
            : account),
        })),
      }
      setData(updatedData)
      scheduleSave(updatedData)
      showStatus('浏览器确认的新密码已保存')
    })
  }, [scheduleSave, showStatus])

  useEffect(() => {
    if (!window.electronAPI?.onVaultCredentialCreated) return undefined
    return window.electronAPI.onVaultCredentialCreated(({ account, tabId }) => {
      if (!account?.id || !latestDataRef.current) return
      // 插件已在主进程落盘；合并到当前编辑快照，防止待执行的自动保存覆盖新账号。
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      const updatedData = {
        ...latestDataRef.current,
        tabs: latestDataRef.current.tabs.map(tab => tab.id === tabId
          ? { ...tab, accounts: [account, ...(tab.accounts || []).filter(item => item.id !== account.id)] }
          : tab),
      }
      latestDataRef.current = updatedData
      setData(updatedData)
      scheduleSave(updatedData)
      showStatus('浏览器插件新增账号已保存')
    })
  }, [scheduleSave, showStatus])

  useEffect(() => {
    if (!window.electronAPI?.onVaultTabRenamed) return undefined
    return window.electronAPI.onVaultTabRenamed(({ tabId, tabName }) => {
      if (!tabId || !tabName || !latestDataRef.current) return
      // 插件已将改名写入密码库，同步当前编辑快照以免自动保存覆盖新名称。
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      const baseline = savedDataRef.current?.tabs.find(tab => tab.id === tabId)
      const updatedData = {
        ...latestDataRef.current,
        tabs: latestDataRef.current.tabs.map(tab => tab.id === tabId && (tab.name === baseline?.name || tab.name === tabName) ? { ...tab, name: tabName } : tab),
      }
      latestDataRef.current = updatedData
      setData(updatedData)
      scheduleSave(updatedData)
      showStatus('浏览器插件已重命名标签')
    })
  }, [scheduleSave, showStatus])

  const handleWindowClose = useCallback(async () => {
    // 标题栏关闭和 ESC 都会隐藏到托盘；隐藏前先写入待保存数据，避免窗口隐藏后用户误以为内容已经保存。
    await flushScheduledSave()
    window.electronAPI?.close?.()
  }, [flushScheduledSave])

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        if (dialog) {
          event.preventDefault()
          if (!document.querySelector('.app-dialog-input')?.value) closeDialog()
          return
        }
        // 表单弹窗自行判断是否有未保存内容；焦点暂时在弹窗外时也不能隐藏主窗口。
        if (document.querySelector('.modal-overlay, .vault-security-modal')) {
          event.preventDefault()
          return
        }
        // ESC 必须复用标题栏关闭按钮的同一条保存+隐藏流程，保证交互入口行为一致。
        event.preventDefault()
        handleWindowClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [closeDialog, dialog, handleWindowClose])

  useEffect(() => {
    if (!window.electronAPI?.onBeforeAppQuit) return undefined
    // 托盘退出由主进程发起；这里在真正退出前清空防抖保存队列，再回告主进程继续退出。
    return window.electronAPI.onBeforeAppQuit(async () => {
      await flushScheduledSave()
      await window.electronAPI?.quitAfterRendererFlush?.()
    })
  }, [flushScheduledSave])

  const selectNotes = useCallback(() => {
    setActiveSection('notes')
  }, [])

  const selectTab = useCallback((tabId) => {
    setActiveSection('tabs')
    setActiveTabId(tabId)
  }, [])

  const addNotepad = useCallback(() => {
    setData(prev => {
      const now = new Date().toISOString()
      const newNote = {
        id: generateId(),
        name: `记事本 ${(prev.notepads || []).length + 1}`,
        content: '',
        createdAt: now,
        updatedAt: now,
      }
      const newData = {
        ...prev,
        notepads: [...(prev.notepads || []), newNote],
        activeNotepadId: newNote.id,
      }
      scheduleSave(newData)
      return newData
    })
    setActiveSection('notes')
  }, [scheduleSave])

  const selectNotepad = useCallback((noteId) => {
    setData(prev => {
      const newData = { ...prev, activeNotepadId: noteId }
      scheduleSave(newData)
      return newData
    })
    setActiveSection('notes')
  }, [scheduleSave])

  const renameNotepad = useCallback((noteId, name) => {
    setData(prev => {
      const now = new Date().toISOString()
      const newData = {
        ...prev,
        notepads: (prev.notepads || []).map(note =>
          note.id === noteId ? { ...note, name, updatedAt: now } : note
        ),
      }
      scheduleSave(newData)
      return newData
    })
  }, [scheduleSave])

  const updateNotepadContent = useCallback((noteId, content) => {
    setData(prev => {
      const now = new Date().toISOString()
      const newData = {
        ...prev,
        notepads: (prev.notepads || []).map(note =>
          note.id === noteId ? { ...note, content, updatedAt: now } : note
        ),
      }
      scheduleSave(newData)
      return newData
    })
  }, [scheduleSave])

  const deleteNotepad = useCallback((noteId) => {
    setData(prev => {
      const currentNotes = prev.notepads || []
      const now = new Date().toISOString()
      let nextNotes = currentNotes.filter(note => note.id !== noteId)
      if (nextNotes.length === 0) {
        nextNotes = [{ id: generateId(), name: '未命名', content: '', createdAt: now, updatedAt: now }]
      }
      const nextActiveId = prev.activeNotepadId === noteId ? nextNotes[0].id : prev.activeNotepadId
      const newData = { ...prev, notepads: nextNotes, activeNotepadId: nextActiveId }
      scheduleSave(newData)
      return newData
    })
  }, [scheduleSave])

  const reorderNotepads = useCallback((newNotepads) => {
    setData(prev => {
      const nextActiveId = newNotepads.some(note => note.id === prev.activeNotepadId)
        ? prev.activeNotepadId
        : newNotepads[0]?.id || null
      const newData = { ...prev, notepads: newNotepads, activeNotepadId: nextActiveId }
      scheduleSave(newData)
      return newData
    })
  }, [scheduleSave])

  // --- Tab operations ---
  const addTab = useCallback((name) => {
    const newTab = { id: generateId(), name, accounts: [], urls: [] }
    const newData = { ...data, tabs: [newTab, ...data.tabs] }
    updateData(newData)
    setActiveTabId(newTab.id)
  }, [data, updateData])

  const deleteTab = useCallback((tabId) => {
    if (tabId === 'default-tab') return
    if ((data.tabs || []).length <= 1) {
      // 内容区依赖至少一个账号/网址标签；阻止删除最后一个标签，避免进入空标签状态后触发渲染异常。
      showInfo({
        type: 'info',
        title: '无法删除',
        message: '至少需要保留一个标签。',
        detail: '你可以重命名当前标签，或先新建其他标签后再删除。',
      })
      return
    }
    const newTabs = data.tabs.filter(t => t.id !== tabId)
    const newData = { ...data, tabs: newTabs }
    updateData(newData)
    if (activeTabId === tabId) {
      setActiveTabId(newTabs[0]?.id || null)
    }
  }, [data, updateData, activeTabId, showInfo])

  const renameTab = useCallback((tabId, newName) => {
    if (tabId === 'default-tab') return
    updateData({
      ...data,
      tabs: data.tabs.map(t => t.id === tabId ? { ...t, name: newName } : t),
    })
  }, [data, updateData])

  const reorderTabs = useCallback((newTabs) => {
    updateData({ ...data, tabs: newTabs })
  }, [data, updateData])

  const setTheme = useCallback((theme) => {
    const customThemeId = getCustomThemeId(theme)
    const isKnownCustomTheme = customThemeId && customThemes.some(item => item.id === customThemeId)
    if (!BUILT_IN_THEME_VALUES.has(theme) && !isKnownCustomTheme) return
    updateData({ ...data, theme })
  }, [customThemes, data, updateData])

  const importTheme = useCallback(async () => {
    if (!window.electronAPI?.importThemeFile) {
      showStatus('仅 Electron 环境支持导入主题')
      return
    }

    const result = await window.electronAPI.importThemeFile()
    if (result.success && result.theme) {
      setCustomThemes(prev => {
        const index = prev.findIndex(theme => theme.id === result.theme.id)
        if (index === -1) return [...prev, result.theme]
        const next = [...prev]
        next[index] = result.theme
        return next
      })
      // 导入成功后立即切换到该主题，让用户能确认主题文件已经生效。
      updateData({ ...data, theme: `${CUSTOM_THEME_PREFIX}${result.theme.id}` })
      showInfo({
        type: 'success',
        title: '导入主题',
        message: result.updated ? '主题已更新并应用。' : '主题已导入并应用。',
        detail: result.theme.name,
      })
    } else if (!result.cancelled) {
      showInfo({
        type: 'error',
        title: '导入主题失败',
        message: result.error || '无法读取主题文件。',
      })
    }
  }, [data, showInfo, showStatus, updateData])

  const deleteActiveCustomTheme = useCallback(() => {
    const customThemeId = getCustomThemeId(data?.theme)
    const targetTheme = customThemes.find(theme => theme.id === customThemeId)
    if (!targetTheme) {
      showStatus('请选择导入主题后再删除')
      return
    }
    if (!window.electronAPI?.deleteCustomTheme) {
      showStatus('仅 Electron 环境支持删除主题')
      return
    }

    showConfirm({
      title: '删除导入主题',
      message: `确定要删除「${targetTheme.name}」吗？`,
      detail: '删除后该主题会从本机主题库移除；如果当前正在使用它，界面会自动切回默认主题。',
      confirmText: '删除',
      type: 'warning',
    }, async () => {
      const result = await window.electronAPI.deleteCustomTheme(customThemeId)
      if (result?.success) {
        setCustomThemes(prev => prev.filter(theme => theme.id !== customThemeId))
        const currentData = latestDataRef.current || data
        if (currentData?.theme === `${CUSTOM_THEME_PREFIX}${customThemeId}`) {
          // 业务数据只保存主题引用；删除当前引用后切回内置默认主题，避免下次启动再指向不存在的主题。
          updateData({ ...currentData, theme: 'secure' })
        }
        showInfo({
          type: 'success',
          title: '删除导入主题',
          message: '主题已删除。',
          detail: targetTheme.name,
        })
      } else {
        showInfo({
          type: 'error',
          title: '删除主题失败',
          message: result?.error || '无法删除该主题。',
        })
      }
    })
  }, [customThemes, data, showConfirm, showInfo, showStatus, updateData])

  // --- Account operations ---
  const addAccount = useCallback((tabId, account) => {
    const now = new Date().toISOString()
    const newAcc = { id: generateId(), ...account, useCount: 0, createdAt: now, updatedAt: now }
    updateData({
      ...data,
      tabs: data.tabs.map(t =>
        t.id === tabId ? { ...t, accounts: [newAcc, ...t.accounts] } : t
      ),
    })
  }, [data, updateData])

  const updateAccount = useCallback((tabId, accId, account, targetTabId = tabId) => {
    const now = new Date().toISOString()
    const existing = data.tabs.find(t => t.id === tabId)?.accounts.find(a => a.id === accId)
    if (!existing || !data.tabs.some(t => t.id === targetTabId)) return
    // 编辑时换页签只移动当前记录，保留使用次数及创建时间。
    updateData({
      ...data,
      tabs: data.tabs.map(t =>
        t.id === tabId && tabId !== targetTabId
          ? { ...t, accounts: t.accounts.filter(a => a.id !== accId) }
          : t.id === targetTabId
            ? { ...t, accounts: tabId === targetTabId
              ? t.accounts.map(a => a.id === accId ? { ...a, ...account, updatedAt: now } : a)
              : [{ ...existing, ...account, updatedAt: now }, ...t.accounts] }
            : t
      ),
    })
    if (tabId !== targetTabId) setActiveTabId(targetTabId)
  }, [data, updateData])

  const deleteAccount = useCallback((tabId, accId) => {
    updateData({
      ...data,
      tabs: data.tabs.map(t =>
        t.id === tabId ? { ...t, accounts: t.accounts.filter(a => a.id !== accId) } : t
      ),
    })
  }, [data, updateData])

  // --- URL operations ---
  const addUrl = useCallback((tabId, urlItem) => {
    const now = new Date().toISOString()
    const newUrl = { id: generateId(), ...urlItem, useCount: 0, createdAt: now, updatedAt: now }
    updateData({
      ...data,
      tabs: data.tabs.map(t =>
        t.id === tabId ? { ...t, urls: [newUrl, ...t.urls] } : t
      ),
    })
  }, [data, updateData])

  const updateUrl = useCallback((tabId, urlId, urlItem) => {
    const now = new Date().toISOString()
    updateData({
      ...data,
      tabs: data.tabs.map(t =>
        t.id === tabId
          ? { ...t, urls: t.urls.map(u => u.id === urlId ? { ...u, ...urlItem, updatedAt: now } : u) }
          : t
      ),
    })
  }, [data, updateData])

  const deleteUrl = useCallback((tabId, urlId) => {
    updateData({
      ...data,
      tabs: data.tabs.map(t =>
        t.id === tabId ? { ...t, urls: t.urls.filter(u => u.id !== urlId) } : t
      ),
    })
  }, [data, updateData])

  // --- Use count ---
  const incrementAccountUse = useCallback((tabId, accId) => {
    updateData({
      ...data,
      tabs: data.tabs.map(t =>
        t.id === tabId
          ? { ...t, accounts: t.accounts.map(a => a.id === accId ? { ...a, useCount: (a.useCount || 0) + 1 } : a) }
          : t
      ),
    })
  }, [data, updateData])

  const incrementUrlUse = useCallback((tabId, urlId) => {
    updateData({
      ...data,
      tabs: data.tabs.map(t =>
        t.id === tabId
          ? { ...t, urls: t.urls.map(u => u.id === urlId ? { ...u, useCount: (u.useCount || 0) + 1 } : u) }
          : t
      ),
    })
  }, [data, updateData])

  // --- Import / Export ---
  const handleExport = useCallback(async () => {
    if (!window.electronAPI) return showStatus('仅 Electron 环境支持导出')
    const flushResult = await flushScheduledSave(latestDataRef.current || data)
    if (flushResult?.protected) {
      showInfo({
        type: 'warning',
        title: '导出已暂停',
        message: '当前处于数据读取失败保护模式，不能导出临时默认数据。',
        detail: '请先确认本地数据文件状态，或导入有效备份后再导出。',
      })
      return
    }
    const result = await window.electronAPI.exportEncryptedVault()
    if (result.success) {
      showInfo({
        type: 'success',
        title: '密码保险箱',
        message: '导出成功！',
        detail: '数据已成功导出为加密 JSON 备份文件。',
      })
    } else if (!result.cancelled) {
      showInfo({
        type: 'error',
        title: '密码保险箱',
        message: '导出失败: ' + result.error,
      })
    }
  }, [data, flushScheduledSave, showInfo, showStatus])

  const releaseSync = useCallback((resultDialog = null) => {
    gitSyncInFlightRef.current = false
    syncPasswordPendingRef.current = false
    syncWriteBlockedRef.current = false
    setGitSyncAction(null)
    syncProgressIdRef.current = null
    setSyncProgress(previous => previous ? { ...previous, finishedAt: Date.now(), steps: previous.steps.map(step => (
      step.status === 'running' ? { ...step, status: 'stopped', endedAt: Date.now() } : step
    )) } : null)
    setSyncDialog(resultDialog)
  }, [])

  const applySyncedData = useCallback((savedData) => {
    if (!savedData || !latestDataRef.current) return
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null }
    latestDataRef.current = savedData
    savedDataRef.current = savedData
    setData(savedData)
    setActiveTabId(previous => savedData.tabs.some(tab => tab.id === previous) ? previous : savedData.tabs[0]?.id || null)
  }, [])

  const completeSync = useCallback(async (token, resolutions = {}, epoch = syncEpochRef.current, confirmBaseline = false) => {
    setGitSyncAction('sync')
    setSyncDialog({ stage: 'working', message: '正在创建加密备份、保存合并结果并完成同步...' })
    let resultDialog
    try {
      const result = await window.electronAPI.completeGitSync(token, resolutions, syncProgressIdRef.current, confirmBaseline)
      if (epoch !== syncEpochRef.current) return
      applySyncedData(result.data)
      if (!result.success) throw new Error(result.error)
      const operation = result.mode === 'import' ? '文件导入完成' : result.mode === 'pull' ? '拉取合并完成，本地修改尚未上传' : '同步完成'
      const stats = result.stats
      const time = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
      setGitSyncFeedback({ type: 'success', text: `${time} ${operation}：跳过 ${stats.skipped} 项一致数据，新增 ${stats.added} 项${result.uploaded ? '，已上传' : ''}。` })
      resultDialog = { stage: 'result', type: 'success', message: `${operation}：跳过 ${stats.skipped} 项，新增 ${stats.added} 项${result.uploaded ? '，已上传' : ''}。` }
    } catch (error) {
      if (epoch !== syncEpochRef.current) return
      setGitSyncFeedback({ type: 'error', text: `同步未完成：${error.message}` })
      resultDialog = { stage: 'result', type: 'error', message: `同步未完成：${error.message}。已保存的本地修改和加密备份会保留。` }
    } finally {
      if (epoch === syncEpochRef.current) releaseSync(resultDialog)
    }
  }, [applySyncedData, releaseSync])

  const runSync = useCallback(async (mode = 'sync', password, isPasswordRetry = false) => {
    if (gitSyncInFlightRef.current && !(isPasswordRetry && syncPasswordPendingRef.current)) return
    if (!window.electronAPI?.prepareGitSync) {
      const saved = await flushScheduledSave()
      if (saved?.success !== false) showInfo({ type: 'warning', title: '需要重启 Electron', message: '当前修改已保存。请从托盘完整退出后重新启动，以加载新版同步接口。' })
      return
    }
    gitSyncInFlightRef.current = true
    // 重试沿用本次任务与保存保护；同步标志立即收回，防止回车或连点重复提交。
    syncPasswordPendingRef.current = false
    const epoch = isPasswordRetry ? syncEpochRef.current : ++syncEpochRef.current
    const startedAt = Date.now()
    const requestId = isPasswordRetry ? syncProgressIdRef.current : `sync-${startedAt}-${epoch}`
    syncProgressIdRef.current = requestId
    setGitSyncAction(mode)
    setStatusMsg('')
    if (isPasswordRetry) {
      setSyncDialog(previous => ({ ...previous, checkingPassword: true, passwordError: null }))
      setGitSyncFeedback({ type: 'info', text: '正在验证密码并解密数据...' })
    } else {
      setSyncProgress({ requestId, startedAt, steps: [{ id: 'save-local', label: '保存当前本地数据', startedAt, status: 'running' }] })
      setGitSyncFeedback({ type: 'info', text: '正在保存并比较数据...' })
      setSyncDialog({ stage: 'working', message: mode === 'import' ? '正在读取备份并比较数据...' : '正在连接 Git 仓库并比较数据...' })
    }
    try {
      if (!isPasswordRetry) {
        const saved = await flushScheduledSave()
        if (saved?.success === false) throw new Error('本地数据保存失败，未开始同步。')
        setSyncProgress(previous => previous?.requestId === requestId ? { ...previous, steps: previous.steps.map(step => step.id === 'save-local'
          ? { ...step, status: 'success', endedAt: Date.now() } : step) } : previous)
      }
      syncWriteBlockedRef.current = true
      const result = await window.electronAPI.prepareGitSync({ mode, password, requestId })
      if (epoch !== syncEpochRef.current) return
      if (result.cancelled) { releaseSync(); setGitSyncFeedback(null); return }
      if (result.needsPassword) {
        syncPasswordPendingRef.current = true
        setGitSyncAction(null)
        const passwordError = password ? (mode === 'import' ? '备份密码错误或文件已损坏，请检查后重试。' : result.error) : null
        setGitSyncFeedback({ type: passwordError ? 'error' : 'info', text: passwordError || '等待输入文件使用的密码或 PIN。' })
        setSyncDialog({ stage: 'password', mode, passwordError,
          message: mode === 'import' ? '请输入该备份使用的密码。' : '已下载远端加密数据，请输入该文件使用的密码或 PIN。' })
        return
      }
      if (!result.success) throw new Error(result.error)
      if (result.conflicts.length || result.baselineWarning) {
        setGitSyncAction(null)
        setGitSyncFeedback({ type: 'info', text: result.baselineWarning ? '同步基线需重建，请确认完整比较结果。' : `待处理 ${result.conflicts.length} 项冲突。` })
        setSyncDialog({ ...result, mode, stage: 'conflicts' })
      } else await completeSync(result.token, {}, epoch)
    } catch (error) {
      if (epoch !== syncEpochRef.current) return
      // 取消接口自身失败也必须收尾，并保留最初的同步错误，避免一直停留在处理中。
      let cleanupError = ''
      try { await window.electronAPI.cancelGitSync() }
      catch (cancelError) { cleanupError = `；清理同步状态失败：${cancelError.message}` }
      finally {
        if (epoch === syncEpochRef.current) {
          setGitSyncFeedback({ type: 'error', text: `同步未开始：${error.message}${cleanupError}` })
          releaseSync({ stage: 'result', type: 'error', message: `同步未开始：${error.message}${cleanupError}` })
        }
      }
    }
  }, [completeSync, flushScheduledSave, releaseSync, showInfo])

  const cancelSync = useCallback(async () => {
    // 历史浏览和已结束的结果没有待确认写入，直接关闭，避免后台接口阻塞。
    if (!['history', 'result'].includes(syncDialog?.stage)) {
      try {
        const result = await window.electronAPI.cancelGitSync()
        if (!result.success) return showInfo({ type: 'error', title: '取消失败', message: result.error })
      } catch (error) { return showInfo({ type: 'error', title: '取消失败', message: error.message }) }
    }
    syncEpochRef.current++
    releaseSync()
    if (syncDialog?.stage !== 'result') setGitSyncFeedback({ type: 'info', text: '已关闭，本地数据保持不变。' })
  }, [releaseSync, showInfo, syncDialog?.stage])

  const showSyncHistory = useCallback(async () => {
    if (gitSyncInFlightRef.current) return
    gitSyncInFlightRef.current = true
    const epoch = ++syncEpochRef.current
    setSyncProgress(null)
    setGitSyncAction('history')
    setSyncDialog({ stage: 'working', message: '正在读取同步备份...' })
    try {
      const saved = await flushScheduledSave()
      if (saved?.success === false) throw new Error('本地数据保存失败。')
      syncWriteBlockedRef.current = true
      const result = await window.electronAPI.listSyncSnapshots()
      if (epoch !== syncEpochRef.current) return
      if (!result.success) throw new Error(result.error)
      setSyncDialog({ stage: 'history', historySource: 'local', snapshots: result.snapshots, gitVersions: [], historyDepth: 50 })
      // 列表加载结束即停止忙碌提示；浏览期间继续保留防重复操作和写入保护。
      setGitSyncAction(null)
    } catch (error) {
      if (epoch !== syncEpochRef.current) return
      releaseSync()
      showInfo({ type: 'error', title: '读取备份失败', message: error.message })
    }
  }, [flushScheduledSave, releaseSync, showInfo])

  const loadGitVersions = useCallback(async (source = 'git', depth = 50) => {
    const epoch = ++syncEpochRef.current
    setSyncDialog(previous => ({ ...previous, historySource: source, historyLoading: source === 'git', historyError: null }))
    setGitSyncAction(source === 'git' ? 'history' : null)
    if (source !== 'git') return
    try {
      if (!window.electronAPI.listGitVersions) throw new Error('请完整退出并重启应用，以加载 Git 历史版本接口。')
      const result = await window.electronAPI.listGitVersions(depth)
      if (epoch !== syncEpochRef.current) return
      if (!result.success) throw new Error(result.error)
      setSyncDialog(previous => ({ ...previous, gitVersions: result.versions, hasMore: result.hasMore, historyDepth: result.depth, historyLoading: false }))
      setGitSyncAction(null)
    } catch (error) {
      if (epoch === syncEpochRef.current) {
        setSyncDialog(previous => ({ ...previous, historyLoading: false, historyError: error.message }))
        setGitSyncAction(null)
      }
    }
  }, [])

  const restoreSyncSnapshot = useCallback(async (id, source = 'local', password) => {
    const epoch = syncEpochRef.current
    let waitingForPassword = false
    setSyncProgress(null)
    setGitSyncAction('restore')
    setSyncDialog({ stage: 'working', message: '正在备份当前数据并恢复所选版本...' })
    try {
      const result = await window.electronAPI.restoreSyncSnapshot(id, { source, password })
      if (epoch !== syncEpochRef.current) return
      applySyncedData(result.data)
      if (result.needsPassword) {
        waitingForPassword = true
        setGitSyncAction(null)
        setSyncDialog({ stage: 'password', mode: 'restore', restoreId: id, historySource: source, message: result.error })
        return
      }
      if (!result.success) throw new Error(result.error)
      setGitSyncFeedback({ type: 'success', text: source === 'git' ? `Git 版本 ${id.slice(0, 12)} 已恢复到本地，尚未上传。请检查数据后同步，上传将生成新版本。` : '备份已恢复到本地，尚未上传。请检查数据后同步。' })
    } catch (error) {
      if (epoch !== syncEpochRef.current) return
      showInfo({ type: 'error', title: '恢复失败', message: error.message })
    } finally { if (epoch === syncEpochRef.current && !waitingForPassword) releaseSync() }
  }, [applySyncedData, releaseSync, showInfo])

  const requestImport = useCallback(() => {
    // 安全环境直接选择文件；只有备份使用不同密码时才按需提示。
    if (vaultStatus.idleTimeoutMinutes === 0) {
      runSync('import')
      return
    }
    showPasswordPrompt({ title: '安全导入 JSON 备份', message: '加密备份请输入备份密码；明文备份请输入当前主密码。',
      detail: '名称和内容一致的数据自动跳过；差异逐条确认，写入前自动备份，不改变 Git 同步基线。' }, password => runSync('import', password))
  }, [runSync, showPasswordPrompt, vaultStatus.idleTimeoutMinutes])

  const handlePlaintextExport = useCallback(() => {
    const exportWithPassword = async password => {
      const flushResult = await flushScheduledSave(latestDataRef.current || data)
      if (flushResult?.success === false) return
      const result = await window.electronAPI.exportPlaintextVault(password)
      if (result?.success) {
        showInfo({ type: 'warning', title: '明文导出完成', message: '未加密 JSON 已保存。', detail: '请妥善保管并尽快删除不再需要的副本。' })
      } else if (!result?.cancelled) {
        showInfo({ type: 'error', title: '明文导出失败', message: result?.error || '无法导出。' })
      }
    }
    if (vaultStatus.idleTimeoutMinutes === 0) {
      void exportWithPassword()
      return
    }
    showPasswordPrompt({
      title: '危险操作：导出明文',
      message: '明文文件会直接包含账号、密码和 Token。请输入当前主密码继续。',
      detail: '请只保存到可信位置，并在使用后安全删除该文件。',
      confirmText: '确认明文导出',
    }, exportWithPassword)
  }, [data, flushScheduledSave, showInfo, showPasswordPrompt, vaultStatus.idleTimeoutMinutes])

  const themeOptions = useMemo(() => [
    ...BUILT_IN_THEME_OPTIONS,
    ...customThemes.map(theme => ({
      value: `${CUSTOM_THEME_PREFIX}${theme.id}`,
      label: theme.name,
    })),
  ], [customThemes])

  const handleIconChange = async (nextIconId) => {
    if (isBrowser) {
      setIconId(nextIconId)
      return
    }
    try {
      const result = await window.electronAPI?.setAppIcon?.(nextIconId)
      if (result?.success) setIconId(result.iconId)
      else showStatus(result?.error || '切换图标失败')
    } catch (error) {
      showStatus(`切换图标失败：${error.message}`)
    }
  }

  const selectedIcon = APP_ICON_OPTIONS.find(option => option.value === iconId)?.image || iconFour

  useEffect(() => {
    const epoch = coverThemeEpochRef.current
    window.electronAPI?.getAppTheme?.().then(theme => {
      if (epoch === coverThemeEpochRef.current) setCoverTheme(theme)
    }).catch(error => showStatus(`读取封面主题失败：${error.message}`))
  }, [showStatus])

  useEffect(() => {
    if (!data?.theme) return
    coverThemeEpochRef.current++
    setCoverTheme(data.theme)
    // 主题引用独立保存，锁定和重启后均可复用；不向外复制任何账号、密码或记事本内容。
    window.electronAPI?.setAppTheme?.(data.theme).then(result => {
      if (result?.success === false) showStatus(result.error || '保存封面主题失败')
    }).catch(error => showStatus(`保存封面主题失败：${error.message}`))
  }, [data?.theme, showStatus])

  useEffect(() => {
    if (!data || isBrowser || !window.electronAPI?.clipboardHistoryAction) return
    const custom = customThemes.find(item => item.id === getCustomThemeId(data.theme))
    // 独立快捷窗口不挂载 App，通过主进程同步当前内置或自定义主题。
    window.electronAPI.clipboardHistoryAction('appearance', {
      theme: custom ? 'custom' : (data.theme || 'secure'), variables: custom?.variables,
    }).then(result => {
      if (result?.success === false) showStatus(result.error || '同步剪贴板主题失败')
    }).catch(error => showStatus(`同步剪贴板主题失败：${error.message}`))
  }, [data?.theme, customThemes, isBrowser, showStatus])

  if (vaultStatus.state !== 'unlocked') {
    const customCoverTheme = customThemes.find(theme => theme.id === getCustomThemeId(coverTheme))
    return (
      <div className="app vault-cover" data-theme={customCoverTheme ? 'custom' : BUILT_IN_THEME_VALUES.has(coverTheme) ? coverTheme : 'secure'}
        style={customCoverTheme?.variables}>
      <VaultUnlock
        appIcon={selectedIcon}
        status={vaultStatus}
        onUnlock={unlockVault}
        onCreate={createVault}
        onMigrate={migrateVault}
        onRetry={inspectVault}
      />
      </div>
    )
  }

  if (!data) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', background: '#F8FAFC', color: '#64748B', fontFamily: '"Microsoft YaHei", sans-serif' }}>
        加载中...
      </div>
    )
  }

  const activeTab = data.tabs.find(t => t.id === activeTabId)
  const activeCustomThemeId = getCustomThemeId(data.theme)
  const activeCustomTheme = customThemes.find(theme => theme.id === activeCustomThemeId)
  // 自定义主题使用 data-theme="custom" 承接通用样式，再把主题变量写到根节点 style 上。
  const rootTheme = activeCustomTheme ? 'custom' : (data.theme || 'secure')
  const customThemeVariables = activeCustomTheme?.variables

  return (
    <div className="app" data-theme={rootTheme} data-browser={isBrowser ? 'true' : undefined} style={customThemeVariables}>
      <TitleBar
        isBrowser={isBrowser}
        appIcon={selectedIcon}
        iconId={iconId}
        iconOptions={APP_ICON_OPTIONS}
        onIconChange={handleIconChange}
        theme={data.theme || 'secure'}
        themeOptions={themeOptions}
        onThemeChange={setTheme}
        onImportTheme={importTheme}
        onDeleteTheme={deleteActiveCustomTheme}
        canDeleteTheme={Boolean(activeCustomTheme)}
        onLock={handleVaultLock}
        onSecuritySettings={() => setIsSecuritySettingsOpen(true)}
        onWindowClose={handleWindowClose}
      />
      <div className="app-body">
        <Sidebar
          tabs={data.tabs}
          activeTabId={activeTabId}
          activeSection={activeSection}
          collapsed={isSidebarCollapsed}
          onToggleCollapse={toggleSidebarCollapsed}
          onTabSelect={selectTab}
          onNotesSelect={selectNotes}
          onClipboardSelect={() => setActiveSection('clipboard')}
          onTabAdd={addTab}
          onTabDelete={deleteTab}
          onTabRename={renameTab}
          onTabReorder={reorderTabs}
          onConfirm={showConfirm}
        />
        {activeSection === 'clipboard' ? (
          <ClipboardHistory showStatus={showStatus} />
        ) : activeSection === 'notes' ? (
          <NotesPad
            notepads={data.notepads || []}
            activeNotepadId={data.activeNotepadId}
            onSelectNotepad={selectNotepad}
            onAddNotepad={addNotepad}
            onRenameNotepad={renameNotepad}
            onUpdateNotepadContent={updateNotepadContent}
            onDeleteNotepad={deleteNotepad}
            onReorderNotepads={reorderNotepads}
            onConfirm={showConfirm}
            onAlert={showInfo}
          />
        ) : (
          <ContentArea
            tab={activeTab}
            tabs={data.tabs}
            viewMode={contentViewMode}
            onViewModeChange={setContentViewMode}
            onAddAccount={(acc, targetTabId) => { addAccount(targetTabId, acc); if (targetTabId !== activeTabId) setActiveTabId(targetTabId) }}
            onUpdateAccount={(id, acc, targetTabId) => updateAccount(activeTabId, id, acc, targetTabId)}
            onDeleteAccount={(id) => deleteAccount(activeTabId, id)}
            onAddUrl={(url) => addUrl(activeTabId, url)}
            onUpdateUrl={(id, url) => updateUrl(activeTabId, id, url)}
            onDeleteUrl={(id) => deleteUrl(activeTabId, id)}
            onIncrementAccountUse={(id) => incrementAccountUse(activeTabId, id)}
            onIncrementUrlUse={(id) => incrementUrlUse(activeTabId, id)}
            showStatus={showStatus}
            onConfirm={showConfirm}
          />
        )}
      </div>
      <BottomBar
        isBrowser={isBrowser}
        statusMsg={statusMsg}
        onExport={handleExport}
        onImport={requestImport}
        onPlaintextExport={handlePlaintextExport}
        onBrowserSettings={() => setIsBrowserSettingsOpen(true)}
        onGitSettings={() => { setGitSyncFeedback(null); setIsGitSettingsOpen(true) }}
        onGitSync={() => runSync('sync')}
        onGitPush={() => runSync('push')}
        onGitPull={() => runSync('pull')}
        onSyncHistory={showSyncHistory}
        gitSyncAction={gitSyncAction}
        gitSyncFeedback={gitSyncFeedback}
      />
      {syncDialog && <GitSyncDialog key={syncDialog.token || syncDialog.stage} model={syncDialog}
        progress={syncProgress}
        onCancel={cancelSync}
        onResolve={resolutions => completeSync(syncDialog.token, resolutions, syncEpochRef.current, Boolean(syncDialog.baselineWarning))}
        onPassword={password => {
          const mode = syncDialog.mode
          if (mode === 'restore') {
            restoreSyncSnapshot(syncDialog.restoreId, syncDialog.historySource, password)
            return
          }
          runSync(mode, password, true)
        }}
        onRestore={restoreSyncSnapshot}
        onHistorySource={loadGitVersions}
      />}
      <AppDialog dialog={dialog} onClose={closeDialog} onConfirm={confirmDialog} />
      {isSecuritySettingsOpen && <VaultSecuritySettings
        theme={rootTheme}
        idleTimeoutMinutes={vaultStatus.idleTimeoutMinutes ?? 15}
        rememberPasswordEnabled={vaultStatus.rememberPasswordEnabled}
        canRememberPassword={vaultStatus.canRememberPassword}
        onSave={handleSecuritySave}
        onClose={() => setIsSecuritySettingsOpen(false)}
      />}
      {isBrowserSettingsOpen && (
        <BrowserExtensionSettings
          onClose={() => setIsBrowserSettingsOpen(false)}
          onAlert={showInfo}
        />
      )}
      {isGitSettingsOpen && <GitSyncSettings
        onClose={() => setIsGitSettingsOpen(false)}
        onAlert={options => {
          setGitSyncFeedback({ type: options.type, text: options.message })
          showInfo(options)
        }}
      />}
    </div>
  )
}

export default App
