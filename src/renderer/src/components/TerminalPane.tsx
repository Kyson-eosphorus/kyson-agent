import React, { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'

const DARK_TERM_THEME = {
  background: '#09090b',
  foreground: '#f2f2f5',
  cursor: '#5b89d6',
  selectionBackground: 'rgba(91, 137, 214, 0.28)'
}

const LIGHT_TERM_THEME = {
  background: '#edf2f9',
  foreground: '#0f172a',
  cursor: '#2563eb',
  selectionBackground: 'rgba(37, 99, 235, 0.22)'
}

export const TerminalPane: React.FC<{ active: boolean; isLight?: boolean }> = ({
  active,
  isLight = false
}) => {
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
      theme: isLight ? LIGHT_TERM_THEME : DARK_TERM_THEME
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
    if (termRef.current) {
      termRef.current.options.theme = isLight ? LIGHT_TERM_THEME : DARK_TERM_THEME
    }
  }, [isLight])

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
          background: 'var(--code-bg)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 10,
          padding: 8,
          overflow: 'hidden',
          boxShadow: 'var(--elevation-1)'
        }}
      />
    </div>
  )
}
