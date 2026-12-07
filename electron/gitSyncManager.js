const fs = require('fs').promises
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { decryptVault, isVaultEnvelope } = require('./vaultCrypto')
const { normalizeData } = require('./dataNormalizer')
const { randomUUID } = require('crypto')
const { mergeVaultData, mergeVaultWriteData, contentEqual } = require('./vaultMerge')

const VAULT_FILE = 'safe_vault.json'

// 数据版本从远端接续递增末位；失败推送不占号，无编号历史从 v1.0.1 开始。
async function createCommitMessage(clonePath, env, head, git = runGit) {
  // 兼容已有 vN 标题，后续统一输出 v1.0.N；有三段版本时保留其主、次版本。
  const versionPattern = /^v(?:(0|[1-9]\d*)\.(0|[1-9]\d*)\.)?(0|[1-9]\d*)_/m
  let matched
  if (head) {
    let messages = await git(['-C', clonePath, 'log', '--format=%s', head], { env, maxOutputLength: 2_000_000 })
    matched = messages.match(versionPattern)
    // README 等普通提交可能位于上传记录之后，仅在缺少编号时按需补取历史元数据。
    while (!matched && await git(['-C', clonePath, 'rev-parse', '--is-shallow-repository'], { env }) === 'true') {
      await git(['-C', clonePath, 'fetch', '--deepen', '50', '--filter=blob:none', '--no-tags', 'origin'], { env })
      messages = await git(['-C', clonePath, 'log', '--format=%s', head], { env, maxOutputLength: 2_000_000 })
      matched = messages.match(versionPattern)
    }
  }
  const version = matched ? `${matched[1] || '1'}.${matched[2] || '0'}.${BigInt(matched[3]) + 1n}` : '1.0.1'
  const time = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' })
    .format(new Date()).replace(' ', '_').replaceAll(':', '-')
  return `v${version}_${time}`
}

function validateRemoteUrl(value, allowLocalRemote = false) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) throw new Error('请输入有效的仓库地址。')
  if (allowLocalRemote && path.isAbsolute(value)) return 'ssh'
  if (/^git@[^\s:@/]+:[^\s]+$/.test(value)) return 'ssh'
  let url
  try { url = new URL(value) } catch { throw new Error('仓库地址仅支持 HTTPS 或 SSH。') }
  if (!url.hostname || !url.pathname || url.pathname === '/' || url.search || url.hash) {
    throw new Error('仓库地址格式无效。')
  }
  if (url.password || (url.protocol === 'https:' && url.username)) throw new Error('不要把账户凭据写在仓库地址中。')
  if (url.protocol === 'https:') return 'https'
  if (url.protocol === 'ssh:') return 'ssh'
  throw new Error('仓库地址仅支持 HTTPS 或 SSH。')
}

// 流程通知仅包含步骤和计时，不传仓库凭据、命令参数或密码库内容。
async function runStep(label, action, onProgress, metadata = {}) {
  const id = randomUUID()
  const startedAt = Date.now()
  const report = update => {
    // 监听窗口关闭或通知失败不能改变同步事务的结果。
    try { onProgress?.({ id, label, startedAt, ...metadata, updatedAt: Date.now(), ...update }) } catch {}
  }
  report({ status: 'running' })
  try {
    const result = await action(report)
    report({ status: 'success', endedAt: Date.now(), elapsedMs: Date.now() - startedAt })
    return result
  } catch (error) {
    report({ status: 'error', endedAt: Date.now(), elapsedMs: Date.now() - startedAt, detail: '此步骤失败，请查看同步结果。' })
    throw error
  }
}

