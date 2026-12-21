import React, { useId } from 'react'

export const KysonLogo: React.FC<{ size?: number }> = ({ size = 20 }) => {
  const uid = useId().replace(/:/g, '')
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <defs>
        <linearGradient id={`prism-stroke-${uid}`} x1="8" y1="8" x2="56" y2="56" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4c8df6" />
          <stop offset="42%" stopColor="#9b72cb" />
          <stop offset="76%" stopColor="#d96570" />
          <stop offset="100%" stopColor="#f2b84b" />
        </linearGradient>
        <linearGradient id={`prism-fill-${uid}`} x1="10" y1="6" x2="54" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="rgba(76,141,246,0.22)" />
          <stop offset="100%" stopColor="rgba(155,114,203,0.08)" />
        </linearGradient>
      </defs>
      <rect
        x="4"
        y="4"
        width="56"
        height="56"
        rx="15"
        fill={`url(#prism-fill-${uid})`}
        stroke={`url(#prism-stroke-${uid})`}
        strokeWidth="2.5"
      />
      <polygon
        points="32,12 52,32 32,52 12,32"
        stroke={`url(#prism-stroke-${uid})`}
        strokeWidth="2"
        strokeOpacity="0.72"
      />
      {/* Crisp geometric K */}
      <rect x="21" y="19" width="4.8" height="26" rx="2" fill="currentColor" />
      <polygon points="27,32 41,19 45,22.2 30.5,35" fill="#4c8df6" />
      <polygon points="28.5,30 45,42.5 41,45.5 26,34" fill="#9b72cb" />
    </svg>
  )
}
