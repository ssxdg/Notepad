const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, dialog, powerMonitor, clipboard, globalShortcut, safeStorage } = require('electron')
const { spawn } = require('child_process')
const path = require('path')
const fs = require('fs')
const fileManager = require('./fileManager')
const themeManager = require('./themeManager')
const windowStateManager = require('./windowStateManager')
const { VaultSession, isValidIdleTimeoutMinutes } = require('./vaultSession')
const { createClipboardManager, DEFAULT_HISTORY_SHORTCUT } = require('./clipboardManager')
const { normalizeWebsiteOrigin, normalizeExecutablePath, findCredentialsForApp, findMatchingAppTarget } = require('./credentialMatcher')
const { createBridgeServer, getCurrentUserSid, writeBridgeConfig } = require('./bridgeServer')
const { createNativeHostManager } = require('./nativeHostManager')
const { createAppSettingsManager } = require('./appSettingsManager')
const { createGitSyncManager } = require('./gitSyncManager')
const { mergeVaultWriteData, getWriteSnapshots } = require('./vaultMerge')
const { createBrowserBridge } = require('./browserBridge')

const isDev = !app.isPackaged
// 用户主动开启置顶时使用 Electron 支持的高层级，兼容部分 Windows 环境默认 floating 层级不稳定的问题。
const TOPMOST_WINDOW_LEVEL = 'screen-saver'

// 打包后的图标统一放在 extraResources/icons，第四张同时是安装包默认图标。
const iconDirectory = isDev
  ? path.join(__dirname, '../src/images')
  : path.join(process.resourcesPath, 'icons')
const getIconPath = iconId => path.join(iconDirectory, iconId === 4 ? 'icon.png' : `icon-${iconId}.png`)
let currentIconId = 4

let mainWindow
let tray
let forceQuit = false
// 记录用户期望的置顶状态，避免单纯依赖系统实时状态导致按钮被轮询错误地改回未选中。
let desiredAlwaysOnTop = false
let pendingQuit = false
let quitFallbackTimer = null
let saveMainWindowSize = () => {}
let vaultSession
let clipboardManager
let clipboardWindow
let clipboardPollTimer
let clipboardTarget = null
let clipboardOpening = false
let clipboardPasting = false
let clipboardShortcut = ''
let clipboardError = ''
let clipboardAppearance = { theme: 'secure', variables: null }
let clipboardTargetTimer = null
let clipboardTargetCapture = null
let clipboardPickerGeneration = 0
let clipboardEscapeRegistered = false
let clipboardBridge = null
let bridgeServer
let browserBridge
const browserVaultHandlers = {}
// 同一处理函数同时供 IPC 与开发浏览器使用，继续复用原有校验、加密写入和并发保护。
function registerVaultHandler(method, channel, handler) {
  ipcMain.handle(channel, handler)
  browserVaultHandlers[method] = (...args) => handler(null, ...args)
}
let nativeHostManager
let appSettingsManager
let startupUnlockError = ''

function applyRememberPassword(result, password, remember, event, idleTimeoutMinutes) {
  // 只有桌面主窗口明确勾选后才保存凭据，开发浏览器不能开启系统免密。
  if (result.success && event?.sender && event.sender === mainWindow?.webContents
    && vaultSession.getStatus().state === 'unlocked') {
    if (remember === true) {
      const saved = appSettingsManager.rememberPassword(password)
      if (saved.success) vaultSession.setIdleTimeoutMinutes(0)
      else result.warning = `密码库已打开，但本机免密未开启：${saved.error}`
    } else if (idleTimeoutMinutes !== undefined || appSettingsManager.readSettings().protectedPassword) {
      const minutes = idleTimeoutMinutes ?? 15
      const saved = appSettingsManager.saveIdleTimeoutMinutes(minutes, { forgetPassword: true })
      if (saved.success) vaultSession.setIdleTimeoutMinutes(minutes)
      else result.warning = `密码库已打开，但本机免密未取消：${saved.error}`
    }
  }
  return { ...result, status: { ...vaultSession.getStatus(),
    rememberPasswordEnabled: Boolean(appSettingsManager.readSettings().protectedPassword) } }
}
// 普通写入串行执行；同步预览至确认期间暂停编辑器和插件写入。
let vaultMutationTail = Promise.resolve()
let gitSyncBusy = false
let gitOperationRunning = false
function queueVaultMutation(action, requireUnlocked = true) {
  if (gitSyncBusy) return Promise.resolve({ success: false, error: '正在同步或处理冲突，请完成后重试。' })
  const generation = vaultSession?.generation
  const task = vaultMutationTail.then(async () => {
    // 入队后可能发生手动或系统锁定，旧队列不能重新解锁或写入下一次会话。
    if (generation !== vaultSession.generation) return { success: false, cancelled: true, error: '密码库状态已变化，请重试。' }
    if (requireUnlocked) await vaultSession.requireData()
    return await action()
  }).catch(error => ({ success: false, error: error.message }))
  vaultMutationTail = task.then(() => {})
  return task
}

function queueVaultSetup(operation, password) {
  return queueVaultMutation(async () => {
    const generation = vaultSession.generation
    const result = await operation(password)
    if (!result.success) return result
    if (generation !== vaultSession.generation) {
      if (vaultSession.getStatus().state === 'locked') await fileManager.lockVault()
      return { success: false, cancelled: true, error: '密码库状态已变化，请重新解锁。' }
    }
    vaultSession.adoptData(result.data)
    return result
  }, false)
}
let gitSyncManager

function getBridgeExecutablePath(command = '') {
  // 剪贴板原生能力在开发态使用本地校验生成的桥接程序，避免继续调用旧 publish 产物。
  if (isDev && command.startsWith('clipboard-')) {
    const debugBridge = path.join(__dirname, '../native-bridge/bin/Debug/net8.0-windows/SafeVault.Bridge.exe')
    if (fs.existsSync(debugBridge)) return debugBridge
  }
  return isDev
    ? path.join(__dirname, '../native-bridge/publish/SafeVault.Bridge.exe')
    : path.join(process.resourcesPath, 'native-bridge/SafeVault.Bridge.exe')
}

function getClipboardBridge() {
  if (clipboardBridge) return clipboardBridge
  const localSdk = path.join(__dirname, '../tools/dotnet-sdk')
  const child = spawn(getBridgeExecutablePath('clipboard-server'), ['clipboard-server'], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    env: isDev && fs.existsSync(localSdk)
      ? { ...process.env, DOTNET_ROOT: localSdk, DOTNET_ROOT_X64: localSdk } : process.env,
  })
  let resolveReady
  const bridge = { child, pending: new Map(), nextId: 0, output: '', closed: false, isReady: false,
    ready: new Promise(resolve => { resolveReady = resolve }) }
  clipboardBridge = bridge
  // 进程启动只等待一次；操作超时从就绪后计算，避免发布版冷启动挤占粘贴时间。
  const startupTimer = setTimeout(() => bridge.stop('automation-timeout'), 30_000)
  bridge.stop = (code = 'bridge-unavailable') => {
    if (bridge.closed) return
    bridge.closed = true
    clearTimeout(startupTimer)
    resolveReady({ success: false, code })
    for (const request of bridge.pending.values()) {
      clearTimeout(request.timer)
      request.resolve({ success: false, code })
    }
    bridge.pending.clear()
    if (clipboardBridge === bridge) clipboardBridge = null
    child.kill()
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    bridge.output += chunk
    if (Buffer.byteLength(bridge.output, 'utf8') > 1024 * 1024) return bridge.stop('automation-response-too-large')
    let index
    while ((index = bridge.output.indexOf('\n')) !== -1) {
      const line = bridge.output.slice(0, index)
      bridge.output = bridge.output.slice(index + 1)
      try {
        const response = JSON.parse(line)
        if (response.ready === true) {
          bridge.isReady = true
          clearTimeout(startupTimer)
          resolveReady({ success: true })
        } else {
          const request = bridge.pending.get(response.requestId)
          if (!request || typeof response.result?.success !== 'boolean') return bridge.stop('invalid-bridge-response')
          bridge.pending.delete(response.requestId)
          clearTimeout(request.timer)
          request.resolve(response.result)
        }
      } catch { return bridge.stop('invalid-bridge-response') }
    }
  })
  child.on('error', () => bridge.stop())
  child.on('close', () => bridge.stop())
  child.stdin.on('error', () => bridge.stop())
  return bridge
}