function runGit(args, { cwd, env, timeoutMs = 60_000, maxOutputLength = 100_000, onProgress } = {}) {
  const labels = { clone: '下载远端仓库', 'ls-remote': '查询远端版本', fetch: '获取 Git 历史', push: '上传加密数据',
    log: '读取 Git 提交记录', 'rev-parse': '读取 Git 版本标识', 'symbolic-ref': '确认上传分支', add: '暂存加密文件', commit: '创建新版本', checkout: '读取指定版本文件', status: '检查文件变化' }
  const command = args.find(value => Object.hasOwn(labels, value))
  return runStep(labels[command] || '执行 Git 命令', report => new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
    report({ status: 'running', pid: child.pid })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      report({ status: 'running', timedOut: true, detail: `已超过 ${timeoutMs / 1000} 秒，正在终止 Git 进程并等待退出。` })
      child.kill()
    }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += chunk.toString(); if (stdout.length > maxOutputLength) child.kill() })
    let lastProgressAt = 0
    child.stderr.on('data', chunk => {
      stderr += chunk.toString()
      if (stderr.length > 100_000) child.kill()
      // 仅提取 Git 传输进度中的数字，避免把可能带地址或令牌的原始输出发往界面。
      const matches = [...stderr.slice(-2000).matchAll(/(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Writing objects):\s*(\d+)%\s*\((\d+)\/(\d+)\)/g)]
      const latest = matches.at(-1)
      if (latest && (Date.now() - lastProgressAt >= 200 || latest[2] === '100')) {
        const phases = { 'Counting objects': '统计对象', 'Compressing objects': '压缩对象', 'Receiving objects': '下载对象', 'Resolving deltas': '处理差异', 'Writing objects': '上传对象' }
        lastProgressAt = Date.now()
        report({ status: 'running', detail: `${phases[latest[1]]} ${latest[2]}%（${latest[3]}/${latest[4]}）` })
      }
    })
    child.on('error', error => {
      clearTimeout(timer)
      reject(new Error(error.code === 'ENOENT' ? '未找到 Git，请安装 Git 并确保 git 命令在 PATH 中。' : error.message))
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout.trim())
      else {
        const message = timedOut ? 'Git 连接超时。' : (stderr.trim() || `Git 命令失败（退出码 ${code}）。`)
        reject(new Error(env?.SAFEVAULT_GIT_SECRET ? message.replaceAll(env.SAFEVAULT_GIT_SECRET, '[已隐藏]') : message))
      }
    })
  }), onProgress, { command: `git ${command || 'command'}`, timeoutMs })
}

