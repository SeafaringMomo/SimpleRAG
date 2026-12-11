import { useEffect } from 'react'
import { NavLink, Outlet } from 'react-router-dom'
import {
  ArrowLeftRight, Database, FileText, HardDrive, LayoutDashboard,
  MessageSquare, Moon, Settings, Share2, Sun, BarChart3,
} from 'lucide-react'
import { useAppStore } from '../store'
import { useQuery } from '@tanstack/react-query'
import { fetchConfig } from '../api/endpoints'

const NAV_KNOWLEDGE = [
  { to: '/split', label: '文档切分', icon: FileText },
  { to: '/ingest', label: '文档入库', icon: Database },
]

const NAV_WORK = [
  { to: '/graph', label: '知识图谱', icon: Share2 },
  { to: '/chat', label: '知识问答', icon: MessageSquare },
  { to: '/conversions', label: '文档转换', icon: ArrowLeftRight },
  { to: '/usage', label: 'Token 用量', icon: BarChart3 },
]

/** App frame: navigation, theme toggle and the toast stack. */
export default function Shell() {
  const { theme, toggleTheme, toasts } = useAppStore()
  const config = useQuery({ queryKey: ['config'], queryFn: fetchConfig, retry: 0 })

  // The theme is applied before the first paint by the store's initialiser, but
  // a reload restores it from localStorage, so re-apply whenever it changes.
  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  return (
    <div className="shell">
      <nav className="sidebar">
        <div className="brand">
          <span className="brand__mark">R</span>
          <span>rag-workbench</span>
        </div>
        <NavLink to="/" end
                 className={({ isActive }) => `nav-link${isActive ? ' nav-link--active' : ''}`}>
          <LayoutDashboard size={16} /> 总览
        </NavLink>
        <div className="nav-group">知识库</div>
        {NAV_KNOWLEDGE.map(({ to, label, icon: Icon }) => (
          <NavLink key={to} to={to}
                   className={({ isActive }) => `nav-link${isActive ? ' nav-link--active' : ''}`}>
            <Icon size={16} /> {label}
          </NavLink>
        ))}
        <div className="nav-group">分析</div>
        {NAV_WORK.map(({ to, label, icon: Icon }) => (
          <NavLink key={to} to={to}
                   className={({ isActive }) => `nav-link${isActive ? ' nav-link--active' : ''}`}>
            <Icon size={16} /> {label}
          </NavLink>
        ))}
        <div className="sidebar__foot">
          <NavLink to="/storage"
                   className={({ isActive }) => `nav-link${isActive ? ' nav-link--active' : ''}`}>
            <HardDrive size={16} /> 存储设置
          </NavLink>
          <NavLink to="/settings"
                   className={({ isActive }) => `nav-link${isActive ? ' nav-link--active' : ''}`}>
            <Settings size={16} /> 设置
          </NavLink>
          <div className="row row--between small muted">
            <span>v{config.data?.version ?? '…'}</span>
            <button className="btn btn--ghost btn--icon" onClick={toggleTheme}
                    title={theme === 'dark' ? '切换到浅色' : '切换到深色'}>
              {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
            </button>
          </div>
        </div>
      </nav>
      <main className="main">
        <Outlet />
      </main>
      <div className="toasts">
        {toasts.map(item => (
          <div key={item.id} className={`toast toast--${item.tone}`}
               onClick={() => useAppStore.getState().dismiss(item.id)}
               role="status">
            {item.message}
          </div>
        ))}
      </div>
    </div>
  )
}