function runClipboardBridgeCommand(command, payload, timeoutMs) {
  const bridge = getClipboardBridge()
  const generation = clipboardPickerGeneration
  const sendRequest = ready => {
    if (!ready.success || bridge.closed) return { success: false, code: ready.code || 'bridge-unavailable' }
    if (generation !== clipboardPickerGeneration) return { success: false, cancelled: true }
    return new Promise(resolve => {
      const requestId = ++bridge.nextId
      // 超时后销毁整个桥接，取消队列中的指令，防止用户关闭面板后迟到的按键仍被发送。
      const timer = setTimeout(() => bridge.stop('automation-timeout'), timeoutMs)
      bridge.pending.set(requestId, { resolve, timer })
      bridge.child.stdin.write(`${JSON.stringify({ requestId, command, payload })}\n`, error => {
        if (error) bridge.stop()
      })
    })
  }
  // 就绪后同步提交指令，保证粘贴请求在隐藏面板、释放其前台焦点之前进入原生队列。
  return bridge.isReady ? sendRequest({ success: true }) : bridge.ready.then(sendRequest)
}

function runBridgeCommand(command, payload, timeoutMs = 5_000) {
  if (command.startsWith('clipboard-')) return runClipboardBridgeCommand(command, payload, timeoutMs)
  return new Promise(resolve => {
    const executable = getBridgeExecutablePath(command)
    const localSdk = path.join(__dirname, '../tools/dotnet-sdk')
    const child = spawn(executable, [command], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      env: isDev && command.startsWith('clipboard-') && fs.existsSync(localSdk)
        ? { ...process.env, DOTNET_ROOT: localSdk, DOTNET_ROOT_X64: localSdk } : process.env,
    })
    let output = ''
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }
    const timeout = setTimeout(() => {
      child.kill()
      finish({ success: false, code: 'automation-timeout' })
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      output += chunk
      if (Buffer.byteLength(output, 'utf8') > 1024 * 1024) {
        child.kill()
        finish({ success: false, code: 'automation-response-too-large' })
      }
    })
    child.on('error', () => finish({ success: false, code: 'bridge-unavailable' }))
    child.on('close', () => {
      if (settled) return
      try {
        finish(JSON.parse(output))
      } catch {
        finish({ success: false, code: 'invalid-bridge-response' })
      }
    })
    child.stdin.end(payload === undefined ? '' : JSON.stringify(payload))
  })
}

function getClipboardSnapshot() {
  const snapshot = clipboardManager.getHistory()
  return { success: true, ...snapshot,
    // 原图仅供主进程恢复剪贴板，列表只传缩略图，避免每次更新跨进程传输全部原图。
    items: snapshot.items.map(({ imageData, ...item }) => item),
    appearance: clipboardAppearance, shortcutRegistered: Boolean(clipboardShortcut), error: snapshot.error || clipboardError }
}

function broadcastClipboardHistory() {
  if (vaultSession?.getStatus().state !== 'unlocked') return
  for (const window of [mainWindow, clipboardWindow]) {
    if (window && !window.isDestroyed()) window.webContents.send('clipboard-history-changed', getClipboardSnapshot())
  }
}

function registerClipboardShortcut(shortcut, persist = true) {
  if (typeof shortcut === 'string') {
    // 统一 Ctrl/Control 等别名，避免用户重新录入当前组合时误报被本应用占用。
    shortcut = shortcut.replace(/CommandOrControl/gi, process.platform === 'darwin' ? 'Command' : 'Control')
      .replace(/\bCtrl\b/gi, 'Control').replace(/\bMeta\b/gi, 'Super')
  }
  // 只接受带修饰键的组合，避免全局注册普通字母后影响日常打字。
  if (typeof shortcut !== 'string' || shortcut.length > 100
    || !/^(?:(?:CommandOrControl|Control|Ctrl|Alt|Shift|Super|Meta|Command)\+)+(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Enter|Insert|Home|End|PageUp|PageDown)$/i.test(shortcut)
    || !/(?:CommandOrControl|Control|Ctrl|Alt|Super|Meta|Command)\+/i.test(shortcut)) {
    return { success: false, error: '请使用 Ctrl、Alt 或 Win 加字母、数字、功能键的组合。' }
  }
  if (shortcut === clipboardShortcut) {
    try {
      if (persist) clipboardManager.setShortcut(shortcut)
      return getClipboardSnapshot()
    } catch (error) {
      return { success: false, error: error.message }
    }
  }
  try {
    // 先注册新组合，成功并保存后再释放旧组合；失败时旧快捷键继续可用。
    if (!globalShortcut.register(shortcut, () => void openClipboardPicker())) {
      return { success: false, error: '该快捷键已被系统或其他应用占用，请换一个组合。' }
    }
    if (persist) clipboardManager.setShortcut(shortcut)
  } catch (error) {
    if (globalShortcut.isRegistered(shortcut)) globalShortcut.unregister(shortcut)
    return { success: false, error: `无法设置快捷键：${error.message}` }
  }
  if (clipboardShortcut) globalShortcut.unregister(clipboardShortcut)
  clipboardShortcut = shortcut
  broadcastClipboardHistory()
  return getClipboardSnapshot()
}

function stopClipboardTargetTracking() {
  clearInterval(clipboardTargetTimer)
  clipboardTargetTimer = null
  if (clipboardEscapeRegistered) globalShortcut.unregister('Escape')
  clipboardEscapeRegistered = false
}

async function refreshClipboardTarget() {
  if (!clipboardWindow || clipboardWindow.isDestroyed() || !clipboardWindow.isVisible() || clipboardWindow.isFocused()) return
  if (clipboardTargetCapture) return await clipboardTargetCapture
  const generation = clipboardPickerGeneration
  clipboardTargetCapture = (async () => {
    const result = await runBridgeCommand('clipboard-capture-target', undefined, 1800)
    const handle = clipboardWindow?.getNativeWindowHandle()
    const pickerHandle = handle ? (handle.length === 8 ? Number(handle.readBigUInt64LE()) : handle.readUInt32LE()) : 0
    // 浏览器获得焦点后持续更新目标；迟到响应和选择器自身不能覆盖真实输入位置。
    if (generation === clipboardPickerGeneration && clipboardWindow?.isVisible() && vaultSession.getStatus().state === 'unlocked'
      && result.pasteTarget?.identity.windowHandle !== pickerHandle && result.pasteTarget) {
      clipboardTarget = result.pasteTarget
    }
  })().finally(() => { clipboardTargetCapture = null })
  return await clipboardTargetCapture
}

async function closeClipboardPicker() {
  const target = clipboardTarget
  clipboardPickerGeneration++
  clipboardTarget = null
  stopClipboardTargetTracking()
  clipboardWindow?.hide()
  if (target) await runBridgeCommand('clipboard-restore-target', target, 2500)
  return { success: true }
}