function createGitSyncManager({ userDataPath, safeStorage, allowLocalRemote = false, vault } = {}) {
  const settingsFile = path.join(userDataPath, 'git_sync_settings.json')
  // 远端提交必须在界面完成合并、写盘后才可成为新的同步基线。
  let pendingPull = null
  const baselineFile = path.join(userDataPath, 'git_sync_baseline.json')
  const snapshotsPath = path.join(userDataPath, 'sync-snapshots')
  let pendingSync = null
  // 仅在本次等待密码期间暂存下载结果，不保存输入的密码或临时仓库。
  let pendingPasswordSync = null
  let generation = 0

  async function readSettings() {
    try { return JSON.parse(await fs.readFile(settingsFile, 'utf8')) } catch (error) {
      if (error.code === 'ENOENT') return null
      throw new Error('Git 同步配置无法读取，请检查配置文件。')
    }
  }

  function publicSettings(settings) {
    return {
      remoteUrl: settings?.remoteUrl || '',
      authMode: settings?.authMode || 'ssh',
      username: settings?.username || '',
      hasCredential: Boolean(settings?.encryptedCredential),
    }
  }

  async function writeSettings(settings) {
    await fs.mkdir(userDataPath, { recursive: true })
    const temporaryFile = `${settingsFile}.tmp`
    await fs.writeFile(temporaryFile, JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 })
    await fs.rename(temporaryFile, settingsFile)
  }

  async function getSettings() {
    try { return { success: true, ...publicSettings(await readSettings()) } }
    catch (error) { return { success: false, error: error.message } }
  }

  async function saveSettings(input) {
    try {
      const authMode = validateRemoteUrl(input?.remoteUrl, allowLocalRemote)
      if (input.authMode !== authMode) throw new Error('认证方式与仓库地址不匹配。')
      const username = authMode === 'https' ? String(input.username || '').trim() : ''
      if (authMode === 'https' && !username) throw new Error('HTTPS 连接需要填写用户名。')
      const previous = await readSettings()
      const sameRemote = previous?.remoteUrl === input.remoteUrl && previous?.authMode === authMode && previous?.username === username
      let encryptedCredential = sameRemote ? previous.encryptedCredential : undefined
      if (input.credential) {
        if (authMode !== 'https') throw new Error('SSH 模式不需要填写访问令牌。')
        if (!safeStorage?.isEncryptionAvailable()) throw new Error('系统安全存储不可用，无法保存访问令牌。')
        encryptedCredential = safeStorage.encryptString(String(input.credential)).toString('base64')
      }
      if (authMode === 'https' && !encryptedCredential) throw new Error('请输入 HTTPS 访问令牌。')
      const settings = {
        remoteUrl: input.remoteUrl,
        authMode,
        username,
        encryptedCredential,
        lastCommit: sameRemote ? previous.lastCommit : null,
      }
      await writeSettings(settings)
      pendingPull = null
      cancelSync()
      return { success: true, ...publicSettings(settings) }
    } catch (error) { return { success: false, error: error.message } }
  }

  async function withClone(action, { reuseBaseline = false, headOnly = false, historyDepth = 1, metadataOnly = false, onProgress, password } = {}) {
    const git = (args, options = {}) => {
      const index = args.findIndex(value => ['clone', 'fetch', 'push'].includes(value))
      const commandArgs = onProgress && index >= 0 ? [...args.slice(0, index + 1), '--progress', ...args.slice(index + 1)] : args
      return runGit(commandArgs, { ...options, onProgress })
    }
    const settings = await runStep('读取同步配置', readSettings, onProgress)
    if (!settings) throw new Error('请先配置 Git 仓库。')
    const authMode = validateRemoteUrl(settings.remoteUrl, allowLocalRemote)
    if (settings.authMode !== authMode) throw new Error('Git 仓库配置无效。')
    const workRoot = await runStep('准备临时工作目录', () => fs.mkdtemp(path.join(os.tmpdir(), 'safevault-sync-')), onProgress)
    const clonePath = path.join(workRoot, 'repository')
    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'Never',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '',
    }
    try {
      if (authMode === 'https') {
        // 凭据只放在短生命周期子进程环境中，askpass 脚本文件本身不包含用户名或令牌。
        if (!settings.encryptedCredential || !safeStorage?.isEncryptionAvailable()) throw new Error('HTTPS 凭据不可用，请重新保存访问令牌。')
        env.SAFEVAULT_GIT_USERNAME = settings.username
        env.SAFEVAULT_GIT_SECRET = safeStorage.decryptString(Buffer.from(settings.encryptedCredential, 'base64'))
        env.SAFEVAULT_ELECTRON_EXE = process.execPath
        env.SAFEVAULT_ASKPASS_SCRIPT = path.join(__dirname, 'gitAskpass.js')
        env.ELECTRON_RUN_AS_NODE = '1'
        env.GIT_ASKPASS = path.join(workRoot, 'askpass.cmd')
        await fs.writeFile(env.GIT_ASKPASS, '@echo off\r\n"%SAFEVAULT_ELECTRON_EXE%" "%SAFEVAULT_ASKPASS_SCRIPT%" "%~1"\r\n', 'utf8')
      } else {
        // SSH 使用本机已配置的密钥和 ssh-agent；禁止弹出无法由应用接管的交互提示。
        env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'
      }
      const base = reuseBaseline ? await runStep('读取加密同步基线', () => readBaseline(settings.remoteUrl, password), onProgress) : null
      let head = null
      let needsClone = !headOnly
      if (headOnly || base) {
        // 只查询远端版本；与已验证的加密基线一致时，不重复下载整个密码库。
        const refs = await git(['ls-remote', '--', settings.remoteUrl, 'HEAD'], { env })
        head = refs.match(/^([a-f0-9]{40,64})\s+HEAD$/m)?.[1] || null
        needsClone = !headOnly && (!head || base?.commit !== head)
      }
      if (needsClone) {
        // 版本变化或没有基线时仅下载最新提交，继续沿用原有合并与覆盖保护。
        const cloneOptions = metadataOnly ? ['--filter=blob:none', '--no-checkout'] : []
        await git(['-c', 'credential.helper=', 'clone', '--depth', String(historyDepth), '--single-branch', '--no-tags', ...cloneOptions, '--', settings.remoteUrl, clonePath], { env })
        head = await git(['-C', clonePath, 'rev-parse', '--verify', 'HEAD'], { env }).catch(() => null)
      }
      const result = await action({ settings, clonePath: needsClone ? clonePath : null, env, head, base, git })
      return result
    } finally {
      await runStep('清理临时工作目录', () => fs.rm(workRoot, { recursive: true, force: true }), onProgress)
    }
  }

  async function testConnection() {
    try {
      return await withClone(async ({ clonePath }) => {
        const hasVault = await fs.lstat(path.join(clonePath, VAULT_FILE))
          .then(stat => stat.isFile())
          .catch(error => {
            if (error.code === 'ENOENT') return false
            throw error
          })
        return { success: true, hasVault }
      })
    } catch (error) { return { success: false, error: error.message } }
  }

  async function pull(password) {
    try {
      pendingPull = null
      return await withClone(async ({ settings, clonePath, head }) => {
        if (!head) throw new Error('远端仓库还没有密码库，请先在有数据的设备上推送。')
        if (settings.lastCommit === head) return { success: true, unchanged: true }
        const vaultPath = path.join(clonePath, VAULT_FILE)
        const stat = await fs.lstat(vaultPath)
        if (!stat.isFile()) throw new Error('远端密码库文件无效。')
        const envelope = JSON.parse(await fs.readFile(vaultPath, 'utf8'))
        if (!isVaultEnvelope(envelope)) throw new Error('远端文件不是 SafeVault 加密密码库。')
        const data = normalizeData(await decryptSyncData(envelope, password))
        // UI 合并并保存成功后才确认同步版本，避免导入失败却允许覆盖远端。
        pendingPull = { commit: head, remoteUrl: settings.remoteUrl }
        return { success: true, data, commit: head }
      })
    } catch (error) { return { success: false, error: error.message, needsPassword: Boolean(error.needsPassword) } }
  }

  async function confirmPull(commit) {
    try {
      if (typeof commit !== 'string' || !/^[a-f0-9]{40,64}$/.test(commit)) throw new Error('远端版本无效。')
      const settings = await readSettings()
      if (!settings) throw new Error('请先配置 Git 仓库。')
      if (pendingPull?.commit !== commit || pendingPull.remoteUrl !== settings.remoteUrl) throw new Error('没有待确认的 Git 导入。')
      await writeSettings({ ...settings, lastCommit: commit })
      pendingPull = null
      return { success: true }
    } catch (error) { return { success: false, error: error.message } }
  }

  async function push(envelope) {
    try {
      if (!isVaultEnvelope(envelope)) throw new Error('本地密码库不是有效的加密文件。')
      return await withClone(async ({ settings, clonePath, env, head }) => {
        // 加密 JSON 不做 Git 文本合并；只允许从已确认的远端版本继续提交。
        const remoteVaultPath = path.join(clonePath, VAULT_FILE)
        const remoteVaultExists = await fs.lstat(remoteVaultPath).then(stat => {
          if (!stat.isFile()) throw new Error('远端密码库文件无效。')
          return true
        }).catch(error => {
          if (error.code === 'ENOENT') return false
          throw error
        })
        if (remoteVaultExists && settings.lastCommit !== head) {
          throw new Error('远端密码库已有更新，请先拉取并导入，再重新推送。')
        }
        if (!remoteVaultExists && settings.lastCommit) {
          throw new Error('远端密码库已被删除或仓库已更换，请检查仓库后重新配置。')
        }
        const branch = await runGit(['-C', clonePath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { env })
        if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)) throw new Error('远端分支名称无效。')
        await fs.writeFile(path.join(clonePath, VAULT_FILE), JSON.stringify(envelope, null, 2), 'utf8')
        await runGit(['-C', clonePath, 'add', '--', VAULT_FILE], { env })
        const changes = await runGit(['-C', clonePath, 'status', '--porcelain', '--', VAULT_FILE], { env })
        if (changes) {
          await runGit(['-C', clonePath, '-c', 'user.name=SafeVault', '-c', 'user.email=safevault@local.invalid', '-c', 'core.hooksPath=NUL', 'commit', '-m', await createCommitMessage(clonePath, env, head), '--', VAULT_FILE], { env })
          await runGit(['-C', clonePath, 'push', 'origin', `HEAD:refs/heads/${branch}`], { env })
        }
        const commit = await runGit(['-C', clonePath, 'rev-parse', 'HEAD'], { env })
        await writeSettings({ ...settings, lastCommit: commit })
        return { success: true, unchanged: !changes }
      })
    } catch (error) { return { success: false, error: error.message } }
  }

  async function writeEncryptedFile(file, data) {
    const envelope = await vault.encrypt(data)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(`${file}.tmp`, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 })
    // 回读验证后替换，快照或基线落盘失败不能继续写入用户数据。
    const verified = await vault.decrypt(JSON.parse(await fs.readFile(`${file}.tmp`, 'utf8')))
    if (!contentEqual(verified, data)) throw new Error('同步备份回读验证失败。')
    await fs.rename(`${file}.tmp`, file)
  }

  // PIN 与密码都是解密凭据：先尝试已解锁的本机会话，再尝试本次输入，命中任意一种即可。
  async function decryptSyncData(envelope, password, label = '远端密码库') {
    if (vault?.decrypt) {
      try { return await vault.decrypt(envelope) } catch {}
    }
    if (typeof password === 'string' && password.length > 0) {
      try { return await decryptVault(envelope, password) } catch {}
    }
    const error = new Error(password
      ? `密码或 PIN 错误，无法解密${label}，请检查后重试；文件损坏也可能导致解密失败。`
      : `${label}无法用本地 PIN / 密码解密，请输入该文件使用的密码或 PIN。`)
    error.needsPassword = true
    throw error
  }

  async function readBaseline(remoteUrl, password) {
    let raw
    try {
      raw = await fs.readFile(baselineFile, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw new Error(`同步基线读取失败，已停止同步：${error.message}`)
    }
    try {
      const data = await decryptSyncData(JSON.parse(raw), password, '同步基线')
      if (!data || typeof data !== 'object' || !data.data) throw new Error('同步基线格式无效。')
      return data.remoteUrl === remoteUrl ? data : null
    } catch {
      // 主密码变更或基线损坏时不再信任缓存，也不删除原文件；完整比较后必须单独确认重建。
      return { unavailable: true }
    }
  }

  async function snapshot(data, reason) {
    const id = `${Date.now()}-${randomUUID()}.json`
    await writeEncryptedFile(path.join(snapshotsPath, id), { data, reason, createdAt: new Date().toISOString() })
    return id
  }

  function cancelSync() {
    generation++
    pendingSync = null
    pendingPasswordSync = null
    pendingPull = null
    return { success: true }
  }

  // 准备阶段只读取和计算，不写本地数据、不推进基线，取消冲突处理不会改变数据。
  async function prepareSync({ mode = 'sync', password, importData, onProgress } = {}) {
    const retry = password && pendingPasswordSync?.mode === mode && pendingPasswordSync.generation === generation ? pendingPasswordSync : null
    const ticket = ++generation
    pendingSync = null
    pendingPasswordSync = null
    let local
    let state
    try {
      if (!vault || !['sync', 'pull', 'push', 'import'].includes(mode)) throw new Error('同步方式无效。')
      local = await runStep('读取本地数据', async () => structuredClone(await vault.getData()), onProgress)
      if (mode === 'import') {
        if (!importData) throw new Error('没有可导入的数据。')
        state = { remote: { ...normalizeData(importData), syncTombstones: [] }, base: null, head: null }
      } else {
        if (retry) {
          // 密码重试只解密同一份密文；本地或仓库配置变化后必须重新发起同步。
          const settings = await readSettings()
          if (settings?.remoteUrl !== retry.state.remoteUrl || !contentEqual(local, retry.local)) throw new Error('本地数据或同步配置已变化，请重新同步。')
          state = retry.state
          if (state.baselineWarning) {
            // 本次输入也可能解开旧基线；恢复可用基线无需再次访问远端。
            const baseline = await runStep('读取加密同步基线', () => readBaseline(state.remoteUrl, password), onProgress)
            state = { ...state, base: baseline?.unavailable ? null : baseline,
              baselineWarning: baseline?.unavailable ? state.baselineWarning : undefined }
          }
        } else state = await withClone(async ({ settings, clonePath, head, base: cachedBase }) => {
          const baseline = cachedBase || await runStep('读取加密同步基线', () => readBaseline(settings.remoteUrl, password), onProgress)
          const base = baseline?.unavailable ? null : baseline
          const baselineWarning = baseline?.unavailable
            ? '本机同步基线无法解密或已损坏，可能使用了旧主密码。已重新下载远端并完整比较；缺少共同基线的差异需要逐项确认。确认前不会改写本地数据、远端数据或原基线。'
            : undefined
          if (mode !== 'pull' && base?.restorePending && base.commit !== head) {
            throw new Error('远端在恢复后已更新，请重新选择 Git 版本恢复并检查后再上传。')
          }
          // 基线来自上次成功同步的远端版本；本地未上传修改仍交给三方合并处理。
          if (!clonePath) return { remote: normalizeData(base.data), base, head, remoteUrl: settings.remoteUrl }
          let envelope
          try {
            const file = path.join(clonePath, VAULT_FILE)
            if (!(await fs.lstat(file)).isFile()) throw new Error('远端密码库文件无效。')
            envelope = JSON.parse(await fs.readFile(file, 'utf8'))
          } catch (error) {
            if (error.code !== 'ENOENT') throw error
            if (base) throw new Error('远端密码库已被删除，请核对仓库后再同步。')
          }
          return { envelope, remote: null, base, head, remoteUrl: settings.remoteUrl, baselineWarning }
        }, { reuseBaseline: mode !== 'pull', onProgress, password })
        if (mode !== 'pull' && state.base?.restorePending && state.base.commit !== state.head) {
          throw new Error('远端在恢复后已更新，请重新选择 Git 版本恢复并检查后再上传。')
        }
        if (state.envelope) state.remote = await runStep('解密远端数据', async () => {
          if (!isVaultEnvelope(state.envelope)) throw new Error('远端不是有效的加密密码库。')
          return normalizeData(await decryptSyncData(state.envelope, password))
        }, onProgress)
        if (mode === 'pull' && !state.remote) throw new Error('远端还没有密码库，请先上传。')
        if (mode === 'push' && state.remote && state.base?.commit !== state.head) throw new Error('远端版本尚未合并，请使用“立即同步”。')
      }
      if (ticket !== generation) throw new Error('同步已取消或密码库已锁定。')
      if (!contentEqual(local, await vault.getData())) throw new Error('本地数据已变化，请重新同步。')
      const remote = state.remote || { tabs: [], notepads: [] }
      // 指定历史版本恢复属于主动替换，远端未再变化时按恢复后的本地数据生成新版本。
      const result = await runStep('比较本地与远端差异', () => state.base?.restorePending && mode !== 'pull' ? mergeVaultData(local, local, local)
        : mode === 'push' ? mergeVaultWriteData(local, remote, state.base?.data) : mergeVaultData(local, remote, state.base?.data), onProgress)
      const token = randomUUID()
      // 解密成功后不再保留重试密文；完成阶段仍会检查远端提交，防止等待期间的新版本被覆盖。
      delete state.envelope
      pendingSync = { ...state, local, mode, token, generation: ticket, remote }
      return { success: true, token, conflicts: result.conflicts, stats: result.stats, baselineWarning: state.baselineWarning }
    } catch (error) {
      if (ticket !== generation) return { success: false, error: '同步已取消或密码库已锁定。' }
      if (error.needsPassword && state?.envelope) pendingPasswordSync = { mode, local, state, generation: ticket }
      return { success: false, error: error.message, needsPassword: Boolean(error.needsPassword) }
    }
  }

  async function completeSync(token, resolutions = {}, onProgress, confirmBaseline = false) {
    const pending = pendingSync
    try {
      if (!pending || pending.token !== token || pending.generation !== generation) throw new Error('同步已取消或过期，请重新同步。')
      if (pending.baselineWarning && confirmBaseline !== true) return { success: false, error: '请先确认完整比较结果，再重建同步基线。' }
      if (!contentEqual(await vault.getData(), pending.local)) throw new Error('本地数据已变化，已停止覆盖，请重新同步。')
      const result = pending.base?.restorePending && pending.mode !== 'pull' ? mergeVaultData(pending.local, pending.local, pending.local)
        : pending.mode === 'push' ? mergeVaultWriteData(pending.local, pending.remote, pending.base?.data)
        : mergeVaultData(pending.local, pending.remote, pending.base?.data, resolutions)
      if (result.conflicts.length) return { success: false, error: '请先处理所有冲突。', conflicts: result.conflicts }
      const merged = normalizeData(result.data)
      const saveLocal = async () => {
        if (pending.generation !== generation) throw new Error('同步已取消或密码库已锁定。')
        if (!contentEqual(merged, pending.local)) {
          await runStep('创建并验证加密备份', () => snapshot(pending.local, pending.mode === 'import' ? '文件导入前' : 'Git 同步前'), onProgress)
          if (pending.generation !== generation) throw new Error('同步已取消或密码库已锁定。')
          if (!contentEqual(await vault.getData(), pending.local)) throw new Error('本地数据已变化，已停止覆盖。')
          await runStep('保存本地合并结果', async () => {
            const saved = await vault.saveData(merged)
            if (!saved.success) throw new Error(saved.error || '本地数据保存失败。')
          }, onProgress)
        }
      }
      let uploaded = false
      // 无需上传时只复核远端版本，仍在校验通过后才备份和保存本地数据。
      const needsUpload = pending.mode !== 'pull' && (pending.base?.restorePending || !contentEqual(syncContent(merged), syncContent(pending.remote)))
      if (pending.mode === 'import') await saveLocal()
      else await withClone(async ({ settings, clonePath, env, head, git }) => {
        if (settings.remoteUrl !== pending.remoteUrl || head !== pending.head) {
          throw new Error('远端已再次更新，请重新同步；本次未覆盖本地或远端数据。')
        }
        await saveLocal()
        let commit = head
        if (needsUpload) {
          const envelope = await runStep('加密待上传数据', () => vault.encrypt(merged), onProgress)
          const branch = await git(['-C', clonePath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { env })
          if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)) throw new Error('远端分支名称无效。')
          await fs.writeFile(path.join(clonePath, VAULT_FILE), JSON.stringify(envelope, null, 2), 'utf8')
          await git(['-C', clonePath, 'add', '--', VAULT_FILE], { env })
          await git(['-C', clonePath, '-c', 'user.name=SafeVault', '-c', 'user.email=safevault@local.invalid', '-c', 'core.hooksPath=NUL', 'commit', '-m', await createCommitMessage(clonePath, env, head, git), '--', VAULT_FILE], { env })
          // 普通 push 会拒绝并发产生的非快进提交；失败时保留已合并的本地数据和旧基线。
          if (pending.generation !== generation) throw new Error('同步已取消或密码库已锁定，未开始上传。')
          await git(['-C', clonePath, 'push', 'origin', `HEAD:refs/heads/${branch}`], { env })
          commit = await git(['-C', clonePath, 'rev-parse', 'HEAD'], { env })
          uploaded = true
        }
        if (pending.generation !== generation) throw new Error('密码库已锁定，请解锁后重新检查同步状态。')
        await runStep('更新同步基线', async () => {
          await writeEncryptedFile(baselineFile, { remoteUrl: settings.remoteUrl, commit,
            data: pending.mode === 'pull' ? pending.remote : merged })
          await writeSettings({ ...settings, lastCommit: commit, lastSyncAt: new Date().toISOString() })
        }, onProgress)
      }, { headOnly: !needsUpload, onProgress })
      pendingSync = null
      return { success: true, data: merged, stats: result.stats, uploaded, mode: pending.mode }
    } catch (error) {
      pendingSync = null
      // 上传或基线保存失败后，把真正已落盘的数据返还界面，避免旧快照再次自动保存。
      let data
      try { data = await vault.getData() } catch {}
      return { success: false, error: error.message, data }
    }
  }

  // 当前页签和主题留在本机；修改时间和加密随机数不能造成重复上传。
  function syncContent(data) {
    const { theme, activeNotepadId, ...content } = data
    const strip = value => {
      if (Array.isArray(value)) return value.map(strip)
      if (!value || typeof value !== 'object') return value
      return Object.fromEntries(Object.entries(value).filter(([key]) => !['createdAt', 'updatedAt', 'deletedAt'].includes(key)).map(([key, item]) => [key, strip(item)]))
    }
    return strip(content)
  }

  async function listSnapshots() {
    try {
      const files = await fs.readdir(snapshotsPath).catch(error => { if (error.code === 'ENOENT') return []; throw error })
      return { success: true, snapshots: files.filter(id => /^\d+-[a-f0-9-]+\.json$/.test(id)).sort().reverse().map(id => ({ id, createdAt: new Date(Number(id.split('-')[0])).toISOString() })) }
    } catch (error) { return { success: false, error: error.message } }
  }

  async function listGitVersions(depth = 50) {
    try {
      if (!Number.isInteger(depth) || depth < 1 || depth > 2000) throw new Error('历史版本查询范围无效。')
      return await withClone(async ({ clonePath, env, head }) => {
        if (!head) return { success: true, versions: [], hasMore: false, depth }
        // 列表仅读提交元数据；旧版提交标题也保留，按完整提交号恢复，不依赖标题格式。
        const history = await runGit(['-C', clonePath, 'log', `--max-count=${depth + 1}`, '--format=%H%x09%cI%x09%s', '--', VAULT_FILE], { env, maxOutputLength: 2_000_000 })
        const versions = history ? history.split('\n').map(line => {
          const [commit, createdAt, ...message] = line.split('\t')
          return { commit, createdAt, message: message.join('\t') }
        }) : []
        const shallow = await runGit(['-C', clonePath, 'rev-parse', '--is-shallow-repository'], { env })
        return { success: true, versions: versions.slice(0, depth), hasMore: (versions.length > depth || shallow === 'true') && depth < 2000, depth }
      }, { historyDepth: depth + 1, metadataOnly: true })
    } catch (error) { return { success: false, error: error.message } }
  }

  async function restoreGitVersion(commit, password) {
    const ticket = generation
    let saved = false
    try {
      if (typeof commit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new Error('请输入完整的 Git 提交号。')
      const current = structuredClone(await vault.getData())
      return await withClone(async ({ settings, clonePath, env, head }) => {
        if (!head) throw new Error('远端仓库还没有可恢复的版本。')
        const readVersion = async () => {
          const file = path.join(clonePath, VAULT_FILE)
          if (!(await fs.lstat(file)).isFile()) throw new Error('所选版本的密码库文件无效。')
          const envelope = JSON.parse(await fs.readFile(file, 'utf8'))
          if (!isVaultEnvelope(envelope)) throw new Error('所选版本不是有效的加密密码库。')
          return normalizeData(await decryptSyncData(envelope, password, '所选历史版本'))
        }
        if (commit !== head) {
          // 只取所选提交并检出加密文件，恢复旧版本不会重置分支或强推远端。
          await runGit(['-C', clonePath, 'fetch', '--depth', '1', '--no-tags', 'origin', commit], { env })
          const fetched = await runGit(['-C', clonePath, 'rev-parse', 'FETCH_HEAD'], { env })
          if (fetched !== commit) throw new Error('Git 返回的版本与所选提交不一致。')
          await runGit(['-C', clonePath, 'checkout', commit, '--', VAULT_FILE], { env })
        }
        const restored = await readVersion()
        if (ticket !== generation) throw new Error('恢复已取消或密码库已锁定。')
        await snapshot(current, `恢复 Git 版本 ${commit.slice(0, 12)} 前`)
        if (ticket !== generation) throw new Error('恢复已取消或密码库已锁定。')
        if (!contentEqual(current, await vault.getData())) throw new Error('本地数据已变化，已停止恢复。')
        const result = await vault.saveData(restored)
        if (!result.success) throw new Error(result.error || '恢复数据保存失败。')
        saved = true
        if (ticket !== generation) throw new Error('密码库已锁定，请解锁后检查恢复结果。')
        // 标记主动恢复及当时的远端版本；无需解密已损坏或使用其他密码的最新文件。
        await writeEncryptedFile(baselineFile, { remoteUrl: settings.remoteUrl, commit: head, data: restored, restorePending: true })
        cancelSync()
        return { success: true, data: result.data, commit }
      })
    } catch (error) {
      let data
      if (saved) { try { data = await vault.getData() } catch {} }
      return { success: false, error: error.message, needsPassword: Boolean(error.needsPassword), data }
    }
  }

  async function restoreSnapshot(id) {
    const ticket = generation
    try {
      if (typeof id !== 'string' || !/^\d+-[a-f0-9-]+\.json$/.test(id)) throw new Error('备份编号无效。')
      const previous = await vault.decrypt(JSON.parse(await fs.readFile(path.join(snapshotsPath, id), 'utf8')))
      const current = await vault.getData()
      await snapshot(current, '恢复备份前')
      if (ticket !== generation) throw new Error('恢复已取消或密码库已锁定。')
      if (!contentEqual(current, await vault.getData())) throw new Error('本地数据已变化，已停止恢复。')
      const restored = normalizeData(previous.data)
      const result = await vault.saveData(restored)
      if (!result.success) throw new Error(result.error)
      cancelSync()
      return { success: true, data: result.data }
    } catch (error) { return { success: false, error: error.message } }
  }

  return { getSettings, saveSettings, testConnection, pull, confirmPull, push,
    prepareSync, completeSync, cancelSync, listSnapshots, restoreSnapshot, listGitVersions, restoreGitVersion, backupData: snapshot }
}

module.exports = { createGitSyncManager, validateRemoteUrl }
