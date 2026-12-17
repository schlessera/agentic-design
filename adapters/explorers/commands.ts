import { execFile, execFileSync, type ExecFileOptions, type ExecFileSyncOptions } from 'node:child_process'
import { basename } from 'node:path'

// The disposable adapter has no access to the profile or its log writer.
// Return bounded measurements to the native runner on its existing result pipe.
let commands: object[] | undefined

export function startTimings(enabled: boolean) {
  commands = enabled ? [] : undefined
}

export function drainTimings(): object[] | undefined {
  if (!commands) return undefined
  const out = commands
  commands = []
  return out
}

export function recordBuildTiming(
  command: string,
  action: string,
  argCount: number,
  flags: string[],
  start: number,
  exitCode: number | null,
) {
  if (commands && commands.length < 16) {
    const end = performance.now()
    commands.push({
      command: basename(command),
      action: ['ci', 'install', 'build', 'run'].includes(action) ? action : 'build',
      argCount,
      flags: flags.filter(a => ['--quiet', '--ignore-scripts', '--frozen-lockfile', '--preview-only'].includes(a)),
      timeUs: Math.round((performance.timeOrigin + end) * 1000),
      durationUs: Math.round((end - start) * 1000),
      exitCode,
    })
  }
}

export function runBuildCommand(command: string, args: string[], options: ExecFileSyncOptions) {
  const start = performance.now()
  let exitCode: number | null = 0
  try { execFileSync(command, args, options) }
  catch (error) {
    exitCode = (error as { status?: number }).status ?? null
    throw error
  } finally {
    recordBuildTiming(command, args[0] ?? 'build', args.length, args, start, exitCode)
  }
}

export function runBuildCommandAsync(command: string, args: string[], options: ExecFileOptions & { cwd?: string }) {
  const start = performance.now()
  return new Promise<void>((resolve, reject) => {
    const child = execFile(command, args, { ...options, maxBuffer: 16 * 1024 * 1024 }, error => {
      const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      recordBuildTiming(command, args[0] ?? 'build', args.length, args, start, exitCode)
      if (error) reject(error)
      else resolve()
    })
    // Route subprocess output to stderr, never stdout (stdout carries the JSON result).
    child.stdout?.pipe(process.stderr)
    child.stderr?.pipe(process.stderr)
  })
}

export async function printBuild(build: () => Promise<object>) {
  if (process.env.DESIGN_BUILD_TIMINGS === '1') {
    commands = []
    delete process.env.DESIGN_BUILD_TIMINGS
  }
  try {
    const result = await build()
    const output = JSON.stringify(commands?.length ? { ...result, designCommands: commands } : result)
    // Keep diagnostics from crowding a large catalog out of the server response.
    console.log(commands?.length && Buffer.byteLength(output) >= 4 * 1024 * 1024 ? JSON.stringify(result) : output)
  } catch (error) {
    if (commands?.length) console.log(JSON.stringify({ designCommands: commands }))
    throw error
  }
}
