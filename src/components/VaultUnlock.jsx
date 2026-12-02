import React, { useEffect, useMemo, useState } from 'react'
import { Alert, Button, Checkbox, ConfigProvider, Form, Input, InputNumber, Modal, Radio, Select, Space, theme as antdTheme } from 'antd'

const IDLE_TIMEOUT_PRESETS = [5, 15, 30, 60]

// 安全设置与解锁页面共用主密码规则，PIN 直接作为密码库的新加密密码。
export function VaultSecuritySettings({ theme, idleTimeoutMinutes = 15, rememberPasswordEnabled, canRememberPassword, onSave, onClose }) {
  const [form] = Form.useForm()
  const timeoutMode = Form.useWatch('timeoutMode', form)
  const [credentialType, setCredentialType] = useState('keep')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const themeConfig = useMemo(() => {
    // 与现有同步弹窗一致，使用当前页面的颜色变量，兼容内置和导入的自定义主题。
    const styles = getComputedStyle(document.querySelector('.app') || document.documentElement)
    const color = name => styles.getPropertyValue(name).trim()
    const channels = styles.backgroundColor.match(/[\d.]+/g)?.slice(0, 3).map(Number) || [0, 0, 0]
    const isLight = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722 > 140
    return { algorithm: isLight ? antdTheme.defaultAlgorithm : antdTheme.darkAlgorithm,
      token: { colorPrimary: color('--accent'), colorBgContainer: color('--input-bg'), colorBgElevated: color('--surface'),
        colorText: color('--text'), colorTextSecondary: color('--text-muted'), colorBorder: color('--border'),
        fontFamily: '"Microsoft YaHei", "Segoe UI", sans-serif' } }
  }, [theme])

  const handleSave = async values => {
    if (isSubmitting) return
    setIsSubmitting(true)
    setFeedback(null)
    try {
      const result = await onSave(values.currentPassword, {
        credentialType, newPassword: credentialType === 'keep' ? undefined : values.newPassword,
        rememberPassword: Boolean(values.rememberPassword),
        idleTimeoutMinutes: values.timeoutMode === 'custom' ? values.customIdleMinutes
          : values.timeoutMode === 'never' ? 0 : Number(values.timeoutMode),
      })
      if (!result?.success) {
        setFeedback({ type: 'error', message: result?.error || '安全设置保存失败，请重试。' })
        return
      }
      form.resetFields(['currentPassword', 'newPassword', 'confirmation'])
      form.setFieldValue('rememberPassword', Boolean(result.status?.rememberPasswordEnabled))
      const minutes = result.status?.idleTimeoutMinutes ?? idleTimeoutMinutes
      form.setFieldValue('timeoutMode', minutes === 0 ? 'never' : IDLE_TIMEOUT_PRESETS.includes(minutes) ? String(minutes) : 'custom')
      const message = credentialType === 'keep' ? '安全设置已保存。' : '安全设置已保存，下次解锁请使用更新后的主密码 / PIN。'
      setCredentialType('keep')
      setFeedback({ type: result.warning ? 'warning' : 'success', message: result.warning || message })
    } catch (error) {
      setFeedback({ type: 'error', message: error.message })
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <ConfigProvider theme={themeConfig}>
      <Modal title="安全设置" open centered getContainer={false} footer={null}
        rootClassName="vault-security-modal" mask={{ closable: false }} keyboard={false}
        closable={!isSubmitting} onCancel={onClose}>
        <Form form={form} layout="vertical" onFinish={handleSave} disabled={isSubmitting}
          initialValues={{ rememberPassword: Boolean(rememberPasswordEnabled), customIdleMinutes: idleTimeoutMinutes || 15,
            timeoutMode: idleTimeoutMinutes === 0 ? 'never' : IDLE_TIMEOUT_PRESETS.includes(idleTimeoutMinutes) ? String(idleTimeoutMinutes) : 'custom' }}>
          <Form.Item label="当前主密码 / PIN" name="currentPassword" rules={[{ required: true, message: '请输入当前主密码 / PIN。' }]}>
            <Input.Password autoFocus autoComplete="current-password" />
          </Form.Item>
          <Form.Item label="密码设置">
            <Radio.Group value={credentialType} onChange={event => {
              setCredentialType(event.target.value)
              form.resetFields(['newPassword', 'confirmation'])
              setFeedback(null)
            }}>
              <Radio value="keep">不修改密码</Radio>
              <Radio value="password">修改主密码</Radio>
              <Radio value="pin">设置/修改数字 PIN</Radio>
            </Radio.Group>
          </Form.Item>
          {credentialType !== 'keep' && (
            <>
              <Form.Item label={credentialType === 'pin' ? '新 PIN（至少 6 位纯数字）' : '新主密码（至少 12 个字符）'}
                name="newPassword" rules={[{ required: true, message: '请输入新主密码 / PIN。' },
                  credentialType === 'pin' ? { pattern: /^\d{6,}$/, message: 'PIN 必须是至少 6 位纯数字。' }
                    : { min: 12, message: '主密码至少需要 12 个字符。' }]}>
                <Input.Password autoComplete="new-password" inputMode={credentialType === 'pin' ? 'numeric' : 'text'} />
              </Form.Item>
              <Form.Item label="再次输入新主密码 / PIN" name="confirmation" dependencies={['newPassword']}
                rules={[{ required: true, message: '请再次输入新主密码 / PIN。' },
                  ({ getFieldValue }) => ({ validator: (_, value) => value === getFieldValue('newPassword')
                    ? Promise.resolve() : Promise.reject(new Error('两次输入不一致。')) })]}>
                <Input.Password autoComplete="new-password" inputMode={credentialType === 'pin' ? 'numeric' : 'text'} />
              </Form.Item>
              <p className="extension-settings-help">保存后原主密码 / PIN 失效，已有账号和记事本内容保留。</p>
            </>
          )}
          <Form.Item label="无操作自动锁定" name="timeoutMode">
            <Select onChange={value => {
              // 定时锁定与重启免密互斥，选择定时锁定时同步关闭免密选项。
              if (value !== 'never') form.setFieldValue('rememberPassword', false)
            }} options={[
              ...IDLE_TIMEOUT_PRESETS.map(minutes => ({ value: String(minutes), label: `${minutes} 分钟锁定` })),
              { value: 'custom', label: '自定义时间' }, { value: 'never', label: '不自动锁定' },
            ]} />
          </Form.Item>
          {timeoutMode === 'custom' && <Form.Item label="自定义锁定时间（分钟）" name="customIdleMinutes"
            rules={[{ required: true, message: '请输入锁定时间。' }, { type: 'integer', min: 1, max: 1440, message: '请输入 1 到 1440 的整数。' }]}>
            <InputNumber min={1} max={1440} step={1} />
          </Form.Item>}
          <Form.Item name="rememberPassword" valuePropName="checked"
            extra="开启后下次启动直接进入，并关闭自动锁定。凭据由系统加密保存。">
            <Checkbox onChange={event => { if (event.target.checked) form.setFieldValue('timeoutMode', 'never') }}
              disabled={isSubmitting || (!canRememberPassword && !rememberPasswordEnabled)}>本机免密打开</Checkbox>
          </Form.Item>
          {feedback && <Alert type={feedback.type} title={feedback.message} showIcon role="status" />}
          <div className="vault-security-actions">
            <Space>
              <Button onClick={onClose} disabled={isSubmitting}>关闭</Button>
              <Button type="primary" htmlType="submit" loading={isSubmitting}>保存设置</Button>
            </Space>
          </div>
        </Form>
      </Modal>
    </ConfigProvider>
  )
}

function VaultUnlock({ appIcon, status, onUnlock, onCreate, onMigrate, onRetry }) {
  const [password, setPassword] = useState('')
  const [isPasswordVisible, setIsPasswordVisible] = useState(false)
  const [confirmation, setConfirmation] = useState('')
  const [localError, setLocalError] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [remember, setRemember] = useState(Boolean(status.rememberPasswordEnabled))

  useEffect(() => {
    setRemember(Boolean(status.rememberPasswordEnabled))
  }, [status.rememberPasswordEnabled])

  const mode = status.state
  const needsConfirmation = mode === 'create' || mode === 'migrate'
  const copy = useMemo(() => {
    if (mode === 'create') return { title: '创建本地加密密码库', action: '创建并进入' }
    if (mode === 'migrate') return { title: '加密现有密码库', action: '加密并进入' }
    return { title: '解锁密码保险箱', action: '解锁' }
  }, [mode])

  if (mode === 'loading') {
    return <div className="vault-gate"><div className="vault-loading">正在检查本地密码库...</div></div>
  }

  if (mode === 'error') {
    return (
      <div className="vault-gate">
        <div className="vault-unlock-card">
          <img src={appIcon} className="vault-unlock-icon" alt="" />
          <h1>密码库无法打开</h1>
          <p className="vault-error">{status.error}</p>
          <button className="btn btn-primary" type="button" onClick={onRetry}>重新检查</button>
        </div>
      </div>
    )
  }

  const handleSubmit = async (event) => {
    event.preventDefault()
    setLocalError('')
    if (!password) {
      setLocalError('请输入主密码。')
      return
    }
    // PIN 保留字符串，避免数字转换丢失开头的 0；原有主密码解锁不受新建规则影响。
    if (needsConfirmation && !(/^\d{6,}$/.test(password) || password.length >= 12)) {
      setLocalError('请设置至少 6 位纯数字 PIN，或至少 12 个字符的主密码。')
      return
    }
    if (needsConfirmation && password !== confirmation) {
      setLocalError('两次输入的主密码不一致。')
      return
    }

    setIsSubmitting(true)
    const action = mode === 'create' ? onCreate : mode === 'migrate' ? onMigrate : onUnlock
    const result = await action(password, remember)
    if (!result?.success) setLocalError(result?.error || '操作失败，请重试。')
    setIsSubmitting(false)
  }

  return (
    <div className="vault-gate">
      <div className="vault-window-actions">
        <button type="button" disabled={Boolean(window.electronAPI?.isBrowser)} onClick={() => window.electronAPI?.minimize?.()} title="最小化">─</button>
        <button type="button" disabled={Boolean(window.electronAPI?.isBrowser)} onClick={() => window.electronAPI?.close?.()} title="关闭">✕</button>
      </div>
      <form className="vault-unlock-card" onSubmit={handleSubmit}>
        <img src={appIcon} className="vault-unlock-icon" alt="" />
        <h1>{copy.title}</h1>
        {mode === 'migrate' && <p>检测到现有明文数据。加密成功后，程序将不再以明文保存密码。</p>}
        {needsConfirmation && <p className="vault-warning">请妥善保存主密码。忘记后无法恢复密码库内容。</p>}
        <label htmlFor="vault-password">主密码 / PIN</label>
        <div className="vault-password-field">
        <input
          id="vault-password"
          type={isPasswordVisible ? 'text' : 'password'}
          autoFocus
          autoComplete={mode === 'locked' ? 'current-password' : 'new-password'}
          aria-describedby={needsConfirmation ? 'vault-password-help' : undefined}
          value={password}
          onChange={event => setPassword(event.target.value)}
          disabled={isSubmitting}
        />
        <button type="button" disabled={isSubmitting} aria-controls="vault-password" aria-pressed={isPasswordVisible}
          onClick={() => setIsPasswordVisible(value => !value)}>{isPasswordVisible ? '隐藏' : '显示'}</button>
        </div>
        {needsConfirmation && <p id="vault-password-help">支持至少 6 位纯数字 PIN，或至少 12 个字符的主密码。</p>}
        {needsConfirmation && (
          <>
            <label htmlFor="vault-password-confirmation">再次输入主密码 / PIN</label>
            <input
              id="vault-password-confirmation"
              type="password"
              autoComplete="new-password"
              value={confirmation}
              onChange={event => setConfirmation(event.target.value)}
              disabled={isSubmitting}
            />
          </>
        )}
        {status.canRememberPassword && (
          <>
            <label className="vault-remember" htmlFor="vault-remember">
              <input id="vault-remember" type="checkbox" checked={remember}
                onChange={event => setRemember(event.target.checked)} disabled={isSubmitting}
                aria-describedby="vault-remember-help" />
              <span>本机免密打开，并关闭自动锁定</span>
            </label>
            <p id="vault-remember-help">下次启动直接进入。凭据由系统加密保存，同一系统账户下可直接访问。选择定时锁定可取消免密。</p>
          </>
        )}
        {(localError || status.error) && <p className="vault-error" role="alert">{localError || status.error}</p>}
        {status.retryAfterMs > 0 && <p className="vault-retry">操作过于频繁，请稍后重试。</p>}
        <button className="btn btn-primary vault-submit" type="submit" disabled={isSubmitting}>
          {isSubmitting ? '处理中...' : copy.action}
        </button>
      </form>
    </div>
  )
}

export default VaultUnlock
