const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
  // Window controls
  minimize: () => ipcRenderer.send('window-minimize'),
  toggleMaximize: () => ipcRenderer.send('window-toggle-maximize'),
  close: () => ipcRenderer.send('window-close'),
  // 置顶需要等待主进程确认后的窗口状态，避免渲染层按钮先选中又被轮询状态覆盖。
  toggleAlwaysOnTop: (value) => ipcRenderer.invoke('window-toggle-top', value),
  getWindowState: () => ipcRenderer.invoke('get-window-state'),
  getAppIcon: () => ipcRenderer.invoke('get-app-icon'),
  setAppIcon: (iconId) => ipcRenderer.invoke('set-app-icon', iconId),
  getAppTheme: () => ipcRenderer.invoke('get-app-theme'),
  setAppTheme: (theme) => ipcRenderer.invoke('set-app-theme', theme),

  // File operations
  inspectVault: () => ipcRenderer.invoke('vault-inspect'),
  unlockVault: (password, remember) => ipcRenderer.invoke('vault-unlock', password, remember),
  createVault: (password, remember) => ipcRenderer.invoke('vault-create', password, remember),
  migrateVault: (password, remember) => ipcRenderer.invoke('vault-migrate', password, remember),
  lockVault: (reason = 'manual') => ipcRenderer.invoke('vault-lock', reason),
  touchVault: () => ipcRenderer.invoke('vault-touch'),
  setVaultIdleTimeout: (minutes) => ipcRenderer.invoke('vault-set-idle-timeout', minutes),
  updateVaultSecurity: (currentPassword, options) => ipcRenderer.invoke('vault-update-security', currentPassword, options),
  onVaultStatusChanged: (callback) => {
    const listener = (event, status) => callback(status)
    ipcRenderer.on('vault-status-changed', listener)
    return () => ipcRenderer.removeListener('vault-status-changed', listener)
  },
  onVaultCredentialUpdated: (callback) => {
    const listener = (event, update) => callback(update)
    ipcRenderer.on('vault-credential-updated', listener)
    return () => ipcRenderer.removeListener('vault-credential-updated', listener)
  },
  onVaultCredentialCreated: (callback) => {
    const listener = (event, created) => callback(created)
    ipcRenderer.on('vault-credential-created', listener)
    return () => ipcRenderer.removeListener('vault-credential-created', listener)
  },
  onVaultTabRenamed: (callback) => {
    const listener = (event, renamed) => callback(renamed)
    ipcRenderer.on('vault-tab-renamed', listener)
    return () => ipcRenderer.removeListener('vault-tab-renamed', listener)
  },
  writeVaultData: (data, baseData) => ipcRenderer.invoke('vault-write-data', data, baseData),
  copySecret: (value, ttlMs = 30_000) => ipcRenderer.invoke('vault-copy-secret', value, ttlMs),
  // 渲染层只传操作与记录 ID，不接触系统剪贴板、历史文件路径和原生自动化参数。
  clipboardHistoryAction: (action, payload) => ipcRenderer.invoke('clipboard-history-action', action, payload),
  onClipboardHistoryChanged: callback => {
    const listener = (event, snapshot) => callback(snapshot)
    ipcRenderer.on('clipboard-history-changed', listener)
    return () => ipcRenderer.removeListener('clipboard-history-changed', listener)
  },
  onClipboardPickerShown: callback => {
    const listener = () => callback()
    ipcRenderer.on('clipboard-picker-shown', listener)
    return () => ipcRenderer.removeListener('clipboard-picker-shown', listener)
  },
  normalizeWebsiteTarget: (value) => ipcRenderer.invoke('login-target-normalize-website', value),
  selectExecutableTarget: () => ipcRenderer.invoke('login-target-select-executable'),
  captureForegroundTarget: () => ipcRenderer.invoke('login-target-capture-foreground'),
  exportEncryptedVault: () => ipcRenderer.invoke('vault-export-encrypted'),
  importEncryptedVault: (password) => ipcRenderer.invoke('vault-import-encrypted', password),
  exportPlaintextVault: (password) => ipcRenderer.invoke('vault-export-plaintext', password),
  getGitSyncSettings: () => ipcRenderer.invoke('git-sync-settings'),
  saveGitSyncSettings: (settings) => ipcRenderer.invoke('git-sync-save-settings', settings),
  testGitConnection: () => ipcRenderer.invoke('git-sync-test-connection'),
  prepareGitSync: options => ipcRenderer.invoke('git-sync-prepare', options),
  completeGitSync: (token, resolutions, requestId, confirmBaseline) => ipcRenderer.invoke('git-sync-complete', token, resolutions, requestId, confirmBaseline),
  // 返回清理函数，避免热更新或重新挂载时重复接收进度。
  onGitSyncProgress: callback => {
    const listener = (event, progress) => callback(progress)
    ipcRenderer.on('git-sync-progress', listener)
    return () => ipcRenderer.removeListener('git-sync-progress', listener)
  },
  cancelGitSync: () => ipcRenderer.invoke('git-sync-cancel'),
  listSyncSnapshots: () => ipcRenderer.invoke('git-sync-snapshots'),
  listGitVersions: depth => ipcRenderer.invoke('git-sync-versions', depth),
  restoreSyncSnapshot: (id, options) => ipcRenderer.invoke('git-sync-restore', id, options),
  getNativeHostStatus: () => ipcRenderer.invoke('native-host-status'),
  registerNativeHost: (extensionIds) => ipcRenderer.invoke('native-host-register', extensionIds),
  unregisterNativeHost: () => ipcRenderer.invoke('native-host-unregister'),
  readCustomThemes: () => ipcRenderer.invoke('read-custom-themes'),
  importThemeFile: () => ipcRenderer.invoke('import-theme-file'),
  // 删除主题必须走主进程统一校验并写入用户数据目录，避免渲染层直接接触本地文件路径。
  deleteCustomTheme: (themeId) => ipcRenderer.invoke('delete-custom-theme', themeId),

  // Open external URL
  // 打开外部链接需要等待主进程完成协议校验，失败时调用方可以给出用户提示。
  openUrl: (url) => ipcRenderer.invoke('open-url', url),
  // 托盘退出前主进程会请求渲染层 flush 防抖保存队列；返回清理函数避免热更新重复注册监听。
  onBeforeAppQuit: (callback) => {
    const listener = () => callback()
    ipcRenderer.on('app-before-quit', listener)
    return () => ipcRenderer.removeListener('app-before-quit', listener)
  },
  quitAfterRendererFlush: () => ipcRenderer.invoke('renderer-ready-to-quit'),

  // Dialog
  showMessageBox: (options) => ipcRenderer.invoke('show-message-box', options),
})
