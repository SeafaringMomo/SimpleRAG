import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import Shell from './components/Shell'
import OverviewPage from './pages/OverviewPage'
import SplitPage from './pages/SplitPage'
import IngestPage from './pages/IngestPage'
import ChatPage from './pages/ChatPage'
import ConversionsPage from './pages/ConversionsPage'
import UsagePage from './pages/UsagePage'
import SettingsPage from './pages/SettingsPage'
import StoragePage from './pages/StoragePage'

// sigma + graphology are by far the heaviest dependency and only the graph page
// needs them, so they load on first visit instead of with the shell.
const GraphPage = lazy(() => import('./pages/GraphPage'))

/**
 * Route table. The two-page knowledge-base flow is the primary path:
 * `/split` writes a local chunk set, `/ingest` decides where it is written.
 */
export default function App() {
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<OverviewPage />} />
        <Route path="split" element={<SplitPage />} />
        <Route path="ingest" element={<IngestPage />} />
        <Route path="graph" element={
          <Suspense fallback={<div className="empty">加载图谱组件…</div>}>
            <GraphPage />
          </Suspense>
        } />
        <Route path="chat" element={<ChatPage />} />
        <Route path="conversions" element={<ConversionsPage />} />
        <Route path="usage" element={<UsagePage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="settings/:group" element={<SettingsPage />} />
        <Route path="storage" element={<StoragePage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}
