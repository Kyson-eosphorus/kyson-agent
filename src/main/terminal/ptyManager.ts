import { ChildProcess, spawn } from 'child_process'
import { EventEmitter } from 'events'

interface PtyLike {
  write: (data: string) => void
  resize: (cols: number, rows: number) => void
  kill: () => void
  isRealPty: boolean
}

export class PtyManager extends EventEmitter {
  private session: PtyLike | null = null
  private cwd: string

  constructor(cwd: string) {
    super()
    this.cwd = cwd
  }

  start(cwd?: string): { isRealPty: boolean } {
    this.dispose()
    if (cwd) this.cwd = cwd

    const shell = process.platform === 'win32' ? 'powershell.exe' : 'bash'
    try {
      // Dynamic require so tests or fallback platforms never fail at import time
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const nodePty = require('@lydell/node-pty') as {
        spawn: (
          file: string,
          args: string[],
          opts: { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv }
        ) => {
          onData: (cb: (data: string) => void) => void
          onExit: (cb: (e: { exitCode: number }) => void) => void
          write: (data: string) => void
          resize: (cols: number, rows: number) => void
          kill: () => void
        }
      }
      const ptyProc = nodePty.spawn(shell, process.platform === 'win32' ? ['-NoLogo'] : [], {
        name: 'xterm-256color',
        cols: 96,
        rows: 26,
        cwd: this.cwd,
        env: process.env
      })
      ptyProc.onData((data) => this.emit('data', data))
      ptyProc.onExit((e) => this.emit('exit', e.exitCode))
      this.session = {
        write: (d) => ptyProc.write(d),
        resize: (c, r) => ptyProc.resize(c, r),
        kill: () => ptyProc.kill(),
        isRealPty: true
      }
      return { isRealPty: true }
    } catch {
      const child: ChildProcess = spawn(shell, process.platform === 'win32' ? ['-NoLogo', '-NoExit'] : [], {
        cwd: this.cwd,
        env: process.env,
        windowsHide: true
      })
      child.stdout?.on('data', (d: Buffer) => this.emit('data', d.toString('utf8')))
      child.stderr?.on('data', (d: Buffer) => this.emit('data', d.toString('utf8')))
      child.on('exit', (code) => this.emit('exit', code ?? 0))
      this.session = {
        write: (d) => {
          child.stdin?.write(d)
        },
        resize: () => {
          // no-op in fallback mode
        },
        kill: () => {
          child.kill()
        },
        isRealPty: false
      }
      return { isRealPty: false }
    }
  }

  write(data: string): void {
    this.session?.write(data)
  }

  resize(cols: number, rows: number): void {
    if (cols > 0 && rows > 0) {
      this.session?.resize(cols, rows)
    }
  }

  dispose(): void {
    if (this.session) {
      try {
        this.session.kill()
      } catch {
        // ignore
      }
      this.session = null
    }
  }
}
