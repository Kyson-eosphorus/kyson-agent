import { ChildProcess, spawn } from 'child_process'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'

export interface CommandRunResult {
  command: string
  cwd: string
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  cancelled: boolean
  logPath: string
  durationMs: number
}

export class CommandRunner {
  private active = new Map<string, ChildProcess>()
  private cancelledIds = new Set<string>()

  async run(params: {
    callId: string
    command: string
    absCwd: string
    workspaceRoot: string
    timeoutSec: number
  }): Promise<CommandRunResult> {
    const { callId, command, absCwd, workspaceRoot, timeoutSec } = params
    const started = Date.now()
    const logsDir = join(workspaceRoot, '.kyson-agent', 'logs')
    mkdirSync(logsDir, { recursive: true })
    const logPath = join(logsDir, `${callId.replace(/[^a-zA-Z0-9_-]/g, '_')}.log`)

    return new Promise((resolvePromise) => {
      const isWin = process.platform === 'win32'
      const shellCmd = isWin ? 'powershell.exe' : '/bin/sh'
      const shellArgs = isWin
        ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command]
        : ['-c', command]

      const child = spawn(shellCmd, shellArgs, {
        cwd: absCwd,
        windowsHide: true,
        env: process.env
      })
      this.active.set(callId, child)

      let stdout = ''
      let stderr = ''
      let timedOut = false
      let finished = false

      const timer = setTimeout(() => {
        if (finished) return
        timedOut = true
        this.terminateProcessTree(child)
      }, Math.max(1, timeoutSec) * 1000)

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })

      const finalize = (exitCode: number | null): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        this.active.delete(callId)
        const cancelled = this.cancelledIds.delete(callId)
        const fullLog =
          `# Command: ${command}\n# CWD: ${absCwd}\n# ExitCode: ${exitCode}\n` +
          `# TimedOut: ${timedOut}\n# Cancelled: ${cancelled}\n\n` +
          `--- STDOUT ---\n${stdout}\n\n--- STDERR ---\n${stderr}\n`
        try {
          writeFileSync(logPath, fullLog, 'utf8')
        } catch {
          // ignore log write failure
        }
        resolvePromise({
          command,
          cwd: absCwd,
          exitCode,
          stdout,
          stderr,
          timedOut,
          cancelled,
          logPath,
          durationMs: Date.now() - started
        })
      }

      child.on('error', (err) => {
        stderr += `\n${err.message}`
        finalize(1)
      })
      child.on('close', (code) => {
        finalize(code)
      })
    })
  }

  cancel(callId: string): boolean {
    const child = this.active.get(callId)
    if (!child) return false
    this.cancelledIds.add(callId)
    this.terminateProcessTree(child)
    return true
  }

  cancelAll(): void {
    for (const [id, child] of this.active.entries()) {
      this.cancelledIds.add(id)
      this.terminateProcessTree(child)
    }
  }

  private terminateProcessTree(child: ChildProcess): void {
    if (!child.pid) return
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
      } else {
        child.kill('SIGTERM')
      }
    } catch {
      try {
        child.kill()
      } catch {
        // ignore
      }
    }
  }
}
