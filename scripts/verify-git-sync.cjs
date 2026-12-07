const assert = require('assert')
const fs = require('fs').promises
const os = require('os')
const path = require('path')
const childProcess = require('child_process')
const { execFileSync, spawnSync } = childProcess
// 透传真实 Git 命令并记录操作，验证无变化同步不会重复下载密码库。
const gitOperations = []
const originalSpawn = childProcess.spawn
childProcess.spawn = (command, args, options) => {
  if (command === 'git') gitOperations.push(args.includes('clone') ? 'clone' : args.includes('ls-remote') ? 'ls-remote' : 'other')
  return originalSpawn(command, args, options)
}
const { createGitSyncManager, validateRemoteUrl } = require('../electron/gitSyncManager')
childProcess.spawn = originalSpawn
const { encryptVault } = require('../electron/vaultCrypto')
const { mergeVaultData, mergeVaultWriteData, getWriteSnapshots, contentEqual } = require('../electron/vaultMerge')
const { createFileManager } = require('../electron/fileManager')
const { normalizeData } = require('../electron/dataNormalizer')

// 覆盖真实丢数据场景：同名不同正文、独立修改、删除后旧设备上线及冲突取消。
function verifyMerge() {
  const note = (id, text, name = '待办') => ({ id, name, content: { ops: [{ insert: `${text}\n` }] } })
  const vault = notes => ({ schemaVersion: 3, theme: 'secure', tabs: [{ id: 'default-tab', name: '默认', accounts: [], urls: [] }], notepads: notes, activeNotepadId: notes[0]?.id })
  const base = vault([note('n1', '原文')])
  assert(contentEqual({ b: 2, a: 1 }, { a: 1, b: 2 }))
  const same = mergeVaultData(base, vault([{ ...note('n1', '原文'), updatedAt: 'different' }]), base)
  assert.equal(same.conflicts.length, 0)
  assert.equal(same.stats.skipped, 2)
  const changed = vault([note('n1', '本地新增内容')])
  const localOnly = mergeVaultData(changed, base, base)
  assert.equal(localOnly.conflicts.length, 0)
  assert.equal(localOnly.data.notepads[0].content.ops[0].insert, '本地新增内容\n')
  const remoteOnly = mergeVaultData(base, changed, base)
  assert.equal(remoteOnly.conflicts.length, 0)
  assert.equal(remoteOnly.data.notepads[0].content.ops[0].insert, '本地新增内容\n')
  const remoteChanged = vault([note('n1', '远端修改内容')])
  const conflict = mergeVaultData(changed, remoteChanged, base)
  assert.equal(conflict.conflicts.length, 1)
  assert.equal(conflict.data.notepads[0].content.ops[0].insert, '本地新增内容\n')
  const key = conflict.conflicts[0].key
  const both = mergeVaultData(changed, remoteChanged, base, { [key]: { choice: 'both' } })
  assert.equal(both.conflicts.length, 0)
  assert.equal(both.data.notepads.length, 2)
  assert.notEqual(both.data.notepads[0].id, both.data.notepads[1].id)
  assert.equal(mergeVaultData(changed, remoteChanged, base, { [key]: { choice: 'remote' } }).data.notepads[0].content.ops[0].insert, '远端修改内容\n')
  // 同一篇笔记的不同位置分别修改时自动合并；相同位置的不同修改才是冲突。
  const paragraphs = vault([note('paragraphs', '第一段\n第二段')])
  const localParagraphs = vault([note('paragraphs', '本地第一段\n第二段')])
  const remoteParagraphs = vault([note('paragraphs', '第一段\n远端第二段')])
  const disjoint = mergeVaultData(localParagraphs, remoteParagraphs, paragraphs)
  assert.equal(disjoint.conflicts.length, 0)
  assert.equal(disjoint.data.notepads[0].content.ops.map(op => op.insert).join(''), '本地第一段\n远端第二段\n')
  assert(contentEqual(mergeVaultData(remoteParagraphs, localParagraphs, paragraphs).data.notepads, disjoint.data.notepads))
  const sharedBody = '原始正文包含详细内容和结束标记'
  const sharedInsertion = mergeVaultData(vault([note('shared', `共同新增${sharedBody}`)]),
    vault([note('shared', `共同新增${sharedBody}\n远端补充`)]), vault([note('shared', sharedBody)]))
  assert.equal(sharedInsertion.conflicts.length, 0)
  assert.equal(sharedInsertion.data.notepads[0].content.ops.map(op => op.insert).join(''), `共同新增${sharedBody}\n远端补充\n`)
  const formatBase = vault([note('format', '正文')])
  const bold = structuredClone(formatBase)
  const colored = structuredClone(formatBase)
  bold.notepads[0].content.ops[0].attributes = { bold: true }
  colored.notepads[0].content.ops[0].attributes = { color: '#ff0000' }
  const formatted = mergeVaultData(bold, colored, formatBase)
  assert.equal(formatted.conflicts.length, 0)
  assert.deepEqual(formatted.data.notepads[0].content.ops[0].attributes, { bold: true, color: '#ff0000' })
  const otherColor = structuredClone(colored)
  otherColor.notepads[0].content.ops[0].attributes.color = '#00ff00'
  assert.equal(mergeVaultData(colored, otherColor, formatBase).conflicts.length, 1)
  // Quill 的标题/列表互斥，代码块也无法保留行内图片或粗体；不能仅凭属性键不同就自动组合。
  const lineVersion = (attributes, body = [{ insert: '正文' }]) => {
    const data = structuredClone(formatBase)
    data.notepads[0].content = { ops: [...body, { insert: '\n', ...(attributes ? { attributes } : {}) }] }
    return data
  }
  assert.equal(mergeVaultData(lineVersion({ header: 1 }), lineVersion({ list: 'bullet' }), formatBase).conflicts.length, 1)
  const codeBlock = lineVersion({ 'code-block': 'plain' })
  assert.equal(mergeVaultData(lineVersion(null, [{ insert: '正文', attributes: { bold: true } }]), codeBlock, formatBase).conflicts.length, 1)
  const embedded = lineVersion(null, [{ insert: '正文' }, { insert: { image: 'data:image/png;base64,iVBORw0KGgo=' } }])
  assert.equal(mergeVaultData(embedded, codeBlock, formatBase).conflicts.length, 1)
  const document = ops => {
    const data = structuredClone(formatBase)
    data.notepads[0].content = { ops }
    return data
  }
  const imageOp = { insert: { image: 'data:image/png;base64,iVBORw0KGgo=' } }
  const splitBase = document([{ insert: 'abcdef\n' }])
  const splitCode = document([{ insert: 'abc' }, { insert: '\n', attributes: { 'code-block': 'plain' } }, { insert: 'def\n' }])
  const splitImage = document([{ insert: 'a' }, imageOp, { insert: 'bcdef\n' }])
  assert.equal(mergeVaultData(splitCode, splitImage, splitBase).conflicts.length, 1)
  const joinBase = document([{ insert: 'abc\ndef' }, { insert: '\n', attributes: { 'code-block': 'plain' } }])
  const joinedCode = document([{ insert: 'abcdef' }, { insert: '\n', attributes: { 'code-block': 'plain' } }])
  const joinImage = document([{ insert: 'a' }, imageOp, { insert: 'bc\ndef' }, { insert: '\n', attributes: { 'code-block': 'plain' } }])
  assert.equal(mergeVaultData(joinedCode, joinImage, joinBase).conflicts.length, 1)
  const deletionBase = vault([note('deletion', 'abcdef')])
  assert.equal(mergeVaultData(vault([note('deletion', 'abef')]), vault([note('deletion', 'abcXdef')]), deletionBase).conflicts.length, 1)
  assert.equal(mergeVaultData(vault([note('old', '相同')]), vault([note('new', '相同')])).data.notepads.length, 1)
  assert.equal(mergeVaultData(vault([note('old', '甲')]), vault([note('new', '乙')])).conflicts.length, 1)
  const legacyIds = mergeVaultData(vault([note('legacy-local', '新内容')]), base, base)
  assert.equal(legacyIds.conflicts.length, 0)
  assert.equal(legacyIds.data.notepads[0].id, 'n1')
  assert.equal(mergeVaultData(vault([note('a', '甲', '同名'), note('b', '乙', '同名')]), vault([note('c', '丙', '同名')])).data.notepads.length, 3)
  const deleted = mergeVaultData(vault([]), base, base)
  assert.equal(deleted.data.notepads.length, 0)
  assert(deleted.data.syncTombstones.some(item => item.id === 'n1'))
  assert.equal(mergeVaultData(deleted.data, base).data.notepads.length, 0)
  assert.equal(mergeVaultData(vault([]), changed, base).conflicts.length, 1)
  const local = structuredClone(base)
  const remote = structuredClone(base)
  base.tabs[0].accounts = [{ id: 'a1', accountName: '网站', username: '用户', password: '原密码', note: '原备注' }]
  local.tabs[0].accounts = [{ ...base.tabs[0].accounts[0], password: '新密码' }]
  remote.tabs[0].accounts = [{ ...base.tabs[0].accounts[0], note: '新备注' }]
  const merged = mergeVaultData(local, remote, base)
  assert.equal(merged.conflicts.length, 0)
  assert.equal(merged.data.tabs[0].accounts[0].password, '新密码')
  assert.equal(merged.data.tabs[0].accounts[0].note, '新备注')
  assert.equal(local.tabs[0].accounts[0].note, '原备注')
  remote.tabs[0].accounts[0].password = '另一密码'
  assert.equal(mergeVaultData(local, remote, base).conflicts.length, 1)
  assert.equal(contentEqual(note('n', '正文').content, { ops: [{ insert: '正文\n', attributes: { bold: true } }] }), false)
  const changedAccountId = structuredClone(remote)
  changedAccountId.tabs[0].accounts[0].id = 'legacy-account-id'
  changedAccountId.tabs[0].accounts[0].username = '新用户名'
  assert.equal(mergeVaultData(local, changedAccountId).conflicts.length, 1)
  // 插件先改密码，随后到达的旧界面快照只能修改用户真正编辑过的备注。
  const queuedBase = structuredClone(base)
  const pluginData = structuredClone(base)
  pluginData.tabs[0].accounts[0].password = '插件新密码'
  const queuedEditor = structuredClone(base)
  queuedEditor.tabs[0].accounts[0].note = '编辑器新备注'
  queuedEditor.notepads[0].content = { ops: [{ insert: '同时编辑的笔记\n' }] }
  const queued = mergeVaultWriteData(queuedEditor, pluginData, queuedBase)
  const legacyPreload = data => getWriteSnapshots(data)
  const legacyRequest = legacyPreload({ ...queuedEditor, __saveBase: queuedBase }, queuedBase)
  assert(contentEqual(legacyRequest.base, queuedBase))
  assert(contentEqual(legacyRequest.data, queuedEditor))
  assert.equal(Object.hasOwn(legacyRequest.data, '__saveBase'), false)
  assert.equal(queued.conflicts.length, 0)
  assert.equal(queued.data.tabs[0].accounts[0].password, '插件新密码')
  assert.equal(queued.data.tabs[0].accounts[0].note, '编辑器新备注')
  assert.equal(queued.data.notepads[0].content.ops[0].insert, '同时编辑的笔记\n')
  queuedEditor.tabs[0].accounts[0].password = '编辑器新密码'
  assert.equal(mergeVaultWriteData(queuedEditor, pluginData, queuedBase).conflicts.length, 1)
  const duplicateNotes = vault([note('duplicate', '甲', '笔记甲'), note('duplicate', '乙', '笔记乙')])
  const duplicateOriginal = JSON.stringify(duplicateNotes)
  const duplicateMerge = mergeVaultData(duplicateNotes, structuredClone(duplicateNotes))
  assert.equal(duplicateMerge.conflicts.length, 0)
  assert.equal(duplicateMerge.data.notepads.length, 2)
  assert.equal(new Set(duplicateMerge.data.notepads.map(item => item.id)).size, 2)
  assert.equal(JSON.stringify(duplicateNotes), duplicateOriginal)
  const repeatedDuplicateMerge = mergeVaultData(duplicateMerge.data, duplicateNotes, duplicateMerge.data)
  assert.equal(repeatedDuplicateMerge.conflicts.length, 0)
  assert.equal(repeatedDuplicateMerge.data.notepads.length, 2)
  assert(contentEqual(repeatedDuplicateMerge.data.notepads, duplicateMerge.data.notepads))
  const changedDuplicate = structuredClone(duplicateNotes)
  changedDuplicate.notepads[1].content = { ops: [{ insert: '新增内容\n' }] }
  const changedDuplicateMerge = mergeVaultData(duplicateMerge.data, changedDuplicate, duplicateMerge.data)
  assert.equal(changedDuplicateMerge.conflicts.length, 0)
  assert.equal(changedDuplicateMerge.data.notepads[1].content.ops[0].insert, '新增内容\n')
}

