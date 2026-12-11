import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { get } from '../api/client'
import { Card, Empty, formatTime } from '../components/ui'

interface UsageRow {
  created_at: string
  model: string
  task: string
  input_tokens: number
  output_tokens: number
  total_tokens: number
  latency_ms: number
  success: number
  estimated: number
  error?: string | null
}

interface UsageSummary {
  calls: number
  successes: number
  input_tokens: number
  output_tokens: number
  total_tokens: number
  models: { model: string; calls: number; total_tokens: number; successes: number }[]
  recent: UsageRow[]
}

/** The ledger view: per-model totals and the most recent calls. */
export default function UsagePage() {
  const usage = useQuery({
    queryKey: ['usage'],
    queryFn: () => get<UsageSummary>('/api/usage'),
  })

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Token 用量</h1>
          <p>所有模型调用的本地账本，包括切分、问答对生成与知识问答。</p>
        </div>
        <button className="btn" onClick={() => usage.refetch()}>
          <RefreshCw size={14} /> 刷新
        </button>
      </header>

      <div className="grid grid--3">
        <Stat title="调用次数" value={usage.data?.calls ?? '—'} />
        <Stat title="输入 tokens" value={usage.data?.input_tokens ?? '—'} />
        <Stat title="输出 tokens" value={usage.data?.output_tokens ?? '—'} />
      </div>

      <Card title="按模型">
        {usage.isLoading ? <Empty>加载中…</Empty>
          : (usage.data?.models.length ?? 0) === 0 ? <Empty>还没有调用记录。</Empty>
            : (
              <table className="table">
                <thead>
                  <tr>
                    <th>模型</th>
                    <th className="num">调用</th>
                    <th className="num">成功</th>
                    <th className="num">tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.data!.models.map(row => (
                    <tr key={row.model}>
                      <td className="mono">{row.model}</td>
                      <td className="num">{row.calls}</td>
                      <td className="num">{row.successes}</td>
                      <td className="num">{row.total_tokens}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
      </Card>

      <Card title="最近调用">
        {(usage.data?.recent.length ?? 0) === 0 ? <Empty>暂无记录。</Empty> : (
          <table className="table">
            <thead>
              <tr>
                <th>时间</th>
                <th>模型</th>
                <th>任务</th>
                <th className="num">输入</th>
                <th className="num">输出</th>
                <th className="num">耗时</th>
              </tr>
            </thead>
            <tbody>
              {usage.data!.recent.map((row, index) => (
                <tr key={index}>
                  <td className="small muted">{formatTime(row.created_at)}</td>
                  <td className="mono small">{row.model}</td>
                  <td className="small">
                    {row.task}
                    {!row.success && (
                      <span style={{ color: 'var(--danger)' }}> · 失败</span>
                    )}
                  </td>
                  <td className="num">{row.input_tokens}</td>
                  <td className="num">{row.output_tokens}</td>
                  <td className="num">{row.latency_ms} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  )
}

function Stat({ title, value }: { title: string; value: string | number }) {
  return (
    <Card title={title}>
      <div style={{ fontSize: 24, fontWeight: 660, fontVariantNumeric: 'tabular-nums' }}>
        {typeof value === 'number' ? value.toLocaleString('zh-CN') : value}
      </div>
    </Card>
  )
}
