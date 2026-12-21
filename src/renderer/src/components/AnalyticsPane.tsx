import React, { useEffect, useMemo, useState } from 'react'
import { Download, Expand, Minimize2, RefreshCw } from 'lucide-react'
import type {
  AnalyticsOverview,
  ContextWindowMetrics,
  SessionDetailResult
} from '../../../shared/analyticsTypes'
import { ContextVial } from './ContextVial'

type HeatMetric = 'tokens' | 'requests' | 'sessions' | 'tools' | 'lines'

interface AnalyticsPaneProps {
  contextWindow: ContextWindowMetrics
  expanded: boolean
  onToggleExpand: () => void
  onOpenHandover: () => void
  onNotify: (msg: string) => void
  refreshSignal: number
}

const fmt = (n: number | null | undefined): string =>
  n == null ? '—' : Number(n).toLocaleString('en-US')

const compact = (n: number | null | undefined): string => {
  if (n == null) return '—'
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 1 : 2)}K`
  return fmt(n)
}

const HEAT_PALETTE = [
  'var(--heat-0)',
  'var(--heat-1)',
  'var(--heat-2)',
  'var(--heat-3)',
  'var(--heat-4)'
]

function dayShift(dayStr: string, deltaDays: number): string {
  const ms = Date.parse(`${dayStr}T00:00:00Z`) + deltaDays * 86400000
  return new Date(ms).toISOString().slice(0, 10)
}

export const AnalyticsPane: React.FC<AnalyticsPaneProps> = ({
  contextWindow,
  expanded,
  onToggleExpand,
  onOpenHandover,
  onNotify,
  refreshSignal
}) => {
  const [demo, setDemo] = useState(false)
  const [periodDays, setPeriodDays] = useState<30 | 90 | 365>(90)
  const [workspaceFilter, setWorkspaceFilter] = useState<string>('')
  const [metric, setMetric] = useState<HeatMetric>('tokens')
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  const [overview, setOverview] = useState<AnalyticsOverview | null>(null)
  const [selectedSessionId, setSelectedSessionId] = useState<string>('')
  const [sessionDetail, setSessionDetail] = useState<SessionDetailResult | null>(null)
  const [simCtxTokens, setSimCtxTokens] = useState(128400)
  const [loading, setLoading] = useState(false)

  const loadOverview = async (): Promise<void> => {
    setLoading(true)
    try {
      const ov = await window.kyson.analyticsOverview({
        days: periodDays,
        workspace: workspaceFilter || null,
        demo
      })
      setOverview(ov)
      if (ov.sessions.length > 0) {
        const stillExists = ov.sessions.some((s) => s.session_id === selectedSessionId)
        const nextId = stillExists
          ? selectedSessionId
          : (ov.sessions.find((s) => s.session_id === 'featured-session')?.session_id ??
              ov.sessions[0].session_id)
        setSelectedSessionId(nextId)
      } else {
        setSelectedSessionId('')
        setSessionDetail(null)
      }
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadOverview()
  }, [demo, periodDays, workspaceFilter, refreshSignal])

  useEffect(() => {
    if (!selectedSessionId) {
      setSessionDetail(null)
      return
    }
    void window.kyson
      .analyticsSessionDetail({ sessionId: selectedSessionId, demo })
      .then((detail) => setSessionDetail(detail))
      .catch(() => setSessionDetail(null))
  }, [selectedSessionId, demo, overview])

  const calendarData = useMemo(() => {
    if (!overview) return null
    const endExclusive = overview.to
    const daysList: string[] = []
    for (let i = 0; i < periodDays; i++) {
      const d = dayShift(endExclusive, -(periodDays - i))
      if (d >= overview.from && d < endExclusive) daysList.push(d)
    }
    const usageByDay = new Map(overview.days.map((d) => [d.day, d]))
    const actByDay = new Map(overview.activity.map((a) => [a.day, a]))

    const dayStats = daysList.map((d) => {
      const u = usageByDay.get(d)
      const a = actByDay.get(d)
      const knownTokens = (u?.reported ?? 0) + (u?.estimated ?? 0)
      const requests = u?.requests ?? 0
      const sessions = u?.sessions ?? 0
      const unknownRequests = u?.unknown_requests ?? 0
      const reported = u?.reported ?? 0
      const estimated = u?.estimated ?? 0
      const tools = a?.tools ?? 0
      const lines = (a?.added ?? 0) + (a?.removed ?? 0)
      const active = requests > 0 || tools > 0 || lines > 0
      return {
        day: d,
        tokens: knownTokens,
        reported,
        estimated,
        requests,
        sessions,
        unknownRequests,
        tools,
        lines,
        active
      }
    })

    const firstMs = daysList.length ? Date.parse(`${daysList[0]}T00:00:00Z`) : Date.now()
    const startOffset = (new Date(firstMs).getUTCDay() + 6) % 7 // Mon=0 .. Sun=6
    const weeks = Math.max(1, Math.ceil((startOffset + dayStats.length) / 7))
    const maxVal = Math.max(1, ...dayStats.map((s) => s[metric]))
    const activeDaysCount = dayStats.filter((s) => s.active).length
    const totalTools = dayStats.reduce((acc, s) => acc + s.tools, 0)

    return {
      dayStats,
      firstMs,
      startOffset,
      weeks,
      maxVal,
      activeDaysCount,
      totalTools
    }
  }, [overview, periodDays, metric])

  const handleExport = async (format: 'csv' | 'json'): Promise<void> => {
    const res = await window.kyson.analyticsExport({
      days: periodDays,
      workspace: workspaceFilter || null,
      format,
      demo
    })
    if (res.savedPath) {
      onNotify(`统计报告已导出至 ${res.savedPath}`)
    }
  }

  if (!overview || !calendarData) {
    return <div style={{ color: 'var(--muted)' }}>正在加载统计中心数据...</div>
  }

  const u = overview.usage
  const knownTotal = u.reported + u.estimated
  const coveragePct = u.requests ? (100 * u.reported_requests) / u.requests : 0
  const repPct = u.requests ? (100 * u.reported_requests) / u.requests : 0
  const estCount = u.known_requests - u.reported_requests
  const estPct = u.requests ? (100 * estCount) / u.requests : 0
  const unkPct = u.requests ? (100 * u.unknown_requests) / u.requests : 0

  const modelMaxTotal = Math.max(
    1,
    overview.models.reduce((acc, m) => acc + m.reported + m.estimated, 0)
  )

  const trendDays = calendarData.dayStats.slice(-14)
  const trendHi = Math.max(1, ...trendDays.map((d) => d.tokens))

  const visibleSessions = selectedDay
    ? overview.sessions // still show sessions in range; day filter highlights day metrics below
    : overview.sessions.slice(0, 8)

  // Context monitor values
  const ctxUsed = demo ? simCtxTokens : contextWindow.usedTokens
  const ctxCap = demo ? 200000 : contextWindow.capacityTokens
  const ctxPct =
    ctxUsed != null && ctxCap != null && ctxCap > 0 ? (ctxUsed / ctxCap) * 100 : null
  const ctxColor =
    ctxPct == null
      ? 'var(--muted)'
      : ctxPct >= 90
        ? 'var(--danger)'
        : ctxPct >= 75
          ? 'var(--warning)'
          : 'var(--primary)'

  const selectedDayInfo = selectedDay
    ? calendarData.dayStats.find((d) => d.day === selectedDay)
    : null

  return (
    <div className="analytics-root">
      {/* Controls Bar */}
      <div className="card analytics-controls">
        <div className="toolbar-group" style={{ flexWrap: 'wrap' }}>
          <button
            className={`btn ${!demo ? 'btn-active' : ''}`}
            onClick={() => {
              setSelectedDay(null)
              setDemo(false)
            }}
          >
            真实统计 (SQLite)
          </button>
          <button
            className={`btn ${demo ? 'btn-active' : ''}`}
            onClick={() => {
              setSelectedDay(null)
              setDemo(true)
            }}
          >
            演示样本 (365天)
          </button>
          {demo && <span className="badge badge-warn">SYNTHETIC DEMO · NOT BILLING DATA</span>}
        </div>

        <div className="toolbar-group" style={{ flexWrap: 'wrap' }}>
          <select
            className="select"
            value={periodDays}
            onChange={(e) => {
              setSelectedDay(null)
              setPeriodDays(Number(e.target.value) as 30 | 90 | 365)
            }}
          >
            <option value={30}>近 30 天</option>
            <option value={90}>近 90 天</option>
            <option value={365}>近 365 天</option>
          </select>

          <select
            className="select"
            value={workspaceFilter}
            onChange={(e) => setWorkspaceFilter(e.target.value)}
          >
            <option value="">全部 Workspace</option>
            {overview.workspaces.map((w) => (
              <option key={w} value={w}>
                {w}
              </option>
            ))}
          </select>

          <button className="btn" onClick={onToggleExpand} title="切换统计中心全宽视图">
            {expanded ? <Minimize2 size={13} /> : <Expand size={13} />}
            {expanded ? '收起分栏' : '全宽展开'}
          </button>
          <button className="btn" onClick={() => void loadOverview()} disabled={loading}>
            <RefreshCw size={13} /> 刷新
          </button>
          <button className="btn" onClick={() => void handleExport('csv')}>
            <Download size={13} /> CSV
          </button>
          <button className="btn" onClick={() => void handleExport('json')}>
            <Download size={13} /> JSON
          </button>
        </div>
      </div>

      {/* Section 01: KPI Cards */}
      <div className="analytics-kpis">
        <div className="kpi-card">
          <span className="kpi-label">可计算 Token 总量</span>
          <strong className="kpi-value">{compact(knownTotal)}</strong>
          <span className="kpi-sub">
            {fmt(u.unknown_requests)} 次请求缺失用量
          </span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">活跃会话数</span>
          <strong className="kpi-value">{fmt(u.sessions)}</strong>
          <span className="kpi-sub">{fmt(u.requests)} 次真实模型请求</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">终态工具调用</span>
          <strong className="kpi-value">{fmt(calendarData.totalTools)}</strong>
          <span className="kpi-sub">Workspace / 命令 / MCP</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">活跃天数</span>
          <strong className="kpi-value">{fmt(calendarData.activeDaysCount)}</strong>
          <span className="kpi-sub">最近 {periodDays} 个日历日</span>
        </div>
      </div>

      {/* Source Coverage Bar */}
      <div className="card">
        <div className="card-title">
          <span>用量来源覆盖率（Reported vs Estimated vs Unknown）</span>
          <span style={{ fontSize: 11.5, color: 'var(--muted)', fontWeight: 400 }}>
            {fmt(u.requests)} 次请求 · {coveragePct.toFixed(1)}% 服务商真实返回
          </span>
        </div>
        <div className="stacked-bar">
          <i style={{ width: `${repPct}%`, background: 'var(--primary)' }} />
          <i style={{ width: `${estPct}%`, background: 'var(--prism-iris)' }} />
          <i style={{ width: `${unkPct}%`, background: 'var(--placeholder)' }} />
        </div>
        <div className="coverage-legend">
          <span>
            <i className="dot" style={{ background: 'var(--primary)' }} />
            Reported {fmt(u.reported_requests)} 次 · {fmt(u.reported)} tokens
          </span>
          <span>
            <i className="dot" style={{ background: 'var(--prism-iris)' }} />
            Estimated {fmt(estCount)} 次 · {fmt(u.estimated)} tokens
          </span>
          <span>
            <i className="dot" style={{ background: 'var(--placeholder)' }} />
            Unknown {fmt(u.unknown_requests)} 次（不按 0 计算）
          </span>
        </div>
      </div>

      {/* Activity Calendar Heatmap */}
      <div className="card">
        <div className="card-title">
          <div>
            <span>活跃度日历热力图</span>
            <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 400, marginTop: 2 }}>
              {overview.from} — {overview.to} · {overview.timezone}
            </div>
          </div>
          <select
            className="select"
            value={metric}
            onChange={(e) => setMetric(e.target.value as HeatMetric)}
          >
            <option value="tokens">可计算 Token</option>
            <option value="requests">模型请求数</option>
            <option value="sessions">活跃会话数</option>
            <option value="tools">工具调用数</option>
            <option value="lines">代码变更行数</option>
          </select>
        </div>

        <div className="heat-scroll">
          <div
            className="heat-grid"
            style={{
              gridTemplateColumns: `30px repeat(${calendarData.weeks}, minmax(11px, 1fr))`
            }}
          >
            {['Mon', '', 'Wed', '', 'Fri', '', 'Sun'].map((lbl, idx) => (
              <span
                key={idx}
                className="heat-daylabel"
                style={{ gridColumn: 1, gridRow: idx + 2 }}
              >
                {lbl}
              </span>
            ))}

            {Array.from({ length: calendarData.weeks }).map((_, wIdx) => {
              const dt = new Date(
                calendarData.firstMs + (wIdx * 7 - calendarData.startOffset) * 86400000
              )
              const prevDt = new Date(
                calendarData.firstMs + ((wIdx - 1) * 7 - calendarData.startOffset) * 86400000
              )
              const mo = dt.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
              const prevMo = prevDt.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
              if (wIdx > 0 && mo === prevMo) return null
              return (
                <span
                  key={`m-${wIdx}`}
                  className="heat-monthlabel"
                  style={{ gridColumn: wIdx + 2, gridRow: 1 }}
                >
                  {mo}
                </span>
              )
            })}

            {calendarData.dayStats.map((d, idx) => {
              const v = d[metric]
              const level =
                v === 0 ? 0 : Math.min(4, Math.ceil((4 * v) / calendarData.maxVal))
              const col = Math.floor((idx + calendarData.startOffset) / 7) + 2
              const row = ((idx + calendarData.startOffset) % 7) + 2
              const isSelected = selectedDay === d.day
              return (
                <button
                  key={d.day}
                  type="button"
                  className={`heat-cell ${isSelected ? 'selected' : ''}`}
                  style={{
                    gridColumn: col,
                    gridRow: row,
                    background: HEAT_PALETTE[level],
                    boxShadow:
                      metric === 'tokens' && d.unknownRequests > 0
                        ? 'inset 0 -2px 0 #f59e0b'
                        : undefined
                  }}
                  title={`${d.day} · ${fmt(v)} ${metric} · ${d.unknownRequests} missing`}
                  onClick={() => setSelectedDay((cur) => (cur === d.day ? null : d.day))}
                />
              )
            })}
          </div>
        </div>

        <div className="heat-footer">
          <span>
            {selectedDayInfo
              ? `${selectedDayInfo.day}：${fmt(selectedDayInfo.tokens)} tokens · ${selectedDayInfo.requests} 请求 · ${selectedDayInfo.tools} 工具 · +${selectedDayInfo.lines} 行变更 · ${selectedDayInfo.unknownRequests} 缺失`
              : '点击格子查看当天明细（底部琥珀色横线代表当天存在 unknown 缺失请求）'}
          </span>
          <div className="heat-legend">
            <span>Less</span>
            {HEAT_PALETTE.map((c) => (
              <i key={c} style={{ background: c }} />
            ))}
            <span>More</span>
            {selectedDay && (
              <button
                className="btn"
                style={{ padding: '2px 7px', fontSize: 11 }}
                onClick={() => setSelectedDay(null)}
              >
                清除日期
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Trend & Model Mix */}
      <div className="analytics-two">
        <div className="card">
          <div className="card-title">
            <span>每日 Token 趋势（最近 14 天）</span>
            <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 400 }}>
              主色=Reported · 紫晶=Estimated
            </span>
          </div>
          <svg viewBox="0 0 620 185" style={{ width: '100%', height: 'auto', display: 'block' }}>
            <defs>
              <linearGradient id="trend-rep-grad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--prism-cobalt)" />
                <stop offset="100%" stopColor="var(--primary)" />
              </linearGradient>
              <linearGradient id="trend-est-grad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--prism-iris)" />
                <stop offset="100%" stopColor="var(--prism-coral)" stopOpacity="0.85" />
              </linearGradient>
            </defs>
            {[0, 1, 2, 3, 4].map((k) => {
              const y = 148 - k * 30
              return (
                <g key={k}>
                  <line x1="54" x2="608" y1={y} y2={y} stroke="var(--border-subtle)" />
                  <text
                    x="48"
                    y={y + 4}
                    textAnchor="end"
                    fontSize="10"
                    fill="var(--muted)"
                  >
                    {compact(Math.round((trendHi * k) / 4))}
                  </text>
                </g>
              )
            })}
            {trendDays.map((d, i) => {
              const x = 62 + i * 39
              const hRep = (d.reported / trendHi) * 120
              const hEst = (d.estimated / trendHi) * 120
              return (
                <g key={d.day}>
                  <rect
                    x={x}
                    y={148 - hRep}
                    width="24"
                    height={hRep}
                    rx="3"
                    fill="url(#trend-rep-grad)"
                  >
                    <title>{`${d.day} reported: ${fmt(d.reported)}`}</title>
                  </rect>
                  <rect
                    x={x}
                    y={148 - hRep - hEst}
                    width="24"
                    height={hEst}
                    rx="3"
                    fill="url(#trend-est-grad)"
                  >
                    <title>{`${d.day} estimated: ${fmt(d.estimated)}`}</title>
                  </rect>
                  <text
                    x={x + 12}
                    y="167"
                    textAnchor="middle"
                    fontSize="9.5"
                    fill="var(--muted)"
                  >
                    {d.day.slice(5)}
                  </text>
                </g>
              )
            })}
          </svg>
        </div>

        <div className="card">
          <div className="card-title">
            <span>模型用量分布</span>
            <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 400 }}>
              Reported + Estimated
            </span>
          </div>
          {overview.models.length === 0 ? (
            <div style={{ color: 'var(--muted)' }}>当前区间尚无模型请求记录。</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {overview.models.map((m) => {
                const vol = m.reported + m.estimated
                const pct = (100 * vol) / modelMaxTotal
                return (
                  <div key={`${m.provider}:${m.model}`}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                      <strong>
                        {m.model}{' '}
                        <span style={{ color: 'var(--muted)', fontWeight: 400 }}>({m.provider})</span>
                      </strong>
                      <span className="mono">
                        {compact(vol)} · {pct.toFixed(1)}%
                      </span>
                    </div>
                    <div className="model-track">
                      <i style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>

      {/* Section 02: Sessions Table & Session Detail */}
      <div className="card">
        <div className="card-title">
          <span>会话用量排行与逐请求下钻</span>
          <select
            className="select"
            value={selectedSessionId}
            onChange={(e) => setSelectedSessionId(e.target.value)}
            style={{ maxWidth: 280 }}
          >
            {overview.sessions.length === 0 && <option value="">无会话</option>}
            {overview.sessions.slice(0, 50).map((s) => (
              <option key={s.session_id} value={s.session_id}>
                {(s.title || s.session_id).slice(0, 36)} · {compact(s.reported + s.estimated)}
              </option>
            ))}
          </select>
        </div>

        <div className="tbl-wrap">
          <table className="analytics-table">
            <thead>
              <tr>
                <th>会话</th>
                <th>Workspace</th>
                <th>请求数</th>
                <th>Reported</th>
                <th>Estimated</th>
                <th>Unknown</th>
              </tr>
            </thead>
            <tbody>
              {visibleSessions.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', color: 'var(--muted)' }}>
                    当前条件下无模型请求记录（可启动一次 Mock 闭环或切换到「演示样本」预览）
                  </td>
                </tr>
              ) : (
                visibleSessions.map((s) => (
                  <tr
                    key={s.session_id}
                    className={s.session_id === selectedSessionId ? 'row-active' : ''}
                    onClick={() => setSelectedSessionId(s.session_id)}
                    style={{ cursor: 'pointer' }}
                  >
                    <td>{s.title || s.session_id}</td>
                    <td>{s.workspace_id || '—'}</td>
                    <td>{fmt(s.requests)}</td>
                    <td style={{ color: 'var(--success)' }}>{fmt(s.reported)}</td>
                    <td style={{ color: 'var(--primary)' }}>{fmt(s.estimated)}</td>
                    <td style={{ color: 'var(--warning)' }}>{fmt(s.unknown_requests)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {sessionDetail && (
          <div style={{ marginTop: 14, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
              <strong>
                会话明细 · {sessionDetail.title}
              </strong>
              <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                {sessionDetail.sessionId} · {sessionDetail.workspaceId}
              </span>
            </div>

            <div className="analytics-kpis" style={{ marginBottom: 10 }}>
              <div className="kpi-card">
                <span className="kpi-label">会话可计算 Token</span>
                <strong className="kpi-value" style={{ fontSize: 20 }}>
                  {fmt(sessionDetail.usage.reported + sessionDetail.usage.estimated)}
                </strong>
                <span className="kpi-sub">
                  Input {fmt(sessionDetail.usage.input_tokens)} / Output{' '}
                  {fmt(sessionDetail.usage.output_tokens)}
                </span>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">实际请求次数</span>
                <strong className="kpi-value" style={{ fontSize: 20 }}>
                  {fmt(sessionDetail.usage.requests)}
                </strong>
                <span className="kpi-sub">{fmt(sessionDetail.usage.unknown_requests)} 次缺失</span>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">工具调用</span>
                <strong className="kpi-value" style={{ fontSize: 20 }}>
                  {fmt(sessionDetail.tools)}
                </strong>
                <span className="kpi-sub">本地与 MCP 终态事件</span>
              </div>
              <div className="kpi-card">
                <span className="kpi-label">代码变更行数</span>
                <strong className="kpi-value" style={{ fontSize: 20 }}>
                  +{fmt(sessionDetail.added)} / −{fmt(sessionDetail.removed)}
                </strong>
                <span className="kpi-sub">已审批落盘 Diff 统计</span>
              </div>
            </div>

            <div className="tbl-wrap" style={{ maxHeight: 220 }}>
              <table className="analytics-table">
                <thead>
                  <tr>
                    <th>轮次</th>
                    <th>模型</th>
                    <th>来源</th>
                    <th>Input</th>
                    <th>Output</th>
                    <th>Cached</th>
                    <th>Total</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {sessionDetail.rounds.map((r, idx) => (
                    <tr key={r.request_id}>
                      <td>Round {String(idx + 1).padStart(2, '0')}</td>
                      <td>{r.model}</td>
                      <td>
                        <span
                          className={`badge ${
                            r.source === 'reported'
                              ? 'badge-ok'
                              : r.source === 'estimated'
                                ? ''
                                : 'badge-warn'
                          }`}
                        >
                          {r.source}
                        </span>
                      </td>
                      <td>{fmt(r.input_tokens)}</td>
                      <td>{fmt(r.output_tokens)}</td>
                      <td>{fmt(r.cached_read)}</td>
                      <td>{fmt(r.total_tokens)}</td>
                      <td>{r.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Section 03: Single-Request Context Window Monitor */}
      <div className="card">
        <div className="card-title">
          <div>
            <span>当前上下文容量监控（单次请求窗口，非历史累计）</span>
            <div style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 400, marginTop: 2 }}>
              {demo ? '演示模拟 200K 上下文窗口' : contextWindow.note}
            </div>
          </div>
          <button className="btn" onClick={onOpenHandover}>
            生成接力检查点
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginTop: 6 }}>
          <ContextVial contextWindow={contextWindow} overridePercent={ctxPct} />
          <div style={{ flex: 1 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', margin: '4px 0 8px' }}>
              <div>
                <strong style={{ fontSize: 22 }} className="mono">
                  {fmt(ctxUsed)}
                </strong>{' '}
                <span style={{ color: 'var(--muted)' }}>/ {ctxCap != null ? fmt(ctxCap) : '未知上限'} tokens</span>
              </div>
              <strong style={{ fontSize: 22, color: ctxColor }} className="mono">
                {ctxPct != null ? `${ctxPct.toFixed(1)}%` : '—'}
              </strong>
            </div>

            <div className="context-track">
              <i
                style={{
                  width: `${ctxPct != null ? Math.min(100, ctxPct) : 0}%`,
                  background: ctxColor
                }}
              />
              <b className="ctx-mark" style={{ left: '75%' }} title="Warning 75%" />
              <b className="ctx-mark" style={{ left: '90%' }} title="Compress / Handover 90%" />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--muted)' }}>
              <span>0</span>
              <span>警告 75%</span>
              <span>建议接力 / 压缩 90%</span>
              <span>100%</span>
            </div>

            {demo && (
              <input
                type="range"
                min={0}
                max={220000}
                step={100}
                value={simCtxTokens}
                onChange={(e) => setSimCtxTokens(Number(e.target.value))}
                style={{ width: '100%', marginTop: 10, accentColor: 'var(--primary)' }}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