async function openClipboardPicker() {
  if (clipboardOpening || clipboardPasting) return { success: false, error: '正在打开剪贴板，请稍候。' }
  if (clipboardWindow && !clipboardWindow.isDestroyed() && clipboardWindow.isVisible()) {
    await refreshClipboardTarget()
    clipboardWindow.setFocusable(true)
    clipboardWindow.setAlwaysOnTop(true, TOPMOST_WINDOW_LEVEL)
    clipboardWindow.focus()
    return { success: true }
  }
  if (vaultSession?.getStatus().state !== 'unlocked') {
    showMainWindow()
    return { success: false, error: '请先解锁密码库，再查看剪贴板历史。' }
  }
  clipboardOpening = true
  const generation = ++clipboardPickerGeneration
  try {
    // 原窗口捕获和首次页面加载并行；两者完成前不显示窗口，避免选择器抢走目标焦点。
    const targetTask = runBridgeCommand('clipboard-capture-target', undefined, 2500)
    let loadTask
    if (!clipboardWindow || clipboardWindow.isDestroyed()) {
      clipboardWindow = new BrowserWindow({
        width: 560, height: 680, minWidth: 420, minHeight: 480, show: false, frame: false, alwaysOnTop: true, skipTaskbar: true,
        title: '剪贴板历史', autoHideMenuBar: true,
        backgroundColor: clipboardAppearance.variables?.['--app-bg'] || (clipboardAppearance.theme === 'compact' ? '#F6F0E5' : '#071623'),
        webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, spellcheck: false },
      })
      clipboardWindow.on('close', event => {
        if (!forceQuit) { event.preventDefault(); void closeClipboardPicker() }
      })
      clipboardWindow.webContents.on('before-input-event', (event, input) => {
        // 在 Ant Design 搜索框处理按键之前响应 Esc，输入框清空或事件拦截都不会阻止关闭。
        if (input.type === 'keyDown' && input.key === 'Escape') { event.preventDefault(); void closeClipboardPicker() }
      })
      clipboardWindow.on('show', () => {
        clipboardWindow.setAlwaysOnTop(true, TOPMOST_WINDOW_LEVEL)
        stopClipboardTargetTracking()
        clipboardTargetTimer = setInterval(() => { if (!clipboardPasting) void refreshClipboardTarget() }, 180)
        // 用户点击浏览器后键盘焦点在浏览器，临时 Esc 仍可关闭置顶面板，隐藏后立即释放。
        clipboardEscapeRegistered = globalShortcut.register('Escape', () => { void closeClipboardPicker() })
      })
      clipboardWindow.on('hide', stopClipboardTargetTracking)
      clipboardWindow.on('blur', () => {
        if (!clipboardWindow.isVisible()) return
        // 非激活窗口可响应列表点击，避免再次抢走用户刚选定的浏览器输入框焦点。
        clipboardWindow.setFocusable(false)
        void refreshClipboardTarget()
      })
      loadTask = isDev ? clipboardWindow.loadURL('http://localhost:7331/#clipboard-picker')
        : clipboardWindow.loadFile(path.join(__dirname, '../dist/index.html'), { hash: 'clipboard-picker' })
    }
    const [inspected] = await Promise.all([targetTask, loadTask])
    if (generation !== clipboardPickerGeneration || vaultSession.getStatus().state !== 'unlocked') return { success: false, cancelled: true }
    clipboardTarget = inspected.pasteTarget || null
    clipboardWindow.webContents.send('clipboard-picker-shown')
    clipboardWindow.setFocusable(true)
    clipboardWindow.show()
    clipboardWindow.focus()
    return { success: true }
  } catch (error) {
    clipboardError = `打开快捷面板失败：${error.message}`
    broadcastClipboardHistory()
    return { success: false, error: clipboardError }
  } finally {
    clipboardOpening = false
  }
}

async function pasteClipboardHistory(id) {
  if (clipboardPasting) return { success: false, error: '正在粘贴，请稍候。' }
  clipboardPasting = true
  const generation = clipboardPickerGeneration
  try {
    // 复用轮询中尚未完成的捕获，避免点击后连续等待两次原生调用。
    if (clipboardTargetCapture) await clipboardTargetCapture
    else await refreshClipboardTarget()
    if (generation !== clipboardPickerGeneration) return { success: false, cancelled: true }
    const target = clipboardTarget
    if (vaultSession.getStatus().state !== 'unlocked') return { success: false, error: '密码库已锁定，未执行粘贴。' }
    clipboardManager.copyHistory(id)
    // 复用已就绪的桥接恢复原输入位置，隐藏面板后仍由原生校验确认目标再发送按键。
    const pasteTask = target ? runBridgeCommand('clipboard-paste', target, 3500) : Promise.resolve(null)
    clipboardWindow?.hide()
    const result = await pasteTask
    if (generation !== clipboardPickerGeneration) return { success: false, cancelled: true }
    if (!result?.success) {
      // 原窗口改变、提权程序或桥接不可用时不向其他窗口发送按键，保留手动粘贴入口。
      if (vaultSession.getStatus().state !== 'unlocked') return { success: false, error: '密码库已锁定。' }
      clipboardWindow?.showInactive()
      const reason = result?.code === 'elevated-target-denied' ? '目标程序权限较高，无法自动粘贴。' : '未能恢复目标输入位置，请先点击目标输入框，再点选内容重试。'
      return { success: true, pasted: false, code: result?.code || 'target-unavailable', message: reason }
    }
    return { success: true, pasted: true }
  } finally {
    clipboardPasting = false
  }
}

function findAccountById(data, accountId) {
  return (Array.isArray(data?.tabs) ? data.tabs : [])
    .flatMap(tab => Array.isArray(tab.accounts) ? tab.accounts : [])
    .find(account => account?.id === accountId) || null
}

function isSafeVaultExecutable(executablePath) {
  const targetPath = normalizeExecutablePath(executablePath)
  const currentPath = normalizeExecutablePath(process.execPath)
  return Boolean(targetPath && currentPath && targetPath.toLowerCase() === currentPath.toLowerCase())
}

