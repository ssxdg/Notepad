const assert = require('assert')
const fs = require('fs').promises
const os = require('os')
const path = require('path')
const { createFileManager } = require('../electron/fileManager')
const { encryptVault, decryptVault, isVaultEnvelope } = require('../electron/vaultCrypto')

const PASSWORD = 'migration-master-password'

function createLegacyData(secret = 'Legacy-Secret-123') {
  return {
    schemaVersion: 2,
    theme: 'secure',
    tabs: [{
      id: 'legacy-tab',
      name: 'Legacy',
      accounts: [{
        id: 'legacy-account',
        accountName: 'Legacy Account',
        username: 'legacy-user',
        password: secret,
        loginUrl: 'https://login.example.com/sign-in',
      }],
      urls: [],
    }],
    notepads: [{ id: 'legacy-note', name: 'Legacy Note', content: 'hello', createdAt: '', updatedAt: '' }],
    activeNotepadId: 'legacy-note',
  }
}

async function withTempVault(run) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'safe-vault-migration-'))
  const dataFile = path.join(directory, 'safe_vault.json')
  try {
    await run({ directory, dataFile })
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

async function verifyFirstInstall() {
  await withTempVault(async ({ dataFile }) => {
    const manager = createFileManager({ dataFile })
    assert.deepStrictEqual(await manager.inspectVault(), { state: 'missing' })

    const created = await manager.createVault(PASSWORD)
    assert.strictEqual(created.success, true)
    assert.strictEqual(created.data.schemaVersion, 3)
    assert.strictEqual(Array.isArray(created.data.tabs), true)

    const raw = await fs.readFile(dataFile, 'utf8')
    const envelope = JSON.parse(raw)
    assert.strictEqual(isVaultEnvelope(envelope), true)
    assert.strictEqual(raw.includes(PASSWORD), false)

    manager.lockVault()
    const lockedWrite = await manager.writeEncryptedData(created.data)
    assert.strictEqual(lockedWrite.success, false)
    assert.match(lockedWrite.error, /密码库尚未解锁/)
  })
}

async function verifyPlaintextMigration() {
  await withTempVault(async ({ dataFile }) => {
    const legacyData = createLegacyData()
    const original = JSON.stringify(legacyData, null, 2)
    await fs.writeFile(dataFile, original, 'utf8')

    const manager = createFileManager({ dataFile })
    assert.deepStrictEqual(await manager.inspectVault(), { state: 'plaintext', schemaVersion: 2 })

    const migrated = await manager.migratePlaintextVault(PASSWORD)
    assert.strictEqual(migrated.success, true)
    assert.strictEqual(migrated.data.schemaVersion, 3)
    assert.strictEqual(migrated.data.tabs[0].accounts[0].loginTargets[0].origin, 'https://login.example.com')

    const encryptedRaw = await fs.readFile(dataFile, 'utf8')
    const envelope = JSON.parse(encryptedRaw)
    assert.strictEqual(isVaultEnvelope(envelope), true)
    assert.strictEqual(encryptedRaw.includes('Legacy-Secret-123'), false)
    const decrypted = await decryptVault(envelope, PASSWORD)
    assert.strictEqual(decrypted.schemaVersion, 3)
    assert.strictEqual(decrypted.tabs[0].accounts[0].password, 'Legacy-Secret-123')
    await assert.rejects(
      () => fs.readFile(`${dataFile}.pre-encryption-backup`, 'utf8'),
      error => error.code === 'ENOENT',
    )
  })
}

async function verifyEncryptedUnlockFailures() {
  await withTempVault(async ({ dataFile }) => {
    const envelope = await encryptVault(createLegacyData('Encrypted-Secret-456'), PASSWORD)
    await fs.writeFile(dataFile, JSON.stringify(envelope, null, 2), 'utf8')

    const manager = createFileManager({ dataFile })
    const inspected = await manager.inspectVault()
    assert.strictEqual(inspected.state, 'locked')
    assert.strictEqual(isVaultEnvelope(inspected.envelope), true)

    const wrongPassword = await manager.unlockVault('wrong-password')
    assert.strictEqual(wrongPassword.success, false)
    assert.match(wrongPassword.error, /密码库损坏或主密码错误/)

    const unlocked = await manager.unlockVault(PASSWORD)
    assert.strictEqual(unlocked.success, true)
    assert.strictEqual(unlocked.data.schemaVersion, 3)
    assert.strictEqual(unlocked.data.tabs[0].accounts[0].password, 'Encrypted-Secret-456')

    const tamperedBytes = Buffer.from(envelope.ciphertext, 'base64')
    tamperedBytes[0] ^= 0xff
    envelope.ciphertext = tamperedBytes.toString('base64')
    await fs.writeFile(dataFile, JSON.stringify(envelope, null, 2), 'utf8')

    const tamperedManager = createFileManager({ dataFile })
    assert.strictEqual((await tamperedManager.inspectVault()).state, 'locked')
    const tampered = await tamperedManager.unlockVault(PASSWORD)
    assert.strictEqual(tampered.success, false)
    assert.match(tampered.error, /密码库损坏或主密码错误/)
  })
}

async function verifyCorruptFilesAreWriteProtected() {
  await withTempVault(async ({ dataFile }) => {
    const invalidJson = '{"schemaVersion": 2, invalid'
    await fs.writeFile(dataFile, invalidJson, 'utf8')

    const manager = createFileManager({ dataFile })
    const inspected = await manager.inspectVault()
    assert.strictEqual(inspected.state, 'corrupt')
    assert.match(inspected.error, /无法解析/)

    const writeResult = await manager.writeEncryptedData(createLegacyData())
    assert.strictEqual(writeResult.success, false)
    assert.strictEqual(await fs.readFile(dataFile, 'utf8'), invalidJson)
  })

  await withTempVault(async ({ dataFile }) => {
    const envelope = await encryptVault(createLegacyData(), PASSWORD)
    await fs.writeFile(dataFile, JSON.stringify(envelope), 'utf8')
    const manager = createFileManager({ dataFile })
    assert.strictEqual((await manager.unlockVault(PASSWORD)).success, true)

    const corruptAfterUnlock = '{broken-after-unlock'
    await fs.writeFile(dataFile, corruptAfterUnlock, 'utf8')
    const writeResult = await manager.writeEncryptedData(createLegacyData('New-Secret'))
    assert.strictEqual(writeResult.success, false)
    assert.match(writeResult.error, /损坏/)
    assert.strictEqual(await fs.readFile(dataFile, 'utf8'), corruptAfterUnlock)
  })
}

async function verifyMigrationWriteFailurePreservesSource() {
  await withTempVault(async ({ dataFile }) => {
    const original = JSON.stringify(createLegacyData(), null, 2)
    await fs.writeFile(dataFile, original, 'utf8')
    const failingFs = {
      ...fs,
      rename: async () => {
        throw new Error('simulated rename failure')
      },
    }
    const manager = createFileManager({ dataFile, fsApi: failingFs })

    const result = await manager.migratePlaintextVault(PASSWORD)
    assert.strictEqual(result.success, false)
    assert.match(result.error, /simulated rename failure/)
    assert.strictEqual(await fs.readFile(dataFile, 'utf8'), original)
    assert.strictEqual(await fs.readFile(`${dataFile}.pre-encryption-backup`, 'utf8'), original)

    const temporaryEnvelope = JSON.parse(await fs.readFile(`${dataFile}.tmp`, 'utf8'))
    assert.strictEqual(isVaultEnvelope(temporaryEnvelope), true)
  })
}

async function verifyTemporaryFileRecoveryBoundary() {
  await withTempVault(async ({ dataFile }) => {
    await fs.writeFile(`${dataFile}.tmp`, '{unfinished', 'utf8')
    const manager = createFileManager({ dataFile })
    const inspected = await manager.inspectVault()
    assert.strictEqual(inspected.state, 'corrupt')
    assert.match(inspected.error, /临时文件/)
  })

  await withTempVault(async ({ dataFile }) => {
    const original = JSON.stringify(createLegacyData())
    await fs.writeFile(dataFile, original, 'utf8')
    await fs.writeFile(`${dataFile}.tmp`, '{stale', 'utf8')
    const manager = createFileManager({ dataFile })
    assert.deepStrictEqual(await manager.inspectVault(), { state: 'plaintext', schemaVersion: 2 })
    assert.strictEqual(await fs.readFile(dataFile, 'utf8'), original)
  })
}

async function verifyEncryptedBackupAndDangerousPlaintextExport() {
  await withTempVault(async ({ directory, dataFile }) => {
    const encryptedBackup = path.join(directory, 'backup.safevault.json')
    const plaintextBackup = path.join(directory, 'dangerous-plaintext.json')
    let savePath = encryptedBackup
    let openPath = encryptedBackup
    const dialogApi = {
      showSaveDialog: async () => ({ canceled: false, filePath: savePath }),
      showOpenDialog: async () => ({ canceled: false, filePaths: [openPath] }),
    }
    const manager = createFileManager({ dataFile, dialogApi })
    const created = await manager.createVault(PASSWORD)
    created.data.tabs[0].accounts.push({
      id: 'backup-account',
      accountName: 'Backup Account',
      username: 'backup-user',
      password: 'Backup-Secret-789',
      loginTargets: [],
    })
    assert.strictEqual((await manager.writeEncryptedData(created.data)).success, true)

    assert.strictEqual((await manager.exportEncryptedVault(null)).success, true)
    const backupRaw = await fs.readFile(encryptedBackup, 'utf8')
    assert.strictEqual(isVaultEnvelope(JSON.parse(backupRaw)), true)
    assert.strictEqual(backupRaw.includes('Backup-Secret-789'), false)

    const wrongImport = await manager.importEncryptedVault(null, 'wrong-password')
    assert.strictEqual(wrongImport.success, false)
    assert.match(wrongImport.error, /密码库损坏或主密码错误/)
    const imported = await manager.importEncryptedVault(null, PASSWORD)
    assert.strictEqual(imported.success, true)
    assert.strictEqual(imported.data.tabs[0].accounts[0].password, 'Backup-Secret-789')

    savePath = plaintextBackup
    const wrongPlaintext = await manager.exportPlaintextVault(null, 'wrong-password')
    assert.strictEqual(wrongPlaintext.success, false)
    await assert.rejects(() => fs.readFile(plaintextBackup, 'utf8'), error => error.code === 'ENOENT')
    assert.strictEqual((await manager.exportPlaintextVault(null, PASSWORD)).success, true)
    const plaintextRaw = await fs.readFile(plaintextBackup, 'utf8')
    assert.strictEqual(plaintextRaw.includes('Backup-Secret-789'), true)

    // 安全环境复用会话主密码；默认模式仍禁止无密码导出。
    assert.strictEqual((await manager.exportPlaintextVault(null)).success, false)
    assert.strictEqual((await manager.exportPlaintextVault(null, undefined, { useSession: true })).success, true)

    openPath = plaintextBackup
    const wrongPlaintextImport = await manager.importEncryptedVault(null, 'wrong-password')
    assert.strictEqual(wrongPlaintextImport.success, false)
    assert.match(wrongPlaintextImport.error, /密码库损坏或主密码错误/)
    const importedPlaintext = await manager.importEncryptedVault(null, PASSWORD)
    assert.strictEqual(importedPlaintext.success, true)
    assert.strictEqual(importedPlaintext.data.tabs[0].accounts[0].password, 'Backup-Secret-789')

    assert.strictEqual((await manager.importEncryptedVault(null, undefined, { useSession: true })).success, true)
    openPath = encryptedBackup
    assert.strictEqual((await manager.importEncryptedVault(null, undefined, { useSession: true })).success, true)
    // 其他主密码加密的备份必须提示输入备份密码，重试无需重新选择文件。
    const otherPassword = 'other-backup-password'
    const otherBackup = path.join(directory, 'other-encrypted.json')
    await fs.writeFile(otherBackup, JSON.stringify(await encryptVault(created.data, otherPassword)), 'utf8')
    openPath = otherBackup
    const needsPassword = await manager.importEncryptedVault(null, undefined, { useSession: true })
    assert.strictEqual(needsPassword.needsPassword, true)
    openPath = encryptedBackup
    assert.strictEqual((await manager.importEncryptedVault(null, otherPassword, { useSession: true })).success, true)
    manager.lockVault()
    assert.strictEqual((await manager.exportPlaintextVault(null, undefined, { useSession: true })).success, false)
    openPath = plaintextBackup
    assert.strictEqual((await manager.importEncryptedVault(null, undefined, { useSession: true })).success, false)

    const invalidBackup = path.join(directory, 'invalid.json')
    await fs.writeFile(invalidBackup, JSON.stringify({ unrelated: true }), 'utf8')
    openPath = invalidBackup
    const invalidImport = await manager.importEncryptedVault(null, PASSWORD)
    assert.strictEqual(invalidImport.success, false)
    assert.match(invalidImport.error, /备份格式无效/)
  })
}

async function verifyMasterPasswordChange() {
  await withTempVault(async ({ dataFile }) => {
    const manager = createFileManager({ dataFile })
    await manager.createVault(PASSWORD)
    const data = createLegacyData('keep-existing-vault-data')
    await manager.writeEncryptedData(data)
    const original = await fs.readFile(dataFile, 'utf8')
    assert.strictEqual((await manager.changeMasterPassword('wrong-password', '001234')).success, false)
    assert.strictEqual(await fs.readFile(dataFile, 'utf8'), original)
    assert.strictEqual((await manager.changeMasterPassword(PASSWORD, '12345')).success, false)
    assert.strictEqual(await fs.readFile(dataFile, 'utf8'), original)
    // 仅验证当前密码以修改免密偏好时，不重新写入密码库。
    assert.strictEqual((await manager.changeMasterPassword(PASSWORD, null)).success, true)
    assert.strictEqual(await fs.readFile(dataFile, 'utf8'), original)
    assert.strictEqual((await manager.changeMasterPassword(PASSWORD, '001234')).success, true)
    assert.strictEqual((await manager.writeEncryptedData(data)).success, true)
    const changed = JSON.parse(await fs.readFile(dataFile, 'utf8'))
    assert.strictEqual((await decryptVault(changed, '001234')).tabs.find(tab => tab.id === 'legacy-tab').accounts[0].password, 'keep-existing-vault-data')
    await assert.rejects(decryptVault(changed, PASSWORD))
    manager.lockVault()
    assert.strictEqual((await manager.changeMasterPassword('001234', PASSWORD)).success, false)
    assert.strictEqual((await manager.unlockVault('001234')).success, true)
    assert.strictEqual((await manager.changeMasterPassword('001234', PASSWORD)).success, true)
    assert.strictEqual((await manager.unlockVault(PASSWORD)).data.tabs.find(tab => tab.id === 'legacy-tab').accounts[0].password, 'keep-existing-vault-data')
    const beforeFailure = await fs.readFile(dataFile, 'utf8')
    const failedWrite = createFileManager({ dataFile, fsApi: { ...fs,
      rename: async () => { throw new Error('disk write rejected') },
    } })
    await failedWrite.unlockVault(PASSWORD)
    assert.strictEqual((await failedWrite.changeMasterPassword(PASSWORD, '001234')).success, false)
    assert.strictEqual(await fs.readFile(dataFile, 'utf8'), beforeFailure)
    assert.strictEqual((await failedWrite.unlockVault(PASSWORD)).success, true)
    // 加密过程中锁定时禁止提交新密码，防止恢复已经清空的会话。
    let racingManager
    racingManager = createFileManager({ dataFile, fsApi: { ...fs,
      writeFile: async (...args) => { racingManager.lockVault(); return await fs.writeFile(...args) },
    } })
    await racingManager.unlockVault(PASSWORD)
    assert.strictEqual((await racingManager.changeMasterPassword(PASSWORD, '001234')).success, false)
    assert.strictEqual(await fs.readFile(dataFile, 'utf8'), beforeFailure)
    assert.strictEqual((await racingManager.writeEncryptedData(data)).success, false)
  })
}

async function main() {
  await verifyMasterPasswordChange()
  await verifyFirstInstall()
  await verifyPlaintextMigration()
  await verifyEncryptedUnlockFailures()
  await verifyCorruptFilesAreWriteProtected()
  await verifyMigrationWriteFailurePreservesSource()
  await verifyTemporaryFileRecoveryBoundary()
  await verifyEncryptedBackupAndDangerousPlaintextExport()
  console.log('vault migration verification passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
