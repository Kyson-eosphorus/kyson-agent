import React, { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'

export const TerminalPane: React.FC<{ active: boolean }> = ({ active }) => {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const [ptyMode, setPtyMode] = useState<'loading' | 'pty' | 'pipe'>('loading')

  useEffect(() => {
    if (!hostRef.current) return
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: "'Cascadia Code', Consolas, monospace",
      theme: {
        background: '#080b10',
        foreground: '#edf1f7',
        cursor: '#10b981'
      }
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(hostRef.current)
    fit.fit()
    termRef.current = term
    fitRef.current = fit

    const unsubData = window.kyson.onPtyData((data) => {
      term.write(data)
    })
    const disposable = term.onData((data) => {
      window.kyson.ptyWrite(data)
    })

    void window.kyson.ptyStart().then((res) => {
      setPtyMode(res.isRealPty ? 'pty' : 'pipe')
      fit.fit()
      window.kyson.ptyResize(term.cols, term.rows)
    })

    const ro = new ResizeObserver(() => {
      try {
        fit.fit()
        window.kyson.ptyResize(term.cols, term.rows)
      } catch {
        // ignore resize before layout
      }
    })
    ro.observe(hostRef.current)

    return () => {
      ro.disconnect()
      disposable.dispose()
      unsubData()
      term.dispose()
    }
  }, [])

  useEffect(() => {
    if (active && fitRef.current && termRef.current) {
      setTimeout(() => {
        try {
          fitRef.current?.fit()
          if (termRef.current) {
            window.kyson.ptyResize(termRef.current.cols, termRef.current.rows)
          }
        } catch {
          // ignore
        }
      }, 40)
    }
  }, [active])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ color: 'var(--muted)', fontSize: 12 }}>
          用户交互终端（与 Agent 受控 Command Runner 完全隔离）
        </span>
        <span className={`badge ${ptyMode === 'pty' ? 'badge-ok' : ''}`}>
          {ptyMode === 'pty' ? 'ConPTY 交互模式' : ptyMode === 'pipe' ? 'Pipe 兼容模式' : '启动中...'}
        </span>
      </div>
      <div
        ref={hostRef}
        style={{
          flex: 1,
          minHeight: 260,
          background: '#080b10',
          border: '1px solid var(--border)',
          borderRadius: 7,
          padding: 6,
          overflow: 'hidden'
        }}
      />
    </div>
  )
}