async function handleDesktopAutofill() {
  if (vaultSession?.getStatus().state !== 'unlocked') {
    showMainWindow()
    await dialog.showMessageBox(mainWindow, { type: 'warning', message: '请先解锁 SafeVault，再使用桌面自动填充。' })
    return
  }
  const inspected = await runBridgeCommand('desktop-inspect')
  if (!inspected.appIdentity) {
    await dialog.showMessageBox(mainWindow, { type: 'warning', message: `无法识别或安全访问当前程序（${inspected.code || 'unknown'}）。` })
    return
  }
  if (isSafeVaultExecutable(inspected.appIdentity.executablePath)) {
    await dialog.showMessageBox(mainWindow, { type: 'warning', message: '不能向 SafeVault 自身执行桌面填充。' })
    return
  }
  const data = await vaultSession.requireData()
  const summaries = findCredentialsForApp(data, inspected.appIdentity)
  if (summaries.length === 0) {
    await dialog.showMessageBox(mainWindow, { type: 'info', message: '当前前台程序没有匹配的已启用账号规则。' })
    return
  }
  const buttons = [...summaries.map(summary => summary.accountName || summary.username || '未命名账号'), '取消']
  const choice = await dialog.showMessageBox({
    type: 'question',
    title: 'SafeVault 桌面填充',
    message: '请选择要填充到当前程序的账号。',
    buttons,
    cancelId: buttons.length - 1,
    defaultId: 0,
    noLink: true,
  })
  if (choice.response >= summaries.length) return
  const account = findAccountById(data, summaries[choice.response].id)
  const target = findMatchingAppTarget(account, inspected.appIdentity)
  if (!account || !target) return
  if (target.fillStrategy === 'clipboard') {
    const clipboardChoice = await dialog.showMessageBox({
      type: 'question',
      title: 'SafeVault 剪贴板兜底',
      message: '请选择要复制的字段；仅当前剪贴板仍由 SafeVault 持有时，内容会在 30 秒后清理。',
      buttons: ['复制账号', '复制密码', '取消'],
      cancelId: 2,
      defaultId: 0,
      noLink: true,
    })
    if (clipboardChoice.response === 0 && account.username) clipboardManager.copySecret(account.username)
    if (clipboardChoice.response === 1 && account.password) clipboardManager.copySecret(account.password)
    return
  }
  if (target.fillStrategy === 'keystroke') {
    if (!account.username || !account.password) {
      await dialog.showMessageBox({ type: 'warning', message: '模拟粘贴要求账号和密码均非空。' })
      return
    }
    clipboardManager.copySecret(account.username)
    const usernameResult = await runBridgeCommand('desktop-paste', {
      expectedExecutablePath: target.executablePath,
      windowTitlePattern: target.windowTitlePattern || null,
      pressTabAfter: true,
    })
    if (!usernameResult.success) {
      clipboardManager.clearOwnedSecret()
      await dialog.showMessageBox({ type: 'warning', message: `未执行模拟粘贴（${usernameResult.code || 'unknown'}）。` })
      return
    }
    clipboardManager.copySecret(account.password)
    const passwordResult = await runBridgeCommand('desktop-paste', {
      expectedExecutablePath: target.executablePath,
      windowTitlePattern: target.windowTitlePattern || null,
      pressTabAfter: false,
    })
    await new Promise(resolve => setTimeout(resolve, 150))
    clipboardManager.clearOwnedSecret()
    await dialog.showMessageBox({
      type: passwordResult.success ? 'info' : 'warning',
      message: passwordResult.success ? '账号密码已模拟粘贴，提交前请核对。' : `密码未粘贴（${passwordResult.code || 'unknown'}）。`,
    })
    return
  }
  const result = await runBridgeCommand('desktop-fill', {
    expectedExecutablePath: target.executablePath,
    windowTitlePattern: target.windowTitlePattern || null,
    username: typeof account.username === 'string' ? account.username : '',
    password: typeof account.password === 'string' ? account.password : '',
    usernameSelector: target.usernameSelector || null,
    passwordSelector: target.passwordSelector || null,
  })
  await dialog.showMessageBox(mainWindow, {
    type: result.success ? 'info' : 'warning',
    message: result.success ? '账号密码已填入，提交前请核对。' : `未执行填充（${result.code || 'unknown'}）。`,
  })
}

