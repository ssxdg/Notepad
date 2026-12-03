import React, { useMemo, useState } from 'react'
import { Alert, Button, ConfigProvider, Input, Modal, Pagination, Radio, Select, Space, Spin, theme as antdTheme } from 'antd'
import ReactQuill from 'react-quill-new'

const previewModules = { toolbar: false }
const editModules = { toolbar: [['bold', 'italic', 'underline'], [{ color: [] }], [{ list: 'ordered' }, { list: 'bullet' }], ['link', 'clean']] }
const fieldLabels = { name: '名称', accountName: '账户名称', username: '用户名', password: '密码', email: '邮箱', loginUrl: '登录地址', note: '备注', url: '网址', loginTargets: '登录目标', parentId: '所属分类 ID' }

function VersionPreview({ item }) {
  if (!item) return <p className="sync-deleted">此版本已删除该条目</p>
  if (item.type === 'note') return <ReactQuill theme="snow" value={item.content} readOnly modules={previewModules} />
  return <dl className="sync-fields">{Object.entries(item).filter(([key]) => !['id', 'type', 'createdAt', 'updatedAt', 'useCount'].includes(key)).map(([key, value]) => (
    <React.Fragment key={key}><dt>{fieldLabels[key] || key}</dt><dd>{key === 'password'
      ? <Input.Password value={String(value || '')} readOnly aria-label="版本密码" />
      : typeof value === 'object' ? JSON.stringify(value) : String(value ?? '')}</dd></React.Fragment>
  ))}</dl>
}

function ConflictItem({ item, resolution, onChange }) {
  const canKeepBoth = Boolean(item.local && item.remote)
  return <section className="sync-conflict">
    <h3>{item.label}：{item.name}</h3>
    <div className="sync-versions">
      <div><h4>本地版本</h4><VersionPreview item={item.local} /></div>
      <div><h4>远端 / 导入版本</h4><VersionPreview item={item.remote} /></div>
    </div>
    <Radio.Group aria-label={`${item.name}的冲突处理方式`} value={resolution?.choice} onChange={event => onChange({ choice: event.target.value, ...(event.target.value === 'manual' ? { content: item.local.content } : {}) })}>
      <Radio value="local">{item.local ? '保留本地' : '确认本地删除'}</Radio>
      <Radio value="remote">{item.remote ? '使用远端 / 导入版本' : '确认远端删除'}</Radio>
      {canKeepBoth && <Radio value="both">保留两个版本</Radio>}
      {canKeepBoth && item.type === 'note' && <Radio value="manual">手动合并</Radio>}
    </Radio.Group>
    {resolution?.choice === 'manual' && <div className="sync-manual-editor">
      <p>以本地正文为起点编辑；原有富文本格式会保留。</p>
      <ReactQuill theme="snow" value={resolution.content} modules={editModules} onChange={(html, delta, source, editor) => {
        if (source === 'user') onChange({ choice: 'manual', content: editor.getContents() })
      }} />
    </div>}
  </section>
}

