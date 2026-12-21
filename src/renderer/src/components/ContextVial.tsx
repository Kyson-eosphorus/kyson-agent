import React, { useId } from 'react'
import type { ContextWindowMetrics } from '../../../shared/analyticsTypes'

interface ContextVialProps {
  contextWindow: ContextWindowMetrics
  compact?: boolean
  onClick?: () => void
  overridePercent?: number | null
}

export const ContextVial: React.FC<ContextVialProps> = ({
  contextWindow,
  compact = false,
  onClick,
  overridePercent
}) => {
  const uid = useId().replace(/:/g, '')
  const rawPct = overridePercent !== undefined ? overridePercent : contextWindow.percent
  const hasPct = rawPct !== null && Number.isFinite(rawPct)
  const clampedPct = hasPct ? Math.max(0, Math.min(100, rawPct!)) : 0

  const tone =
    !hasPct
      ? 'var(--muted)'
      : clampedPct >= 90
        ? 'var(--prism-coral)'
        : clampedPct >= 75
          ? 'var(--prism-amber)'
          : 'var(--prism-cobalt)'

  const toneSecondary =
    !hasPct
      ? 'var(--border)'
      : clampedPct >= 90
        ? '#ef4444'
        : clampedPct >= 75
          ? '#f59e0b'
          : 'var(--prism-iris)'

  if (compact) {
    // 14x20 capsule vial with shallow-water surface
    const fillY = 18 - (clampedPct / 100) * 14
    const label = hasPct
      ? `${clampedPct.toFixed(1)}%`
      : contextWindow.usedTokens != null
        ? `${contextWindow.usedTokens.toLocaleString()}t`
        : '—'

    return (
      <button
        type="button"
        className="vial-compact-btn"
        onClick={onClick}
        title={`${contextWindow.note}${
          contextWindow.usedTokens != null
            ? ` (${contextWindow.usedTokens.toLocaleString()} tokens)`
            : ''
        }`}
      >
        <svg width="14" height="20" viewBox="0 0 14 20" aria-hidden="true">
          <defs>
            <clipPath id={`vial-clip-${uid}`}>
              <rect x="2" y="2" width="10" height="16" rx="5" />
            </clipPath>
            <linearGradient id={`vial-grad-${uid}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={toneSecondary} stopOpacity="0.92" />
              <stop offset="100%" stopColor={tone} stopOpacity="0.98" />
            </linearGradient>
          </defs>
          {/* Frosted Vessel Interior */}
          <rect x="2" y="2" width="10" height="16" rx="5" fill="var(--code-bg)" />
          {hasPct && (
            <g clipPath={`url(#vial-clip-${uid})`}>
              <rect
                x="1"
                y={fillY}
                width="12"
                height="18"
                fill={`url(#vial-grad-${uid})`}
              />
              <path
                className="vial-wave-a"
                d={`M 0 ${fillY} Q 6 ${fillY - 1.5} 12 ${fillY} T 24 ${fillY} T 36 ${fillY} L 36 22 L 0 22 Z`}
                fill={toneSecondary}
                fillOpacity="0.55"
              />
            </g>
          )}
          {/* Tick marks at 75% and 90% */}
          <line x1="9" y1="7.5" x2="11.5" y2="7.5" stroke="var(--muted)" strokeOpacity="0.5" strokeWidth="0.7" />
          <line x1="9" y1="5" x2="11.5" y2="5" stroke="var(--warning)" strokeOpacity="0.7" strokeWidth="0.7" />
          {/* Glass Rim & Specular Highlight */}
          <rect
            x="2"
            y="2"
            width="10"
            height="16"
            rx="5"
            fill="none"
            stroke="var(--border-strong)"
            strokeWidth="1"
          />
          <line x1="4.5" y1="4.5" x2="4.5" y2="15.5" stroke="#ffffff" strokeOpacity="0.28" strokeWidth="1" strokeLinecap="round" />
        </svg>
        <span className="mono">{label}</span>
      </button>
    )
  }

  // Full vertical optical vial for Analytics Monitor (36x76)
  const fullFillY = 70 - (clampedPct / 100) * 62
  return (
    <svg width="38" height="76" viewBox="0 0 38 76" aria-hidden="true" style={{ flexShrink: 0 }}>
      <defs>
        <clipPath id={`vial-full-${uid}`}>
          <rect x="5" y="4" width="28" height="68" rx="14" />
        </clipPath>
        <linearGradient id={`vial-full-grad-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={toneSecondary} stopOpacity="0.9" />
          <stop offset="100%" stopColor={tone} stopOpacity="0.98" />
        </linearGradient>
      </defs>
      <rect x="5" y="4" width="28" height="68" rx="14" fill="var(--code-bg)" />
      {hasPct && (
        <g clipPath={`url(#vial-full-${uid})`}>
          <rect
            x="3"
            y={fullFillY}
            width="32"
            height="72"
            fill={`url(#vial-full-grad-${uid})`}
          />
          <path
            className="vial-wave-a"
            d={`M 0 ${fullFillY} Q 6 ${fullFillY - 3} 12 ${fullFillY} T 24 ${fullFillY} T 36 ${fullFillY} T 48 ${fullFillY} T 60 ${fullFillY} L 60 80 L 0 80 Z`}
            fill={toneSecondary}
            fillOpacity="0.55"
          />
          <path
            className="vial-wave-b"
            d={`M 0 ${fullFillY + 1} Q 6 ${fullFillY + 3} 12 ${fullFillY + 1} T 24 ${fullFillY + 1} T 36 ${fullFillY + 1} T 48 ${fullFillY + 1} T 60 ${fullFillY + 1} L 60 80 L 0 80 Z`}
            fill={tone}
            fillOpacity="0.5"
          />
        </g>
      )}
      {/* 75% and 90% warning rings */}
      <line x1="25" y1="20.5" x2="32.5" y2="20.5" stroke="var(--warning)" strokeWidth="1" strokeOpacity="0.8" />
      <line x1="25" y1="10.2" x2="32.5" y2="10.2" stroke="var(--danger)" strokeWidth="1" strokeOpacity="0.85" />
      <rect
        x="5"
        y="4"
        width="28"
        height="68"
        rx="14"
        fill="none"
        stroke="var(--border-strong)"
        strokeWidth="1.25"
      />
      <line
        x1="11"
        y1="12"
        x2="11"
        y2="62"
        stroke="#ffffff"
        strokeOpacity="0.24"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  )
}