// 单实例检查
const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    // 当运行第二个实例时，将焦点设置到主窗口
    if (mainWindow) {
      showMainWindow()
    }
  })

  // 只有获得单实例锁的应用才启动
  app.whenReady().then(async () => {
    appSettingsManager = createAppSettingsManager({ safeStorageApi: safeStorage })
    gitSyncManager = createGitSyncManager({
      userDataPath: app.getPath('userData'), safeStorage,
      vault: {
        getData: () => vaultSession.requireData(),
        encrypt: data => fileManager.encryptSessionData(data),
        decrypt: envelope => fileManager.decryptSessionData(envelope),
        saveData: async data => {
          if (!vaultSession.getData()) return { success: false, error: '密码库尚未解锁。' }
          const result = await fileManager.writeEncryptedData(data)
          if (result.success) vaultSession.replaceData(result.data)
          return result
        },
      },
    })
    const appSettings = appSettingsManager.readSettings()
    currentIconId = appSettings.iconId
    nativeHostManager = createNativeHostManager({
      bridgePath: getBridgeExecutablePath(),
      manifestDirectory: path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'SafeVault', 'NativeMessagingHosts'),
    })
    try {
      await nativeHostManager.repairRegistration()
    } catch (error) {
      console.error(`SafeVault Native Host 注册修复失败：${error.message}`)
    }
    clipboardManager = createClipboardManager({
      readText: () => clipboard.readText(),
      writeText: value => clipboard.writeText(value),
      readImage: () => /image|bitmap|png|dib/i.test(clipboard.availableFormats().join(' ')) ? clipboard.readImage() : null,
      writeImage: dataUrl => {
        const image = nativeImage.createFromDataURL(dataUrl)
        if (image.isEmpty()) throw new Error('图片内容无效，无法复制。')
        clipboard.writeImage(image)
      },
      loadHistory: () => {
        const file = path.join(app.getPath('userData'), 'clipboard-history.enc')
        if (!fs.existsSync(file)) return null
        if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密服务不可用。')
        return JSON.parse(safeStorage.decryptString(fs.readFileSync(file)))
      },
      saveHistory: state => {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密服务不可用，无法保存历史。')
        const file = path.join(app.getPath('userData'), 'clipboard-history.enc')
        fs.writeFileSync(`${file}.tmp`, safeStorage.encryptString(JSON.stringify(state)))
        fs.renameSync(`${file}.tmp`, file)
      },
      onHistoryChange: broadcastClipboardHistory,
    })
    // 用户主动暂停之外持续采集文本和图片；锁定只限制查看，不改变采集规则。
    clipboardPollTimer = setInterval(() => {
      try {
        clipboardManager.capture()
        if (clipboardError) { clipboardError = ''; broadcastClipboardHistory() }
      } catch (error) {
        if (clipboardError !== error.message) { clipboardError = error.message; broadcastClipboardHistory() }
      }
    }, 500)
    vaultSession = new VaultSession({
      unlock: password => fileManager.unlockVault(password),
      lock: () => fileManager.lockVault(),
      idleTimeoutMinutes: appSettings.idleTimeoutMinutes,
      onStateChange: status => {
        if (status.state === 'locked') {
          clipboardPickerGeneration++
          clipboardBridge?.stop()
          browserBridge?.revokeSessions()
          clipboardManager.clearOwnedSecret()
          clipboardTarget = null
          clipboardWindow?.hide()
          // 隐藏的选择器也清空渲染状态，避免下次解锁前短暂暴露旧历史。
          if (clipboardWindow && !clipboardWindow.isDestroyed()) clipboardWindow.webContents.send('clipboard-history-changed', { success: false, items: [], error: '密码库已锁定。' })
          gitSyncManager.cancelSync()
          if (!gitOperationRunning) gitSyncBusy = false
        }
        if (status.state === 'unlocked') getClipboardBridge()
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('vault-status-changed', status)
        }
      },
    })
    if (isDev) {
      browserBridge = createBrowserBridge({ handlers: browserVaultHandlers, getStatus: () => vaultSession.getStatus() })
      try { await browserBridge.start() }
      catch (error) { console.error(`浏览器密码库连接服务启动失败：${error.message}`) }
    }
    powerMonitor.on('lock-screen', () => {
      void vaultSession.lock('system')
    })
    try {
      bridgeServer = createBridgeServer({
        userSid: getCurrentUserSid(),
        isUnlocked: () => vaultSession.getStatus().state === 'unlocked',
        getVaultData: () => vaultSession.requireData(),
        updateCredential: async ({ accountId, newPassword }) => queueVaultMutation(async () => {
          const currentData = await vaultSession.requireData()
          const updatedData = structuredClone(currentData)
          const account = updatedData.tabs
            ?.flatMap(tab => Array.isArray(tab.accounts) ? tab.accounts : [])
            .find(item => item?.id === accountId)
          if (!account) return { success: false }
          account.password = newPassword
          account.updatedAt = new Date().toISOString()
          const result = await fileManager.writeEncryptedData(updatedData)
          if (!result.success) return result
          vaultSession.replaceData(result.data)
          vaultSession.touch()
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('vault-credential-updated', { accountId, newPassword, updatedAt: account.updatedAt })
          }
          return { success: true }
        }),
        createCredential: async ({ origin, loginUrl, accountName, username, password, tabId }) => queueVaultMutation(async () => {
          const currentData = await vaultSession.requireData()
          const updatedData = structuredClone(currentData)
          const targetTab = updatedData.tabs.find(tab => tab.id === tabId)
          if (!targetTab || normalizeWebsiteOrigin(loginUrl) !== origin) return { success: false }
          const accountId = `account-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
          const now = new Date().toISOString()
          const account = {
            id: accountId, accountName, username, password, email: '', loginUrl, note: '',
            loginTargets: [{ id: `${accountId}-website`, type: 'website', origin, enabled: true }],
            useCount: 0, createdAt: now, updatedAt: now,
          }
          targetTab.accounts = [account, ...(targetTab.accounts || [])]
          const result = await fileManager.writeEncryptedData(updatedData)
          if (!result.success) return result
          vaultSession.replaceData(result.data)
          vaultSession.touch()
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('vault-credential-created', { account, tabId: targetTab.id })
          }
          return { success: true, accountId }
        }),
        renameTab: async ({ tabId, tabName }) => queueVaultMutation(async () => {
          const currentData = await vaultSession.requireData()
          const updatedData = structuredClone(currentData)
          const targetTab = updatedData.tabs.find(tab => tab.id === tabId && tab.id !== 'default-tab')
          if (!targetTab) return { success: false }
          targetTab.name = tabName
          const result = await fileManager.writeEncryptedData(updatedData)
          if (!result.success) return result
          vaultSession.replaceData(result.data)
          vaultSession.touch()
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('vault-tab-renamed', { tabId, tabName })
          }
          return { success: true }
        }),
      })
      // 插件桥接在后台初始化，冷启动或超时不能拖住主窗口和 Git 同步。
      void writeBridgeConfig({
        ...bridgeServer,
        appPath: isDev ? null : process.execPath,
        bridgePath: getBridgeExecutablePath(),
      }).then(() => {
        if (!forceQuit) return bridgeServer.start()
      }).catch(error => {
        console.error(`SafeVault Bridge 服务启动失败：${error.message}`)
      })
    } catch (error) {
      console.error(`SafeVault Bridge 服务启动失败：${error.message}`)
    }
    // 自动解锁仅在应用启动时尝试一次，手动锁定后不会因页面刷新再次自动打开。
    try {
      const password = appSettingsManager.readRememberedPassword()
      if (password) {
        const result = await vaultSession.unlock(password)
        if (!result.success) startupUnlockError = '本机免密凭据已失效，请输入主密码重新解锁。'
      }
    } catch {
      startupUnlockError = '系统无法读取本机免密凭据，请输入主密码解锁。'
    }
    createWindow()
    createTray()
    // 提前预热原生运行时，不让首次快捷键承担 .NET 进程冷启动开销。
    getClipboardBridge()
    const shortcutResult = registerClipboardShortcut(clipboardManager.getHistory().shortcut || DEFAULT_HISTORY_SHORTCUT, false)
    if (!shortcutResult.success) clipboardError = shortcutResult.error
    if (!globalShortcut.register('CommandOrControl+Shift+L', () => void handleDesktopAutofill())) {
      void dialog.showMessageBox(mainWindow, {
        type: 'warning',
        message: '快捷键 Ctrl+Shift+L 已被其他程序占用，桌面自动填充快捷键未启用。',
      })
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  // 窗口关闭后程序仍在托盘中运行，不自动退出
  app.on('window-all-closed', () => {})

  // 应用退出前清理
  app.on('before-quit', (e) => {
    // 系统关机、托盘退出、应用退出前都先保存一次尺寸，兜底处理未触发 window-close 的情况。
    saveMainWindowSize()
    if (!forceQuit) {
      e.preventDefault()
      requestAppQuit()
    }
  })

  // 应用退出事件
  app.on('will-quit', (e) => {
    if (!forceQuit) {
      e.preventDefault()
    } else {
      globalShortcut.unregisterAll()
      if (tray) {
        tray.destroy()
        tray = null
      }
    }
  })
}

function createWindow() {
  const savedWindowSize = windowStateManager.getWindowOptions()
  let saveWindowSizeTimer = null
  saveMainWindowSize = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    // 只记录普通窗口尺寸；最大化/全屏时保存会让下次启动尺寸失真。
    if (mainWindow.isMaximized() || mainWindow.isFullScreen()) return
    windowStateManager.saveWindowSize(mainWindow.getBounds())
  }
  const scheduleSaveWindowSize = () => {
    if (saveWindowSizeTimer) clearTimeout(saveWindowSizeTimer)
    // 拖拽调整尺寸会连续触发 resize，防抖写入可以减少磁盘写入次数。
    saveWindowSizeTimer = setTimeout(saveMainWindowSize, 400)
  }

  mainWindow = new BrowserWindow({
    width: savedWindowSize.width,
    height: savedWindowSize.height,
    // 创建窗口与状态持久化复用同一尺寸限制，防止两处配置漂移后把合法尺寸回退为默认值。
    minWidth: windowStateManager.MIN_WINDOW_SIZE.width,
    minHeight: windowStateManager.MIN_WINDOW_SIZE.height,
    frame: false,
    icon: getIconPath(currentIconId),
    // 立即显示窗口，背景色与标题栏一致，避免白屏等待
    backgroundColor: '#1E293B',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })

  if (isDev) {
    mainWindow.loadURL('http://localhost:7331')
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  // 拦截关闭事件：隐藏到托盘而不退出程序
  mainWindow.on('close', (e) => {
    saveMainWindowSize()
    if (!forceQuit) {
      e.preventDefault()
      mainWindow.hide()
    }
  })
  mainWindow.on('resize', scheduleSaveWindowSize)
  mainWindow.on('show', () => {
    // 窗口从托盘或任务栏恢复时，重新应用用户主动开启的置顶状态，避免 Windows 桌面环境丢失 TOPMOST 标记。
    reapplyAlwaysOnTop()
  })
  mainWindow.on('restore', () => {
    // 任务栏点击最小化窗口后会触发 restore，这里只做前台抬升，避免再次 restore 造成事件重入。
    raiseMainWindowToFront()
  })
  mainWindow.on('session-end', () => {
    // Windows 注销/关机时会触发 session-end，立即保存可以覆盖用户不手动关闭进程的场景。
    saveMainWindowSize()
  })
}

function hasMainWindow() {
  // 所有窗口控制入口先走同一个可用性判断，避免托盘回调或 IPC 在窗口已销毁时访问失效对象。
  return mainWindow && !mainWindow.isDestroyed()
}

function destroyTray() {
  // 托盘销毁集中到一个函数里，避免退出路径多次 destroy 导致不同 Windows 版本下出现残留图标或异常。
  if (tray) {
    tray.destroy()
    tray = null
  }
}

function finalizeAppQuit() {
  // 渲染层确认数据 flush 后才真正退出；fallback 计时器防止渲染进程异常时应用无法退出。
  if (quitFallbackTimer) {
    clearTimeout(quitFallbackTimer)
    quitFallbackTimer = null
  }
  forceQuit = true
  clipboardBridge?.stop()
  stopClipboardTargetTracking()
  clearInterval(clipboardPollTimer)
  clipboardManager?.dispose()
  void vaultSession?.lock('quit')
  void bridgeServer?.stop()
  void browserBridge?.stop()
  destroyTray()
  app.quit()
}

function requestAppQuit() {
  if (pendingQuit) return
  pendingQuit = true
  saveMainWindowSize()

  if (hasMainWindow() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    // 真正退出前通知渲染层清空防抖保存队列；超时后仍退出，避免异常页面阻塞用户关闭应用。
    mainWindow.webContents.send('app-before-quit')
    quitFallbackTimer = setTimeout(finalizeAppQuit, 1500)
  } else {
    finalizeAppQuit()
  }
}

function normalizeExternalUrl(rawUrl) {
  const value = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!value) return null

  try {
    // 用户经常只填写域名；没有协议时按 HTTPS 补齐，但仍只允许 http/https 交给系统浏览器。
    const parsed = new URL(value.includes('://') ? value : `https://${value}`)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

function reapplyAlwaysOnTop() {
  if (!hasMainWindow() || !desiredAlwaysOnTop) return
  // 系统仍然保留 TOPMOST 标记时不重复设置，减少状态轮询期间对原生窗口层级的打扰。
  if (mainWindow.isAlwaysOnTop()) return
  // Windows 上默认置顶层级在部分系统环境中不稳定，使用 Electron 支持的高层级来表达用户明确开启的置顶意图。
  mainWindow.setAlwaysOnTop(true, TOPMOST_WINDOW_LEVEL)
}

function raiseMainWindowToFront() {
  if (!hasMainWindow()) return

  // 这里专注处理已经可恢复的窗口：显示、补置顶、抬高 Z 序并请求焦点。
  mainWindow.show()
  reapplyAlwaysOnTop()

  // moveTop() 只调整窗口 Z 序，不依赖焦点抢占；配合 focus() 可以覆盖部分 Windows 环境中任务栏点击不前置的问题。
  if (typeof mainWindow.moveTop === 'function') mainWindow.moveTop()
  mainWindow.focus()
}

function showMainWindow() {
  if (!hasMainWindow()) return

  // show() 不一定会恢复最小化窗口，先 restore 再统一抬到前台，保证任务栏和托盘入口都能把窗口带回可见状态。
  if (mainWindow.isMinimized()) mainWindow.restore()
  raiseMainWindowToFront()
}

function getMainWindowState() {
  if (!hasMainWindow()) {
    return {
      isAlwaysOnTop: false,
      isFullScreen: false,
      isMaximized: false,
    }
  }

  reapplyAlwaysOnTop()
  return {
    // 按钮展示用户当前选择的置顶模式，实际 TOPMOST 标记由 reapplyAlwaysOnTop 持续兜底维护。
    isAlwaysOnTop: desiredAlwaysOnTop,
    isFullScreen: mainWindow.isFullScreen(),
    isMaximized: mainWindow.isMaximized(),
  }
}

function setMainWindowAlwaysOnTop(alwaysOnTop) {
  if (!hasMainWindow()) return getMainWindowState()

  desiredAlwaysOnTop = Boolean(alwaysOnTop)
  if (desiredAlwaysOnTop) {
    reapplyAlwaysOnTop()
    showMainWindow()
  } else {
    mainWindow.setAlwaysOnTop(false)
  }

  return getMainWindowState()
}

function createTray() {
  tray = new Tray(getIconPath(currentIconId))
  tray.setToolTip('密码保险箱')

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '显示窗口',
      click: showMainWindow,
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        // 托盘退出需要先等待渲染层 flush 当前数据，不能直接 app.quit()。
        requestAppQuit()
      },
    },
  ])

  tray.setContextMenu(contextMenu)
  tray.on('double-click', showMainWindow)
}