function GitSyncDialog({ model, onCancel, onResolve, onPassword, onRestore, onHistorySource }) {
  const [resolutions, setResolutions] = useState({})
  const [password, setPassword] = useState('')
  const [snapshotId, setSnapshotId] = useState()
  const [conflictPage, setConflictPage] = useState(1)
  // 弹窗在当前主题节点内渲染，组件库颜色跟随已有主题变量，不引入另一套配色。
  const themeConfig = useMemo(() => {
    const style = getComputedStyle(document.querySelector('.app'))
    const color = name => style.getPropertyValue(name).trim()
    const [red, green, blue] = (style.backgroundColor.match(/[\d.]+/g) || ['255', '255', '255']).slice(0, 3).map(Number)
    // 暗色主题同时切换组件库算法，防止警告背景、占位文字仍沿用浅色默认值。
    const isDark = red * 0.299 + green * 0.587 + blue * 0.114 < 128
    return { algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
      token: { colorPrimary: color('--accent'), colorBgElevated: color('--surface'), colorBgContainer: color('--input-bg'),
        colorText: color('--text'), colorTextSecondary: color('--text-muted'), colorTextPlaceholder: color('--input-placeholder'),
        colorBorder: color('--border'), fontFamily: '"Microsoft YaHei", sans-serif' } }
  }, [])
  const working = model.stage === 'working'
  const passwordLabel = model.mode === 'restore' ? '版本主密码' : model.mode === 'import' ? '备份密码' : '远端主密码'
  const isGitHistory = model.historySource === 'git'
  const canRestore = isGitHistory ? /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(snapshotId || '') : Boolean(snapshotId)
  const selectedVersion = model.gitVersions?.find(item => item.commit === snapshotId)
  const unresolved = (model.conflicts || []).filter(item => !resolutions[item.key]).length
  // 每页仅挂载少量富文本预览；选择统一保存在弹窗中，翻页不会丢失。
  const conflictPageSize = 5
  const visibleConflicts = (model.conflicts || []).slice((conflictPage - 1) * conflictPageSize, conflictPage * conflictPageSize)
  const handleResolveAll = choice => {
    // 批量选择覆盖全部分页，仍由“确认合并”统一提交，允许随后逐项调整。
    setResolutions(Object.fromEntries(model.conflicts.map(item => [item.key, { choice }])))
  }
  let footer = null
  if (model.stage === 'conflicts') footer = <>
    <Button onClick={onCancel}>取消同步</Button>
    <Button type="primary" disabled={unresolved > 0} onClick={() => onResolve(resolutions)}>确认合并{unresolved > 0 ? `（剩余 ${unresolved} 项）` : ''}</Button>
  </>
  if (model.stage === 'password') footer = <><Button onClick={onCancel}>取消</Button><Button type="primary" disabled={!password} onClick={() => { onPassword(password); setPassword('') }}>继续</Button></>
  if (model.stage === 'history') footer = <><Button onClick={onCancel}>关闭</Button><Button danger disabled={!canRestore || model.historyLoading} onClick={() => onRestore(snapshotId, isGitHistory ? 'git' : 'local')}>确认恢复所选{isGitHistory ? '版本' : '备份'}</Button></>
  return <ConfigProvider theme={themeConfig}><Modal open title={model.stage === 'history' ? '同步备份与恢复' : '数据同步'}
    getContainer={false} width={960} centered className="git-sync-dialog" footer={footer} zIndex={2200}
    closable={!working} mask={{ closable: false }} keyboard={!working} onCancel={onCancel}>
    {working && <div className="sync-progress" role="status" aria-live="polite"><Spin /><p>{model.message}</p><p>正在处理加密数据，请稍候。</p></div>}
    {model.stage === 'conflicts' && <>
      <Alert type="warning" showIcon title={`有 ${model.conflicts.length} 项冲突需要处理`} description={`一致数据已跳过 ${model.stats?.skipped || 0} 项，单边和可安全合并的修改会自动处理。以下条目无法安全自动合并，或缺少共同基线，需要你选择。确认前不会覆盖本地数据。`} />
      <div className="sync-conflict-actions">
        <Space wrap>
          <Button onClick={() => handleResolveAll('local')}>全部使用本地数据</Button>
          <Button onClick={() => handleResolveAll('remote')}>{model.mode === 'import' ? '全部使用导入数据' : '全部使用远程数据'}</Button>
        </Space>
        <Pagination size="small" current={conflictPage} pageSize={conflictPageSize} total={model.conflicts.length}
          hideOnSinglePage showSizeChanger={false} onChange={setConflictPage} />
      </div>
      <p className="sync-help">批量选择适用于全部冲突，可继续逐项调整；所选版本已删除的条目将按删除处理。选择后点击“确认合并”保存。</p>
      <div className="sync-conflicts">{visibleConflicts.map(item => <ConflictItem key={item.key} item={item} resolution={resolutions[item.key]} onChange={value => setResolutions(previous => ({ ...previous, [item.key]: value }))} />)}</div>
    </>}
    {model.stage === 'password' && <>
      <p className="sync-help">{model.message || '远端主密码与本机不同，请输入远端主密码。密码仅用于本次解密。'}</p>
      <Input.Password autoFocus aria-label={passwordLabel} placeholder={`请输入${passwordLabel}`} value={password} onChange={event => setPassword(event.target.value)} onPressEnter={() => { if (password) { onPassword(password); setPassword('') } }} />
    </>}
    {model.stage === 'history' && <>
      <Alert type="warning" showIcon title="恢复会替换当前本地数据" description="恢复前会再创建一份加密备份。恢复后请先检查数据，再手动同步；上传会生成新版本，保留已有 Git 历史。" />
      <div className="sync-history-actions">
        <Radio.Group aria-label="恢复来源" value={model.historySource || 'local'} onChange={event => {
          setSnapshotId(undefined)
          onHistorySource(event.target.value)
        }}>
          <Radio.Button value="local">本地备份</Radio.Button>
          <Radio.Button value="git">Git 历史版本</Radio.Button>
        </Radio.Group>
        {isGitHistory && <Button loading={model.historyLoading} onClick={() => onHistorySource('git', model.historyDepth)}>刷新版本</Button>}
      </div>
      {isGitHistory ? <>
        <p className="sync-help">每次上传均记录递增版本号、北京时间和 Git 提交号；以下时间按设备本地时间显示。</p>
        {model.historyError && <Alert type="error" showIcon title="Git 版本读取失败" description={model.historyError} />}
        <p className="sync-help"><label htmlFor="sync-git-version">选择要恢复的 Git 版本：</label></p>
        <Select id="sync-git-version" className="sync-snapshot-select" showSearch optionFilterProp="label"
          loading={model.historyLoading} disabled={model.historyLoading} value={selectedVersion ? snapshotId : undefined} onChange={setSnapshotId}
          placeholder="按版本号、时间或提交号搜索" notFoundContent={model.historyLoading ? '正在读取版本...' : '暂无版本，可加载更早记录或输入完整提交号'}
          options={(model.gitVersions || []).map(item => ({ value: item.commit,
            label: `${new Date(item.createdAt).toLocaleString('zh-CN')} · ${item.message} · ${item.commit.slice(0, 12)}` }))} />
        {model.hasMore && <Button className="sync-history-more" loading={model.historyLoading} onClick={() => onHistorySource('git', Math.min((model.historyDepth || 50) + 50, 2000))}>加载更早版本</Button>}
        <p className="sync-help"><label htmlFor="sync-git-commit">Git 提交号（也可粘贴完整提交号指定版本）：</label></p>
        <Input id="sync-git-commit" className="sync-version-id" value={snapshotId || ''} maxLength={64} disabled={model.historyLoading}
          placeholder="请输入完整的 40 位或 64 位提交号" onChange={event => setSnapshotId(event.target.value.trim())} />
        {selectedVersion && <p className="sync-help sync-version-id">将恢复：{selectedVersion.message}（{new Date(selectedVersion.createdAt).toLocaleString('zh-CN')}）</p>}
      </> : <>
        <p className="sync-help">{model.snapshots?.length ? '选择恢复时间（设备本地时间）：' : '暂无同步备份；首次合并写入前会自动创建。'}</p>
        {Boolean(model.snapshots?.length) && <Select className="sync-snapshot-select" aria-label="选择同步前备份" value={snapshotId} onChange={setSnapshotId} placeholder="请选择备份" options={model.snapshots.map(item => ({ value: item.id, label: new Date(item.createdAt).toLocaleString('zh-CN') }))} />}
      </>}
    </>}
  </Modal></ConfigProvider>
}

export default GitSyncDialog
