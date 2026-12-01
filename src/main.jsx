import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import ClipboardHistory from './components/ClipboardHistory'
import { installBrowserBridge } from './browser-bridge'
import './styles/global.css'

// 仅开发服务器中的普通浏览器需要 HTTP 适配，Electron 继续使用 preload 注入的原生接口。
if (import.meta.env.DEV && !window.electronAPI) installBrowserBridge()

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {/* 快捷窗口只渲染剪贴板，避免重复挂载密码库编辑器和自动保存逻辑。 */}
    {window.location.hash === '#clipboard-picker'
      ? <div className="app"><ClipboardHistory picker /></div>
      : <App />}
  </React.StrictMode>
)