// Window control IPC
ipcMain.on('window-minimize', () => mainWindow.minimize())
ipcMain.on('window-toggle-maximize', () => {
  if (mainWindow.isFullScreen()) {
    mainWindow.setFullScreen(false)
  } else if (mainWindow.isMaximized()) {
    mainWindow.unmaximize()
  } else {
    mainWindow.maximize()
  }
})
// 标题栏 X 按鈕：隐藏到托盘
ipcMain.on('window-close', () => {
  // 标题栏关闭和 ESC 都会走这个 IPC，隐藏前立即保存尺寸，避免用户刚调整窗口就关闭时丢失尺寸。
  saveMainWindowSize()
  mainWindow.hide()
})
ipcMain.handle('window-toggle-top', (event, alwaysOnTop) => setMainWindowAlwaysOnTop(alwaysOnTop))

// Window state IPC
ipcMain.handle('get-window-state', () => {
  return getMainWindowState()
})
registerVaultHandler('getAppIcon', 'get-app-icon', () => currentIconId)
ipcMain.handle('set-app-icon', (event, iconId) => {
  if (![1, 2, 3, 4].includes(iconId)) return { success: false, error: '无效的图标选项。' }
  const icon = nativeImage.createFromPath(getIconPath(iconId))
  if (icon.isEmpty()) return { success: false, error: '图标文件不存在或无法读取。' }
  const result = appSettingsManager.saveIconId(iconId)
  if (!result.success) return result
  currentIconId = iconId
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setIcon(icon)
  if (tray) tray.setImage(icon)
  return { success: true, iconId }
})

