import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { Database, FileText, HardDrive, MessagesSquare } from 'lucide-react'
import { fetchConfig, fetchStaging } from '../api/endpoints'
import { get } from '../api/client'
import type { Job } from '../api/types'
import { Badge, Card, Empty, formatBytes, formatTime } from '../components/ui'

interface UsageSummary {
  calls: number
  successes: number
  input_tokens: number
  output_tokens: number
  total_tokens: number
  models: { model: string; calls: number; total_tokens: number }[]
}

/** Landing page: where the pipeline stands, and the two ways into it. */
export default function OverviewPage() {
  const config = useQuery({ queryKey: ['config'], queryFn: fetchConfig })
  const staging = useQuery({ queryKey: ['staging'], queryFn: fetchStaging })
  const usage = useQuery({ queryKey: ['usage-summary'], queryFn: () => get<UsageSummary>('/api/usage') })
  const jobs = useQuery({
    queryKey: ['jobs', 'all'],
    queryFn: () => get<Job[]>('/api/jobs?limit=8'),
    refetchInterval: 5000,
  })

  const active = (jobs.data ?? []).filter(job =>
    job.status === 'running' || job.status === 'queued')

  return (
    <>
      <header className="page-head">
        <div>
          <h1>总览</h1>
          <p>流程分两步：先切分并保存到本地，再选择写入哪些存储。</p>
        </div>
        <div className="row">
          <Link className="btn btn--primary" to="/split">
            <FileText size={15} /> 开始切分
          </Link>
          <Link className="btn" to="/ingest">
            <Database size={15} /> 去入库
          </Link>
        </div>
      </header>

      <div className="grid grid--3">
        <Card title="本地暂存区" hint="切分结果所在位置。">
          <div className="row row--between">
            <span className="row"><HardDrive size={15} /> {staging.data?.documents ?? '—'} 个文档</span>
            <span className="mono small">{formatBytes(staging.data?.bytes ?? 0)}</span>
          </div>
          {staging.data?.path && (
            <p className="field__hint mono" style={{ marginTop: 8 }}>
              {staging.data.path}
            </p>
          )}
        </Card>

        <Card title="模型" hint="来自 .env 与设置页的当前选择。">
          <div className="stack" style={{ gap: 6 }}>
            <span className="small">
              对话：<span className="mono">{config.data?.chat_model ?? '—'}</span>
            </span>
            <span className="small">
              向量：<span className="mono">{config.data?.embedding_model ?? '—'}</span>
            </span>
            <span className="small muted">
              MinerU：{config.data?.mineru_configured ? '已配置' : '未配置'}
            </span>
          </div>
        </Card>

        <Card title="Token 用量" hint="全部任务的累计值。">
          <div className="row row--between">
            <span className="row"><MessagesSquare size={15} /> {usage.data?.calls ?? '—'} 次调用</span>
            <Badge tone="accent">{usage.data?.total_tokens ?? 0} tokens</Badge>
          </div>
          <p className="field__hint" style={{ marginTop: 8 }}>
            成功 {usage.data?.successes ?? 0} / {usage.data?.calls ?? 0}
          </p>
        </Card>
      </div>

      <Card title="最近任务" hint={active.length > 0 ? `${active.length} 个进行中` : '当前没有运行中的任务'}>
        {(jobs.data?.length ?? 0) === 0 ? (
          <Empty>还没有任务记录。</Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>类型</th>
                <th>状态</th>
                <th>文档</th>
                <th>消息</th>
                <th>时间</th>
              </tr>
            </thead>
            <tbody>
              {jobs.data!.map(job => (
                <tr key={job.id}>
                  <td><Badge tone="accent">{job.kind}</Badge></td>
                  <td>
                    <Badge tone={job.status === 'failed' ? 'danger'
                      : job.status === 'completed' ? 'ok' : 'warn'}>
                      {job.status}
                    </Badge>
                  </td>
                  <td className="small">{job.items.map(item => item.filename).join('、') || '—'}</td>
                  <td className="small muted">{(job.message || job.error || '').slice(0, 80)}</td>
                  <td className="small muted">{formatTime(job.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  )
}
