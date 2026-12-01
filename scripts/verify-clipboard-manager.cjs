const assert = require('assert')
const { createClipboardManager } = require('../electron/clipboardManager')
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const { EventEmitter } = require('events')
const { createRequire } = require('module')

async function verifyPickerLifecycle() {
  // 执行真实主进程窗口逻辑，隔离系统剪贴板和原生按键，验证置顶与 Esc 不依赖页面事件冒泡。
  class PickerWindow extends EventEmitter {
    constructor(options = {}) {
      super()
      this.visible = false
      this.focused = false
      this.top = options.alwaysOnTop === true
      this.webContents = new EventEmitter()
      this.webContents.send = () => {}
      this.webContents.isDestroyed = () => false
    }
    isDestroyed() { return false }
    isVisible() { return this.visible }
    isFocused() { return this.focused }
    setAlwaysOnTop(value) { this.top = value }
    isAlwaysOnTop() { return this.top }
    setFocusable(value) { this.focusable = value }
    getNativeWindowHandle() { const handle = Buffer.alloc(8); handle.writeBigUInt64LE(99n); return handle }
    async loadURL() {}
    async loadFile() {}
    show() { this.visible = true; this.emit('show') }
    showInactive() { this.show() }
    focus() { this.focused = true }
    hide() { this.visible = false; this.focused = false; this.emit('hide') }
  }
  const registrations = new Map()
  const electron = {
    app: { isPackaged: false, requestSingleInstanceLock: () => false, quit() {} },
    BrowserWindow: PickerWindow, ipcMain: { handle() {}, on() {} },
    globalShortcut: {
      register: (key, callback) => { registrations.set(key, callback); return true },
      unregister: key => registrations.delete(key), isRegistered: key => registrations.has(key),
    },
  }
  const filename = path.join(__dirname, '../electron/main.js')
  const localRequire = createRequire(filename)
  const context = vm.createContext({
    require: name => name === 'electron' ? electron : localRequire(name), __dirname: path.dirname(filename),
    process, Buffer, console, setTimeout, clearTimeout, setInterval, clearInterval,
  })
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context)
  vm.runInContext(`
    vaultSession = { getStatus: () => ({state:'unlocked'}), touch(){} }
    clipboardManager = createClipboardManager({readText:()=>'',writeText:()=>{},loadHistory:()=>({items:[{id:'fixture',text:'fixture',copiedAt:1}]})})
    let fixtureTarget = 88
    let pastedWindow = null
    runBridgeCommand = async command => command === 'clipboard-capture-target'
      ? {success:true,pasteTarget:{identity:{windowHandle:fixtureTarget,processId:123,executablePath:'test.exe'},focusedWindowHandle:fixtureTarget}}
      : {success:true}
  `, context)
  try {
    await vm.runInContext('openClipboardPicker()', context)
    const picker = vm.runInContext('clipboardWindow', context)
    assert.strictEqual(picker.isAlwaysOnTop(), true, '快捷窗口必须在其他窗口获得焦点后仍保持置顶')
    let prevented = false
    picker.webContents.emit('before-input-event', { preventDefault() { prevented = true } }, { type: 'keyDown', key: 'Escape' })
    assert.strictEqual(prevented, true, 'Esc 必须在进入搜索组件前处理')
    assert.strictEqual(picker.isVisible(), false, 'Esc 必须立即隐藏快捷窗口')
    assert.strictEqual(registrations.has('Escape'), false, '隐藏后必须释放临时 Esc 快捷键')
    await vm.runInContext('openClipboardPicker()', context)
    vm.runInContext('fixtureTarget = 77', context)
    picker.focused = false
    picker.emit('blur')
    await vm.runInContext('refreshClipboardTarget()', context)
    assert.strictEqual(picker.focusable, false, '点击浏览器后，列表点击不应再次抢走输入焦点')
    assert.strictEqual(vm.runInContext('clipboardTarget.identity.windowHandle', context), 77, '目标必须更新为用户后来选择的输入窗口')
    vm.runInContext(`
      runBridgeCommand = async (command,payload) => {
        if(command==='clipboard-paste') pastedWindow=payload.identity.windowHandle
        return command==='clipboard-capture-target' ? {success:true,pasteTarget:{identity:{windowHandle:77},focusedWindowHandle:77}} : {success:true}
      }
    `, context)
    await vm.runInContext("pasteClipboardHistory('fixture')", context)
    assert.strictEqual(vm.runInContext('pastedWindow', context), 77, '粘贴必须使用更新后的输入位置')
    await vm.runInContext('openClipboardPicker()', context)
    assert.strictEqual(registrations.has('Escape'), true)
    registrations.get('Escape')()
    assert.strictEqual(picker.isVisible(), false, '浏览器持有焦点时，Esc 仍须关闭置顶弹窗')
  } finally {
    vm.runInContext('clipboardWindow?.hide()', context)
  }
}

function createClock() {
  let nextId = 1
  const timers = new Map()
  return {
    setTimeout: (callback, delay) => {
      const id = nextId++
      timers.set(id, { callback, delay })
      return id
    },
    clearTimeout: id => timers.delete(id),
    runNext: async () => {
      const entry = [...timers.entries()].sort((left, right) => left[1].delay - right[1].delay)[0]
      if (!entry) return
      timers.delete(entry[0])
      await entry[1].callback()
    },
  }
}