// File operation IPC
// 历史与快捷键只向本应用窗口开放，锁定时禁止读取或修改已保存内容。
ipcMain.handle('clipboard-history-action', async (event, action, payload = {}) => {
  if (![mainWindow, clipboardWindow].some(window => window && !window.isDestroyed() && window.webContents === event.sender)) {
    return { success: false, error: '无效的剪贴板请求来源。' }
  }
  if (vaultSession?.getStatus().state !== 'unlocked') return { success: false, error: '请先解锁密码库。' }
  try {
    vaultSession.touch()
    switch (action) {
      case 'get': return getClipboardSnapshot()
      case 'appearance': {
        if (event.sender !== mainWindow?.webContents) return { success: false, error: '仅主窗口可以更新主题。' }
        if (!['secure', 'compact', 'warm', 'custom'].includes(payload.theme)) return { success: false, error: '无效主题。' }
        let variables = null
        if (payload.theme === 'custom') {
          const result = themeManager.validateCustomTheme({ schemaVersion: 1, id: 'clipboard-theme', name: '剪贴板主题', variables: payload.variables })
          if (!result.success) return result
          variables = result.theme.variables
        }
        clipboardAppearance = { theme: payload.theme, variables }
        broadcastClipboardHistory()
        return { success: true }
      }
      case 'open': return await openClipboardPicker()
      case 'close': return await closeClipboardPicker()
      case 'focus-search': {
        if (event.sender !== clipboardWindow?.webContents) return { success: false, error: '无效的快捷面板请求。' }
        await refreshClipboardTarget()
        clipboardWindow.setFocusable(true)
        clipboardWindow.focus()
        return { success: true }
      }
      case 'copy': return clipboardManager.copyHistory(payload.id)
      case 'paste':
        if (event.sender !== clipboardWindow?.webContents) return { success: false, error: '请从快捷面板选择粘贴。' }
        return await pasteClipboardHistory(payload.id)
      case 'pin': clipboardManager.setPinned(payload.id, payload.pinned); break
      case 'remove': clipboardManager.removeHistory(payload.id); break
      case 'clear': clipboardManager.clearHistory(); break
      case 'enabled': clipboardManager.setEnabled(payload.enabled); break
      case 'shortcut': return registerClipboardShortcut(payload.shortcut)
      default: return { success: false, error: '不支持的剪贴板操作。' }
    }
    return getClipboardSnapshot()
  } catch (error) {
    return { success: false, error: error.message }
  }
})
registerVaultHandler('inspectVault', 'vault-inspect', async (event) => {
  const canRememberPassword = Boolean(event?.sender && event.sender === mainWindow?.webContents && appSettingsManager.canRememberPassword())
  // 浏览器的检查接口保持不返回敏感数据，桌面刷新则复用已解锁会话。
  if (event?.sender && event.sender === mainWindow?.webContents && vaultSession.getStatus().state === 'unlocked') {
    return { state: 'unlocked', data: vaultSession.getData(), status: { ...vaultSession.getStatus(),
      canRememberPassword, rememberPasswordEnabled: Boolean(appSettingsManager.readSettings().protectedPassword) } }
  }
  const result = await fileManager.inspectVault()
  // 渲染层只需要状态来选择创建、迁移或解锁界面，不返回密文、文件路径等内部信息。
  if (result.state === 'locked') return { state: 'locked', canRememberPassword,
    rememberPasswordEnabled: Boolean(appSettingsManager.readSettings().protectedPassword), error: startupUnlockError }
  return { ...result, canRememberPassword }
})
registerVaultHandler('unlockVault', 'vault-unlock', async (event, password, remember = false) => {
  return await queueVaultMutation(async () => {
    const result = await vaultSession.unlock(password)
    if (result.success) startupUnlockError = ''
    return applyRememberPassword(result, password, remember, event)
  }, false)
})
registerVaultHandler('createVault', 'vault-create', async (event, password, remember = false) => {
  const result = await queueVaultSetup(fileManager.createVault, password)
  return applyRememberPassword(result, password, remember, event)
})
registerVaultHandler('migrateVault', 'vault-migrate', async (event, password, remember = false) => {
  const result = await queueVaultSetup(fileManager.migratePlaintextVault, password)
  return applyRememberPassword(result, password, remember, event)
})
registerVaultHandler('lockVault', 'vault-lock', async (event, reason = 'manual') => {
  return await vaultSession.lock(reason)
})
registerVaultHandler('touchVault', 'vault-touch', () => {
  vaultSession.touch()
  return vaultSession.getStatus()
})
registerVaultHandler('setVaultIdleTimeout', 'vault-set-idle-timeout', (event, minutes) => {
  const saveResult = appSettingsManager.saveIdleTimeoutMinutes(minutes)
  if (!saveResult.success) return saveResult
  vaultSession.setIdleTimeoutMinutes(minutes)
  return { success: true, status: { ...vaultSession.getStatus(),
    rememberPasswordEnabled: Boolean(appSettingsManager.readSettings().protectedPassword) } }
})
ipcMain.handle('vault-update-security', async (event, currentPassword, options = {}) => {
  if (!event?.sender || event.sender !== mainWindow?.webContents) return { success: false, error: '请在桌面主窗口修改安全设置。' }
  if (!options || !['keep', 'password', 'pin'].includes(options.credentialType) || typeof options.rememberPassword !== 'boolean') {
    return { success: false, error: '无效的安全设置。' }
  }
  const newPassword = options.credentialType === 'keep' ? null : options.newPassword
  const idleTimeoutMinutes = options.idleTimeoutMinutes ?? vaultSession.getStatus().idleTimeoutMinutes
  if (!isValidIdleTimeoutMinutes(idleTimeoutMinutes)) return { success: false, error: '自动锁定时间必须是 1 到 1440 分钟，或选择不自动锁定。' }
  if (options.credentialType === 'pin' && (typeof newPassword !== 'string' || !/^\d{6,}$/.test(newPassword))) {
    return { success: false, error: 'PIN 必须是至少 6 位纯数字。' }
  }
  if (options.credentialType === 'password' && (typeof newPassword !== 'string' || newPassword.length < 12)) {
    return { success: false, error: '主密码至少需要 12 个字符。' }
  }
  if (options.rememberPassword && !appSettingsManager.canRememberPassword()) return { success: false, error: '系统加密服务不可用，无法开启本机免密。' }
  return await queueVaultMutation(async () => {
    const result = await fileManager.changeMasterPassword(currentPassword, newPassword)
    if (result.passwordChanged && !result.success) {
      // 密码替换后若恰好锁定，撤销旧免密凭据，避免下次启动继续尝试旧密码。
      appSettingsManager.saveIdleTimeoutMinutes(15)
      vaultSession.setIdleTimeoutMinutes(15)
    }
    if (!result.success) return result
    vaultSession.replaceData(result.data)
    if (result.passwordChanged) browserBridge?.revokeSessions()
    const updated = applyRememberPassword(result, newPassword ?? currentPassword, options.rememberPassword, event, idleTimeoutMinutes)
    return { success: true, status: updated.status, warning: updated.warning }
  })
})
ipcMain.handle('get-app-theme', () => appSettingsManager.readSettings().theme || 'secure')
ipcMain.handle('set-app-theme', (event, theme) => {
  if (event.sender !== mainWindow?.webContents) return { success: false, error: '请在桌面主窗口修改主题。' }
  if (appSettingsManager.readSettings().theme === theme) return { success: true, theme }
  return appSettingsManager.saveTheme(theme)
})
registerVaultHandler('copySecret', 'vault-copy-secret', (event, value, ttlMs = 30_000) => {
  if (vaultSession.getStatus().state !== 'unlocked') {
    return { success: false, error: '密码库尚未解锁，不能复制敏感信息。' }
  }
  try {
    return clipboardManager.copySecret(value, ttlMs)
  } catch (error) {
    return { success: false, error: error.message }
  }
})
registerVaultHandler('normalizeWebsiteTarget', 'login-target-normalize-website', (event, value) => {
  const origin = normalizeWebsiteOrigin(value)
  return origin
    ? { success: true, origin }
    : { success: false, error: '请输入完整的 HTTP 或 HTTPS 网站地址。' }
})
ipcMain.handle('login-target-select-executable', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: '选择登录程序',
    filters: [{ name: 'Windows 程序', extensions: ['exe'] }],
    properties: ['openFile'],
  })
  if (canceled || !filePaths?.[0]) return { success: false, cancelled: true }
  const executablePath = normalizeExecutablePath(filePaths[0])
  return executablePath
    ? { success: true, executablePath }
    : { success: false, error: '只能选择本机绝对路径下的 .exe 程序。' }
})
ipcMain.handle('login-target-capture-foreground', async () => {
  if (!mainWindow || mainWindow.isDestroyed()) return { success: false, code: 'window-unavailable' }
  mainWindow.hide()
  await new Promise(resolve => setTimeout(resolve, 1500))
  const result = await runBridgeCommand('desktop-inspect')
  showMainWindow()
  if (result?.appIdentity && isSafeVaultExecutable(result.appIdentity.executablePath)) {
    return { success: false, code: 'unsafe-target' }
  }
  return result
})