async function verifySafeSync(root, storage) {
  const remote = path.join(root, 'safe-sync.git')
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' })
  const seed = normalizeData({ tabs: [], notepads: [{ id: 'n1', name: '待办', content: '原文' }] })
  async function device(name, data, password = 'test-password') {
    const userDataPath = path.join(root, name)
    await fs.mkdir(userDataPath)
    const files = createFileManager({ dataFile: path.join(userDataPath, 'safe_vault.json') })
    assert.equal((await files.createVault(password)).success, true)
    let current = (await files.writeEncryptedData(data)).data
    const vault = {
      getData: async () => structuredClone(current),
      saveData: async value => { const result = await files.writeEncryptedData(value); if (result.success) current = result.data; return result },
      encrypt: files.encryptSessionData, decrypt: files.decryptSessionData,
    }
    const manager = createGitSyncManager({ userDataPath, safeStorage: storage, allowLocalRemote: true, vault })
    await manager.saveSettings({ remoteUrl: remote, authMode: 'ssh' })
    return { manager, vault, files, userDataPath }
  }
  const a = await device('safe-a', seed)
  const progress = []
  const onProgress = update => progress.push(update)
  const first = await a.manager.prepareSync({ onProgress })
  assert.equal(first.success, true, first.error)
  assert.equal((await a.manager.completeSync(first.token, {}, onProgress)).success, true)
  assert(progress.some(item => item.command === 'git clone' && Number.isInteger(item.pid)), '下载阶段应报告真实 Git 进程')
  assert(progress.some(item => item.command === 'git push' && item.status === 'success'), '上传阶段应报告完成状态')
  assert(progress.some(item => item.label === '更新同步基线' && item.status === 'success'), '应报告基线保存阶段')
  for (const item of progress.filter(item => item.status === 'success')) {
    assert(item.endedAt >= item.startedAt && item.elapsedMs >= 0, '已完成步骤应包含有效计时')
  }
  assert.equal(JSON.stringify(progress).includes('test-password'), false, '流程信息不能包含密码')
  const head = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const firstMessage = execFileSync('git', ['--git-dir', remote, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim()
  assert.match(firstMessage, /^v1\.0\.1_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/)
  gitOperations.length = 0
  const same = await a.manager.prepareSync()
  assert.equal(same.conflicts.length, 0)
  const unchanged = await a.manager.completeSync(same.token)
  assert.equal(unchanged.success, true, unchanged.error)
  assert.equal(unchanged.uploaded, false)
  assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), head)
  assert.equal(gitOperations.filter(operation => operation === 'clone').length, 0, '远端未变化时应复用加密基线，不能重复克隆')
  const b = await device('safe-b', seed)
  const baseline = await b.manager.prepareSync()
  assert.equal((await b.manager.completeSync(baseline.token)).success, true)
  const changed = await a.vault.getData()
  changed.notepads[0].content = { ops: [{ insert: '本地新内容\n', attributes: { bold: true } }] }
  await a.vault.saveData(changed)
  const preview = await a.manager.prepareSync()
  assert.equal(preview.conflicts.length, 0)
  a.manager.cancelSync()
  assert.equal((await a.manager.completeSync(preview.token)).success, false)
  assert.equal(contentEqual(await a.vault.getData(), normalizeData(changed)), true)
  gitOperations.length = 0
  const ready = await a.manager.prepareSync()
  const uploaded = await a.manager.completeSync(ready.token)
  assert.equal(uploaded.success, true, uploaded.error)
  assert.match(execFileSync('git', ['--git-dir', remote, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim(), /^v1\.0\.2_/)
  assert.equal(gitOperations.filter(operation => operation === 'clone').length, 1, '仅本地变化时应只克隆一次用于上传')
  gitOperations.length = 0
  const pull = await b.manager.prepareSync({ mode: 'pull' })
  assert.equal(pull.conflicts.length, 0)
  const pulled = await b.manager.completeSync(pull.token)
  assert.equal(pulled.success, true, pulled.error)
  assert.equal(gitOperations.filter(operation => operation === 'clone').length, 1, '仅拉取时应只下载一次远端数据')
  assert.equal(pulled.data.notepads[0].content.ops[0].insert, '本地新内容\n')
  const history = await b.manager.listSnapshots()
  assert(history.snapshots.length > 0)
  const raw = await fs.readFile(path.join(b.userDataPath, 'sync-snapshots', history.snapshots[0].id), 'utf8')
  assert.equal(raw.includes('原文'), false)
  const restored = await b.manager.restoreSnapshot(history.snapshots[0].id)
  assert.equal(restored.success, true, restored.error)
  assert.equal(restored.data.notepads[0].content.ops[0].insert, '原文\n')
  assert.equal((await b.manager.restoreSnapshot('../safe_vault.json')).success, false)
  const c = await device('safe-c', seed, 'different-password')
  assert.equal((await c.manager.prepareSync()).needsPassword, true)
  // 输错后只重试内存中的密文，不应重复访问 Git；正确输入后仍可继续比较。
  gitOperations.length = 0
  const wrongPassword = await c.manager.prepareSync({ password: 'wrong' })
  assert.equal(wrongPassword.success, false)
  assert.equal(wrongPassword.needsPassword, true, '两种凭据均不匹配时应允许继续输入，不能结束同步')
  assert.equal(gitOperations.length, 0, '密码重试不能重新查询或下载远端仓库')
  assert.match(wrongPassword.error, /密码或 PIN 错误/)
  const passwordPreview = await c.manager.prepareSync({ password: 'test-password' })
  assert.equal(passwordPreview.success, true, passwordPreview.error)
  assert.equal(gitOperations.length, 0, '正确密码应直接解密已下载的数据')
  c.manager.cancelSync()
  assert.equal((await c.manager.prepareSync()).needsPassword, true)
  assert(gitOperations.includes('clone'), '取消后重新同步应重新读取远端')
  const changedDuringPrompt = await c.vault.getData()
  changedDuringPrompt.notepads.push({ id: 'changed-while-waiting', name: '等待时新增', content: '不得被旧快照覆盖' })
  await c.vault.saveData(changedDuringPrompt)
  const savedDuringPrompt = await c.vault.getData()
  gitOperations.length = 0
  const changedRetry = await c.manager.prepareSync({ password: 'test-password' })
  assert.equal(changedRetry.success, false)
  assert.equal(changedRetry.needsPassword, false)
  assert.match(changedRetry.error, /本地数据或同步配置已变化/)
  assert.equal(gitOperations.length, 0)
  assert(contentEqual(await c.vault.getData(), savedDuringPrompt))
  c.manager.cancelSync()
  // PIN 与密码都作为加密凭据处理；远端密码只用于读取，不替换本机 PIN。
  const pinDevice = await device('safe-pin', await a.vault.getData(), '123456')
  const pinRemote = path.join(root, 'pin-sync.git')
  execFileSync('git', ['clone', '--bare', remote, pinRemote], { stdio: 'ignore' })
  await pinDevice.manager.saveSettings({ remoteUrl: pinRemote, authMode: 'ssh' })
  const pinBefore = await pinDevice.vault.getData()
  assert.equal((await pinDevice.manager.prepareSync({ password: 'wrong' })).needsPassword, true)
  assert(contentEqual(await pinDevice.vault.getData(), pinBefore))
  const pinPrepared = await pinDevice.manager.prepareSync({ password: 'test-password' })
  assert.equal(pinPrepared.success, true, pinPrepared.error)
  assert.equal((await pinDevice.manager.completeSync(pinPrepared.token)).success, true)
  assert.equal((await pinDevice.files.unlockVault('123456')).success, true)
  assert.equal((await pinDevice.files.unlockVault('test-password')).success, false)
  await pinDevice.files.unlockVault('123456')
  const pinChange = await pinDevice.vault.getData()
  pinChange.notepads.push({ id: 'pin-note', name: 'PIN 同步', content: 'PIN 设备新增' })
  await pinDevice.vault.saveData(pinChange)
  const pinUpload = await pinDevice.manager.prepareSync()
  assert.equal((await pinDevice.manager.completeSync(pinUpload.token)).success, true)
  assert.equal((await pinDevice.manager.prepareSync({ mode: 'pull', password: 'wrong' })).success, true, '本机 PIN 已匹配时，无需另一份密码也匹配')
  pinDevice.manager.cancelSync()
  // 远端在预览之后变化，必须拒绝旧确认，不能覆盖任意一端。
  const stale = await b.manager.prepareSync()
  const newData = await a.vault.getData()
  newData.notepads.push({ id: 'n2', name: '新增', content: { ops: [{ insert: '新笔记\n' }] } })
  await a.vault.saveData(newData)
  const latest = await a.manager.prepareSync()
  const latestResult = await a.manager.completeSync(latest.token)
  assert.equal(latestResult.success, true, latestResult.error)
  const staleResult = await b.manager.completeSync(stale.token, Object.fromEntries(stale.conflicts.map(item => [item.key, { choice: 'local' }])))
  assert.equal(staleResult.success, false)
  assert.match(staleResult.error, /远端已再次更新/)
  const beforeImport = await b.vault.getData()
  const baselineRaw = await fs.readFile(path.join(b.userDataPath, 'git_sync_baseline.json'), 'utf8')
  const imported = await b.manager.prepareSync({ mode: 'import', importData: newData })
  const importedResult = await b.manager.completeSync(imported.token, Object.fromEntries(imported.conflicts.map(item => [item.key, { choice: 'both' }])))
  assert.equal(importedResult.success, true, importedResult.error)
  assert.equal(await fs.readFile(path.join(b.userDataPath, 'git_sync_baseline.json'), 'utf8'), baselineRaw)
  assert.equal(beforeImport.notepads.length, 1)
  const beforeCancel = await b.vault.getData()
  const cancelPreview = await b.manager.prepareSync({ mode: 'import', importData: { ...seed,
    notepads: [...seed.notepads, { id: 'cancel-test', name: '取消测试', content: { ops: [{ insert: '禁止写入\n' }] } }] } })
  const encrypt = b.vault.encrypt
  b.vault.encrypt = async data => { b.manager.cancelSync(); return await encrypt(data) }
  const cancelled = await b.manager.completeSync(cancelPreview.token, Object.fromEntries(cancelPreview.conflicts.map(item => [item.key, { choice: 'remote' }])))
  assert.equal(cancelled.success, false)
  assert(contentEqual(beforeCancel, await b.vault.getData()))
  const cancelRestore = await b.manager.restoreSnapshot(history.snapshots[0].id)
  assert.equal(cancelRestore.success, false)
  assert(contentEqual(beforeCancel, await b.vault.getData()))
  b.vault.encrypt = encrypt
  const uploadOnlyData = await a.vault.getData()
  uploadOnlyData.notepads[0].content = { ops: [{ insert: '仅上传的本地修改\n' }] }
  await a.vault.saveData(uploadOnlyData)
  const uploadOnly = await a.manager.prepareSync({ mode: 'push' })
  assert.equal(uploadOnly.success, true, uploadOnly.error)
  assert.equal(uploadOnly.conflicts.length, 0)
  assert.equal((await a.manager.completeSync(uploadOnly.token)).success, true)
  // Git 历史必须列出提交号和时间，并能恢复旧内容且不改写远端历史。
  const versions = await a.manager.listGitVersions()
  assert.equal(versions.success, true, versions.error)
  assert(versions.versions.some(item => item.commit === head && item.createdAt && item.message === firstMessage))
  const recentVersion = await a.manager.listGitVersions(1)
  assert.equal(recentVersion.versions.length, 1)
  assert.equal(recentVersion.hasMore, true)
  assert.equal((await a.manager.listGitVersions(2001)).success, false)
  const beforeRestore = await a.vault.getData()
  const beforeRestoreHead = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  assert.equal((await a.manager.restoreGitVersion('../HEAD')).success, false)
  assert.equal((await a.manager.restoreGitVersion('a'.repeat(40))).success, false)
  assert(contentEqual(await a.vault.getData(), beforeRestore))
  // 即使设备没有同步基线，恢复后也必须把旧内容作为主动修改保留下来。
  await fs.unlink(path.join(a.userDataPath, 'git_sync_baseline.json'))
  const restoredVersion = await a.manager.restoreGitVersion(head)
  assert.equal(restoredVersion.success, true, restoredVersion.error)
  assert.equal(restoredVersion.data.notepads[0].content.ops[0].insert, '原文\n')
  assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), beforeRestoreHead)
  const restoredHistory = await a.manager.listSnapshots()
  const restoredBackup = await a.vault.decrypt(JSON.parse(await fs.readFile(path.join(a.userDataPath, 'sync-snapshots', restoredHistory.snapshots[0].id), 'utf8')))
  assert(contentEqual(restoredBackup.data, beforeRestore))
  // 恢复后的同步应把旧内容作为主动修改上传，不能又被误上传的远端内容覆盖。
  const restoreSync = await a.manager.prepareSync()
  assert.equal(restoreSync.success, true, restoreSync.error)
  assert.equal(restoreSync.conflicts.length, 0)
  const restoreUploaded = await a.manager.completeSync(restoreSync.token)
  assert.equal(restoreUploaded.success, true, restoreUploaded.error)
  assert.equal(restoreUploaded.uploaded, true)
  assert.equal(restoreUploaded.data.notepads[0].content.ops[0].insert, '原文\n')
  // 两个已建立基线的设备各自修改同一处时，才出现真正的冲突供选择。
  const d = await device('safe-d', await a.vault.getData())
  const dInitial = await d.manager.prepareSync()
  assert.equal(dInitial.conflicts.length, 0)
  assert.equal((await d.manager.completeSync(dInitial.token)).success, true)
  const aConcurrent = await a.vault.getData()
  aConcurrent.notepads[0].content = { ops: [{ insert: '设备甲修改\n' }] }
  const dConcurrent = await d.vault.getData()
  dConcurrent.notepads[0].content = { ops: [{ insert: '设备乙修改\n' }] }
  await a.vault.saveData(aConcurrent)
  await d.vault.saveData(dConcurrent)
  const aAuto = await a.manager.prepareSync()
  assert.equal(aAuto.conflicts.length, 0)
  assert.equal((await a.manager.completeSync(aAuto.token)).success, true)
  const dConflict = await d.manager.prepareSync()
  assert.equal(dConflict.conflicts.length, 1)
  assert.equal((await d.manager.completeSync(dConflict.token, { [dConflict.conflicts[0].key]: { choice: 'both' } })).success, true)
  const beforeFailure = await b.vault.getData()
  const failurePreview = await b.manager.prepareSync({ mode: 'import', importData: { ...seed,
    notepads: [{ id: 'disk-failure', name: '写盘失败测试', content: { ops: [{ insert: '不可丢失\n' }] } }] } })
  const saveData = b.vault.saveData
  b.vault.saveData = async () => ({ success: false, error: '模拟磁盘写入失败' })
  const failed = await b.manager.completeSync(failurePreview.token)
  assert.equal(failed.success, false)
  assert.match(failed.error, /磁盘/)
  assert(contentEqual(beforeFailure, await b.vault.getData()))
  b.vault.saveData = saveData
  const lockWrite = a.files.writeEncryptedData({ ...uploadOnlyData, notepads: [] })
  a.files.lockVault()
  assert.equal((await a.files.unlockVault('test-password')).success, true)
  assert.equal((await lockWrite).success, false)
  // 无需上传的确认也要重新校验远端，不能因复用基线跳过并发更新保护。
  const readOnlyPreview = await d.manager.prepareSync({ mode: 'pull' })
  assert.equal(readOnlyPreview.success, true, readOnlyPreview.error)
  const beforeConcurrent = await d.vault.getData()
  const beforeConcurrentBaseline = await fs.readFile(path.join(d.userDataPath, 'git_sync_baseline.json'), 'utf8')
  const oldHead = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const tree = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim()
  const newerHead = execFileSync('git', ['--git-dir', remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-p', oldHead, '-m', 'concurrent update'], { encoding: 'utf8' }).trim()
  execFileSync('git', ['--git-dir', remote, 'update-ref', 'HEAD', newerHead, oldHead])
  const concurrent = await d.manager.completeSync(readOnlyPreview.token)
  assert.equal(concurrent.success, false)
  assert.match(concurrent.error, /远端已再次更新/)
  assert(contentEqual(await d.vault.getData(), beforeConcurrent))
  assert.equal(await fs.readFile(path.join(d.userDataPath, 'git_sync_baseline.json'), 'utf8'), beforeConcurrentBaseline)
  const offlineRemote = path.join(root, 'safe-sync-offline.git')
  await fs.rename(remote, offlineRemote)
  try {
    assert.equal((await d.manager.prepareSync()).success, false, '远端不可用时不能把基线当作同步成功')
    assert(contentEqual(await d.vault.getData(), beforeConcurrent))
  } finally { await fs.rename(offlineRemote, remote) }
  // 普通 README/元数据提交不能让上传版本号重置；跨设备上传也从远端序号接续。
  const lastVersion = BigInt(execFileSync('git', ['--git-dir', remote, 'log', '-1', '--format=%s', oldHead], { encoding: 'utf8' }).match(/^v1\.0\.(\d+)_/)[1])
  const nextData = await d.vault.getData()
  nextData.notepads.push({ id: 'sequence-note', name: '版本序号', content: { ops: [{ insert: '递增验证\n' }] } })
  await d.vault.saveData(nextData)
  const nextPreview = await d.manager.prepareSync()
  assert.equal(nextPreview.success, true, nextPreview.error)
  const nextUpload = await d.manager.completeSync(nextPreview.token)
  assert.equal(nextUpload.success, true, nextUpload.error)
  assert(execFileSync('git', ['--git-dir', remote, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).startsWith(`v1.0.${lastVersion + 1n}_`))
  // 最新、本地、历史版本使用三个不同密码时，只需提供所选历史版本的密码。
  const passwordWork = path.join(root, 'password-history')
  execFileSync('git', ['clone', remote, passwordWork], { stdio: 'ignore' })
  const publishVersion = async (content, message) => {
    await fs.writeFile(path.join(passwordWork, 'safe_vault.json'), content)
    execFileSync('git', ['-C', passwordWork, 'add', '--', 'safe_vault.json'])
    execFileSync('git', ['-C', passwordWork, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', message], { stdio: 'ignore' })
    execFileSync('git', ['-C', passwordWork, 'push', 'origin', 'HEAD'], { stdio: 'ignore' })
  }
  await publishVersion(JSON.stringify(await encryptVault(seed, 'remote-password')), 'v1.0.9_2026-12-03_10-00-00')
  const cBeforeRestore = await c.vault.getData()
  assert.equal((await c.manager.restoreGitVersion(head)).needsPassword, true)
  assert.equal((await c.manager.restoreGitVersion(head, 'wrong-password')).needsPassword, true)
  assert(contentEqual(await c.vault.getData(), cBeforeRestore))
  assert.equal((await c.manager.restoreGitVersion(head, 'test-password')).success, true)
  await publishVersion('invalid encrypted vault', 'mistaken edit')
  const advancedRestore = await c.manager.prepareSync()
  assert.equal(advancedRestore.success, false)
  assert.match(advancedRestore.error, /远端在恢复后已更新/)
  // 即使最新文件损坏，仍可取回旧版本，并在确认同步后用新版本修复远端。
  const repair = await c.manager.restoreGitVersion(head, 'test-password')
  assert.equal(repair.success, true, repair.error)
  const repairPreview = await c.manager.prepareSync()
  assert.equal(repairPreview.success, true, repairPreview.error)
  const repaired = await c.manager.completeSync(repairPreview.token)
  assert.equal(repaired.success, true, repaired.error)
  assert.equal(repaired.uploaded, true)
  assert.match(execFileSync('git', ['--git-dir', remote, 'log', '-1', '--format=%s'], { encoding: 'utf8' }).trim(), /^v1\.0\.10_/)
  const remoteEnvelope = JSON.parse(execFileSync('git', ['--git-dir', remote, 'show', 'HEAD:safe_vault.json'], { encoding: 'utf8' }))
  assert.equal((await c.vault.decrypt(remoteEnvelope)).notepads[0].content.ops[0].insert, '原文\n')
  // 修改主密码后旧基线仍用旧密码加密，应完整比较，确认前不得改写任何数据。
  const baselinePath = path.join(c.userDataPath, 'git_sync_baseline.json')
  const oldBaseline = await fs.readFile(baselinePath, 'utf8')
  assert.equal((await c.files.changeMasterPassword('different-password', 'rotated-password')).success, true)
  const beforeRecovery = await c.vault.getData()
  const recovery = await c.manager.prepareSync({ password: 'different-password' })
  assert.equal(recovery.success, true, recovery.error)
  assert.equal(recovery.baselineWarning, undefined, '提供的旧密码能够解开基线时应保留共同基线')
  assert.equal(await fs.readFile(baselinePath, 'utf8'), oldBaseline)
  assert(contentEqual(await c.vault.getData(), beforeRecovery))
  const headBeforeRecovery = execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  assert.equal((await c.manager.completeSync(recovery.token)).success, true)
  assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), headBeforeRecovery)
  assert((await c.vault.decrypt(JSON.parse(await fs.readFile(baselinePath, 'utf8')))).data)
  await fs.writeFile(baselinePath, '{invalid json')
  const rebuild = await c.manager.prepareSync({ password: 'different-password' })
  assert(rebuild.baselineWarning, '真正损坏的基线仍需确认重建')
  assert.equal((await c.manager.completeSync(rebuild.token)).success, false, '不能绕过基线重建确认')
  assert.equal((await c.manager.completeSync(rebuild.token, {}, undefined, true)).success, true)
  await fs.writeFile(baselinePath, '{invalid json')
  const changedAfterCorruption = await c.vault.getData()
  changedAfterCorruption.notepads[0].content = { ops: [{ insert: '基线损坏后的本地内容\n' }] }
  await c.vault.saveData(changedAfterCorruption)
  const corruptRecovery = await c.manager.prepareSync({ password: 'different-password' })
  assert.equal(corruptRecovery.success, true, corruptRecovery.error)
  assert(corruptRecovery.baselineWarning)
  assert(corruptRecovery.conflicts.some(item => item.type === 'note'), '失去共同基线时不能自动选取相互不同的正文')
  c.manager.cancelSync()
  assert.equal(await fs.readFile(baselinePath, 'utf8'), '{invalid json', '取消重建必须保留原文件')
  assert(contentEqual(await c.vault.getData(), changedAfterCorruption))
  assert.equal(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), headBeforeRecovery)
}

async function main() {
  verifyMerge()
  if (process.argv.includes('--merge-only')) {
    console.log('数据合并验证通过')
    return
  }
  assert.throws(() => validateRemoteUrl('file:///tmp/vault'), /无效|HTTPS|SSH/)
  assert.throws(() => validateRemoteUrl('https://user:secret@example.com/vault.git'), /凭据/)
  assert.equal(validateRemoteUrl('git@example.com:user/vault.git'), 'ssh')

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'safevault-git-test-'))
  const remote = path.join(root, 'remote.git')
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' })
  const initial = path.join(root, 'initial')
  execFileSync('git', ['clone', remote, initial], { stdio: 'ignore' })
  await fs.writeFile(path.join(initial, 'README.md'), 'private repository')
  execFileSync('git', ['-C', initial, 'add', 'README.md'])
  execFileSync('git', ['-C', initial, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'initial'])
  execFileSync('git', ['-C', initial, 'push', 'origin', 'HEAD'], { stdio: 'ignore' })
  // 远端保留未经新归一化处理的旧版重复 ID，用真实加密文件验证读取兼容。
  const encrypted = await encryptVault({ schemaVersion: 3, tabs: [
    { id: 'legacy-tab-a', name: '测试', accounts: [{ id: 'shared-account', accountName: '账号甲', password: '甲' }], urls: [] },
    { id: 'legacy-tab-b', name: '其他分类', accounts: [{ id: 'shared-account', accountName: '账号乙', password: '乙' }], urls: [] },
  ], notepads: [
    { id: 'shared-note', name: '笔记甲', content: '内容甲' }, { id: 'shared-note', name: '笔记乙', content: '内容乙' },
  ] }, 'test-password')
  const storage = {
    encryptString: value => Buffer.from(`cipher:${value}`),
    decryptString: value => value.toString().slice(7),
    isEncryptionAvailable: () => true,
  }
  const manager = createGitSyncManager({
    userDataPath: path.join(root, 'app'),
    safeStorage: storage,
    allowLocalRemote: true,
  })
  try {
    await verifySafeSync(root, storage)
    const httpsManager = createGitSyncManager({ userDataPath: path.join(root, 'https-app'), safeStorage: storage })
    assert.equal((await httpsManager.saveSettings({ remoteUrl: 'https://example.com/private.git', authMode: 'https', username: 'tester', credential: 'dummy-token' })).success, true)
    assert.equal((await httpsManager.getSettings()).hasCredential, true)
    assert.equal((await httpsManager.saveSettings({ remoteUrl: 'https://example.com/private.git', authMode: 'https', username: 'tester' })).success, true)
    assert.equal((await httpsManager.saveSettings({ remoteUrl: 'https://example.com/other.git', authMode: 'https', username: 'tester' })).success, false)

    if (process.platform === 'win32') {
      const askpass = path.join(root, 'askpass.cmd')
      await fs.writeFile(askpass, '@echo off\r\n"%SAFEVAULT_ELECTRON_EXE%" "%SAFEVAULT_ASKPASS_SCRIPT%" "%~1"\r\n')
      const auth = spawnSync('git', ['-c', 'credential.helper=', 'credential', 'fill'], {
        input: 'protocol=https\nhost=example.com\n\n',
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: askpass,
          SAFEVAULT_ELECTRON_EXE: process.execPath,
          SAFEVAULT_ASKPASS_SCRIPT: path.join(__dirname, '../electron/gitAskpass.js'),
          SAFEVAULT_GIT_USERNAME: 'tester',
          SAFEVAULT_GIT_SECRET: 'dummy-token',
        },
      })
      assert.equal(auth.status, 0, auth.stderr)
      assert.match(auth.stdout, /username=tester/)
      assert.match(auth.stdout, /password=dummy-token/)
    }

    assert.equal((await manager.saveSettings({ remoteUrl: remote, authMode: 'ssh' })).success, true)
    const emptyConnection = await manager.testConnection()
    assert.equal(emptyConnection.success, true)
    assert.equal(emptyConnection.hasVault, false)
    assert.equal((await manager.push(encrypted)).success, true)
    const vaultConnection = await manager.testConnection()
    assert.equal(vaultConnection.success, true)
    assert.equal(vaultConnection.hasVault, true)
    const missingManager = createGitSyncManager({ userDataPath: path.join(root, 'missing-app'), safeStorage: storage, allowLocalRemote: true })
    assert.equal((await missingManager.saveSettings({ remoteUrl: path.join(root, 'missing.git'), authMode: 'ssh' })).success, true)
    assert.equal((await missingManager.testConnection()).success, false)
    const secondDevice = createGitSyncManager({ userDataPath: path.join(root, 'second-app'), safeStorage: storage, allowLocalRemote: true })
    assert.equal((await secondDevice.saveSettings({ remoteUrl: remote, authMode: 'ssh' })).success, true)
    assert.match((await secondDevice.push(encrypted)).error, /拉取/)
    assert.equal((await secondDevice.pull('wrong-password')).success, false)
    const secondPull = await secondDevice.pull('test-password')
    assert.equal(secondPull.success, true)
    assert.equal(secondPull.data.tabs[0].name, '测试')
    assert.equal(new Set(secondPull.data.tabs.flatMap(tab => tab.accounts).map(item => item.id)).size, 2)
    assert.equal(new Set(secondPull.data.notepads.map(item => item.id)).size, 2)
    assert.deepEqual(secondPull.data.notepads.map(item => item.content.ops[0].insert), ['内容甲\n', '内容乙\n'])
    assert.equal((await secondDevice.confirmPull(secondPull.commit)).success, true)
    assert.equal((await secondDevice.push(encrypted)).success, true)
    const pulled = await manager.pull('test-password')
    assert.equal(pulled.success, true)
    assert.equal(pulled.unchanged, true)

    const other = path.join(root, 'other')
    execFileSync('git', ['clone', remote, other], { stdio: 'ignore' })
    await fs.writeFile(path.join(other, 'safe_vault.json'), JSON.stringify(await encryptVault({ tabs: [] }, 'test-password')))
    execFileSync('git', ['-C', other, 'add', 'safe_vault.json'])
    execFileSync('git', ['-C', other, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'other'])
    execFileSync('git', ['-C', other, 'push', 'origin', 'HEAD'], { stdio: 'ignore' })
    const conflict = await manager.push(encrypted)
    assert.equal(conflict.success, false)
    assert.match(conflict.error, /拉取/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
  console.log('Git 同步验证通过')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