async function main() {
  let clipboardText = ''
  const clock = createClock()
  const manager = createClipboardManager({
    readText: () => clipboardText,
    writeText: value => { clipboardText = value },
    setTimer: clock.setTimeout,
    clearTimer: clock.clearTimeout,
  })

  manager.copySecret('first-secret', 30_000)
  assert.strictEqual(clipboardText, 'first-secret')
  await clock.runNext()
  assert.strictEqual(clipboardText, '')

  manager.copySecret('owned-secret', 30_000)
  clipboardText = 'user-copied-later'
  await clock.runNext()
  assert.strictEqual(clipboardText, 'user-copied-later')

  manager.copySecret('lock-secret', 30_000)
  assert.strictEqual(manager.clearOwnedSecret(), true)
  assert.strictEqual(clipboardText, '')

  manager.copySecret('old-secret', 30_000)
  manager.copySecret('new-secret', 30_000)
  assert.strictEqual(clipboardText, 'new-secret')
  manager.dispose()
  assert.strictEqual(clipboardText, '')

  assert.throws(() => manager.copySecret('', 30_000), /不能为空/)
  assert.throws(() => manager.copySecret('secret', 0), /有效期/)

  // 所有文本来源一视同仁，验证去重、固定保留与暂停，避免只检查界面文案。
  let storedHistory = null
  const history = createClipboardManager({
    readText: () => clipboardText,
    writeText: value => { clipboardText = value },
    setTimer: clock.setTimeout,
    clearTimer: clock.clearTimeout,
    saveHistory: state => { storedHistory = structuredClone(state) },
    maxHistory: 3,
  })
  clipboardText = 'first text'
  history.capture()
  const firstId = history.getHistory().items[0].id
  history.setPinned(firstId, true)
  clipboardText = 'second text'
  history.capture()
  clipboardText = 'first text'
  history.capture()
  assert.strictEqual(history.getHistory().items.length, 2)
  assert.strictEqual(history.getHistory().items[0].pinned, true)
  history.copySecret('never retain this password')
  history.capture()
  assert.strictEqual(history.getHistory().items.some(item => item.text.includes('password')), true)
  history.setShortcut('Control+Alt+H')
  assert.strictEqual(storedHistory.shortcut, 'Control+Alt+H')
  history.setEnabled(false)
  clipboardText = 'paused text'
  history.capture()
  history.setEnabled(true)
  history.capture()
  assert.strictEqual(history.getHistory().items.some(item => item.text === 'paused text'), false)
  for (const text of ['third', 'fourth', 'fifth']) {
    clipboardText = text
    history.capture()
  }
  assert.strictEqual(history.getHistory().items.length, 4)
  assert.strictEqual(history.getHistory().items.some(item => item.id === firstId), true)
  history.clearHistory(false)
  assert.deepStrictEqual(history.getHistory().items.map(item => item.text), ['first text'])
  history.copyHistory(firstId)
  assert.strictEqual(clipboardText, 'first text')
  assert.throws(() => history.copyHistory('missing'), /不存在/)
  const restored = createClipboardManager({
    readText: () => clipboardText, writeText: value => { clipboardText = value },
    loadHistory: () => storedHistory,
  })
  assert.strictEqual(restored.getHistory().items[0].pinned, true)
  history.clearHistory(true)
  assert.strictEqual(history.getHistory().items.length, 1, '清空全部也必须保留固定内容')
  assert.throws(() => history.removeHistory(firstId), /取消固定/)
  history.setPinned(firstId, false)
  history.clearHistory(true)
  assert.strictEqual(history.getHistory().items.length, 0)
  history.capture()
  assert.strictEqual(history.getHistory().items.length, 0)
  clipboardText = 'remove me'
  history.capture()
  history.removeHistory(history.getHistory().items[0].id)
  history.capture()
  assert.strictEqual(history.getHistory().items.length, 0)
  const brokenStorage = createClipboardManager({
    readText: () => clipboardText, writeText: () => {},
    saveHistory: () => { throw new Error('disk full') },
  })
  clipboardText = 'cannot save'
  assert.throws(() => brokenStorage.capture(), /disk full/)
  assert.strictEqual(brokenStorage.getHistory().items.length, 0)

  // 图片不能仅依靠文本变化识别；相同文字背景下连续复制不同图片也要入库。
  let image = null
  let writtenImage = null
  let savedImages = null
  const makeImage = label => ({
    isEmpty: () => false, getSize: () => ({ width: 640, height: 480 }),
    toBitmap: () => Buffer.from(label), toDataURL: () => `data:image/png;base64,${Buffer.from(label).toString('base64')}`,
    resize() { return this },
  })
  const images = createClipboardManager({
    readText: () => '', writeText: () => {}, readImage: () => image,
    writeImage: value => { writtenImage = value },
    saveHistory: value => { savedImages = structuredClone(value) }, maxHistory: 1,
  })
  image = makeImage('first-image')
  images.capture()
  const imageId = images.getHistory().items[0].id
  assert.strictEqual(images.getHistory().items[0].type, 'image')
  images.setPinned(imageId, true)
  image = makeImage('second-image')
  images.capture()
  assert.strictEqual(images.getHistory().items.length, 2, '固定项不占用普通历史容量')
  images.capture()
  assert.strictEqual(images.getHistory().items.length, 2, '相同图片去重')
  images.copyHistory(imageId)
  assert.strictEqual(writtenImage, 'data:image/png;base64,Zmlyc3QtaW1hZ2U=')
  const restoredImages = createClipboardManager({ readText: () => '', writeText: () => {}, loadHistory: () => savedImages, maxHistory: 1 })
  assert.strictEqual(restoredImages.getHistory().items.length, 2, '重启后图片与固定状态都必须保留')
  restoredImages.clearHistory(true)
  assert.strictEqual(restoredImages.getHistory().items[0].id, imageId)
  history.dispose()
  await verifyPickerLifecycle()
  console.log('clipboard manager verification passed')
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