registerVaultHandler('writeVaultData', 'vault-write-data', async (event, data, baseData) => queueVaultMutation(async () => {
  if (vaultSession.getStatus().state !== 'unlocked') {
    return { success: false, error: '密码库尚未解锁，不能写入数据。' }
  }
  const snapshots = getWriteSnapshots(data, baseData)
  if (!snapshots.base || typeof snapshots.base !== 'object') {
    await gitSyncManager.backupData(snapshots.data, '旧版界面未保存的编辑')
    return { success: false, error: '界面与 Electron 保存接口版本不一致。当前编辑已存入加密备份，请完整退出后重新启动；可在“同步备份与恢复”中找回。' }
  }
  const merged = mergeVaultWriteData(snapshots.data, await vaultSession.requireData(), snapshots.base)
  if (merged.conflicts.length) {
    await gitSyncManager.backupData(snapshots.data, '并发编辑未保存的内容')
    return { success: false, error: '插件和编辑器同时修改了相同内容，已停止覆盖。未保存的编辑已存入最近的加密备份，可通过同步备份与恢复找回。' }
  }
  const result = await fileManager.writeEncryptedData(merged.data)
  if (result.success) vaultSession.replaceData(result.data)
  return result
}))
ipcMain.handle('vault-export-encrypted', async () => {
  if (vaultSession.getStatus().state !== 'unlocked') return { success: false, error: '密码库尚未解锁。' }
  return await fileManager.exportEncryptedVault(mainWindow)
})
ipcMain.handle('vault-import-encrypted', async (event, password) => {
  if (vaultSession.getStatus().state !== 'unlocked') return { success: false, error: '密码库尚未解锁。' }
  return await fileManager.importEncryptedVault(mainWindow, password, { useSession: vaultSession.getStatus().idleTimeoutMinutes === 0 })
})
ipcMain.handle('vault-export-plaintext', async (event, password) => {
  if (vaultSession.getStatus().state !== 'unlocked') return { success: false, error: '密码库尚未解锁。' }
  return await fileManager.exportPlaintextVault(mainWindow, password, { useSession: vaultSession.getStatus().idleTimeoutMinutes === 0 })
})
ipcMain.handle('git-sync-settings', async () => {
  if (vaultSession.getStatus().state !== 'unlocked') return { success: false, error: '密码库尚未解锁。' }
  return await gitSyncManager.getSettings()
})
ipcMain.handle('git-sync-save-settings', async (event, settings) => {
  if (gitSyncBusy) return { success: false, error: '请先完成或取消同步。' }
  if (vaultSession.getStatus().state !== 'unlocked') return { success: false, error: '密码库尚未解锁。' }
  return await gitSyncManager.saveSettings(settings)
})
ipcMain.handle('git-sync-test-connection', async () => {
  if (vaultSession.getStatus().state !== 'unlocked') return { success: false, error: '密码库尚未解锁。' }
  return await gitSyncManager.testConnection()
})
// 请求标识隔离重试和旧任务的通知；进度仅发送到发起操作的窗口。
function createGitProgressReporter(event, requestId) {
  return update => {
    if (typeof requestId !== 'string' || requestId.length > 128 || event.sender.isDestroyed()) return
    try { event.sender.send('git-sync-progress', { ...update, requestId }) } catch {}
  }
}

// 渲染层只提交逐条选择，读取、合并和落盘统一由主进程处理。
ipcMain.handle('git-sync-prepare', async (event, options = {}) => {
  if (gitSyncBusy) return { success: false, error: '已有同步任务，请先完成或取消。' }
  gitSyncBusy = true
  gitOperationRunning = true
  let prepared = false
  try {
    const onProgress = createGitProgressReporter(event, options.requestId)
    const startedAt = Date.now()
    const waitingStep = { id: 'wait-local-save', label: '等待本地保存队列', startedAt }
    onProgress({ ...waitingStep, status: 'running', updatedAt: startedAt })
    await vaultMutationTail
    await vaultSession.requireData()
    onProgress({ ...waitingStep, status: 'success', endedAt: Date.now(), updatedAt: Date.now() })
    let importData
    if (options.mode === 'import') {
      // 是否免二次验证由主进程设置决定，不能信任渲染层传入的标志。
      const imported = await fileManager.importEncryptedVault(mainWindow, options.password, { useSession: vaultSession.getStatus().idleTimeoutMinutes === 0 })
      if (!imported.success) return imported
      importData = imported.data
    }
    const result = await gitSyncManager.prepareSync({ mode: options.mode, password: options.password, importData, onProgress })
    prepared = result.success
    return result
  } catch (error) { return { success: false, error: error.message } }
  finally {
    gitOperationRunning = false
    if (!prepared) gitSyncBusy = false
  }
})
ipcMain.handle('git-sync-complete', async (event, token, resolutions, requestId, confirmBaseline) => {
  if (!gitSyncBusy || gitOperationRunning) return { success: false, error: '没有待确认的同步任务。' }
  gitOperationRunning = true
  try {
    await vaultSession.requireData()
    return await gitSyncManager.completeSync(token, resolutions, createGitProgressReporter(event, requestId), confirmBaseline === true)
  } catch (error) { return { success: false, error: error.message } }
  finally { gitOperationRunning = false; gitSyncBusy = false }
})
ipcMain.handle('git-sync-cancel', () => {
  if (gitOperationRunning) return { success: false, error: '正在执行同步，请稍候。' }
  gitSyncBusy = false
  fileManager.cancelImport()
  return gitSyncManager.cancelSync()
})
ipcMain.handle('git-sync-snapshots', async () => {
  if (vaultSession.getStatus().state !== 'unlocked') return { success: false, error: '密码库尚未解锁。' }
  return await gitSyncManager.listSnapshots()
})
ipcMain.handle('git-sync-versions', async (event, depth) => {
  if (vaultSession.getStatus().state !== 'unlocked') return { success: false, error: '密码库尚未解锁。' }
  if (gitSyncBusy) return { success: false, error: '请先完成或取消同步。' }
  return await gitSyncManager.listGitVersions(depth)
})
ipcMain.handle('git-sync-restore', async (event, id, options = {}) => {
  if (gitSyncBusy) return { success: false, error: '请先完成或取消同步。' }
  gitSyncBusy = true
  gitOperationRunning = true
  try {
    await vaultMutationTail
    await vaultSession.requireData()
    if (!['local', 'git'].includes(options.source || 'local')) throw new Error('恢复来源无效。')
    return options.source === 'git'
      ? await gitSyncManager.restoreGitVersion(id, options.password)
      : await gitSyncManager.restoreSnapshot(id)
  } catch (error) { return { success: false, error: error.message } }
  finally { gitOperationRunning = false; gitSyncBusy = false }
})

ipcMain.handle('native-host-status', async () => {
  return await nativeHostManager.getStatus()
})
ipcMain.handle('native-host-register', async (event, extensionIds) => {
  try {
    return await nativeHostManager.register(extensionIds || {})
  } catch (error) {
    return { success: false, error: error.message }
  }
})
ipcMain.handle('native-host-unregister', async () => {
  try {
    return await nativeHostManager.unregister()
  } catch (error) {
    return { success: false, error: error.message }
  }
})
registerVaultHandler('readCustomThemes', 'read-custom-themes', async () => {
  return await themeManager.readCustomThemes()
})
// 网页可查看历史；系统粘贴、快捷键和历史管理仍由桌面窗口执行。
browserVaultHandlers.clipboardHistoryAction = async action => action === 'get'
  ? getClipboardSnapshot()
  : { success: false, error: '剪贴板历史管理请在桌面应用中操作。' }
ipcMain.handle('import-theme-file', async () => {
  return await themeManager.importThemeFile(mainWindow)
})
ipcMain.handle('delete-custom-theme', async (event, themeId) => {
  return await themeManager.deleteCustomTheme(themeId)
})

ipcMain.handle('show-message-box', async (event, options) => {
  return await dialog.showMessageBox(mainWindow, options)
})

ipcMain.handle('renderer-ready-to-quit', () => {
  finalizeAppQuit()
  return { success: true }
})

ipcMain.handle('open-url', async (event, url) => {
  const externalUrl = normalizeExternalUrl(url)
  if (!externalUrl) {
    return { success: false, error: '仅支持 http/https 链接。' }
  }

  try {
    await shell.openExternal(externalUrl)
    return { success: true, url: externalUrl }
  } catch (error) {
    return { success: false, error: error.message }
  }
})
