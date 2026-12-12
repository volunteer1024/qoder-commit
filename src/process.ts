import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, isAbsolute, join, sep } from 'node:path';

export function getExtendedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const pathKey = process.platform === 'win32'
    ? Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'Path'
    : 'PATH';
  const additions = [join(homedir(), '.local', 'bin'), join(homedir(), '.qoder', 'bin')];
  if (process.platform === 'win32') {
    if (env.LOCALAPPDATA) additions.push(join(env.LOCALAPPDATA, 'Programs', 'qoder'));
  } else {
    additions.push('/opt/homebrew/bin', '/usr/local/bin');
  }
  const entries = (env[pathKey] ?? '').split(delimiter);
  env[pathKey] = [...new Set([...additions, ...entries].filter(isAbsolute))].join(delimiter);
  return env;
}

export function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform === 'win32') return /\.(?:exe|com)$/i.test(file);
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findExecutable(names: readonly string[], configured: string): string | undefined {
  if (configured) {
    const file = configured.startsWith('~' + sep) || configured.startsWith('~/')
      ? join(homedir(), configured.slice(2))
      : configured;
    return isAbsolute(file) && isExecutableFile(file) ? file : undefined;
  }
  const env = getExtendedEnv();
  const searchPath = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  for (const folder of searchPath.split(delimiter).filter(isAbsolute)) {
    for (const name of names) {
      const file = join(folder, process.platform === 'win32' ? name + '.exe' : name);
      if (isExecutableFile(file)) return file;
    }
  }
}

let emptyCwd: Promise<string> | undefined;

export function getEmptyCwd(): Promise<string> {
  emptyCwd ??= mkdtemp(join(tmpdir(), 'ai-commit-cli-empty-')).catch(error => {
    emptyCwd = undefined;
    throw error;
  });
  return emptyCwd;
}

export async function releaseEmptyCwd(): Promise<void> {
  const pending = emptyCwd;
  emptyCwd = undefined;
  if (pending) {
    const directory = await pending.catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function sliceUtf16Safe(value: string, n: number): string {
  if (value.length <= n) return value;
  const boundary = value.charCodeAt(n - 1);
  return value.slice(0, boundary >= 0xd800 && boundary <= 0xdbff ? n - 1 : n);
}

export function isolatedSpawnOptions(): { detached?: boolean; windowsHide: true } {
  return { detached: process.platform !== 'win32', windowsHide: true };
}

const killing = new WeakSet<ChildProcess>();

export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || killing.has(child)) return;
  killing.add(child);
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot;
    const taskkill = systemRoot && isAbsolute(systemRoot)
      ? join(systemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
    const killer = spawn(taskkill, ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killer.once('error', () => child.kill());
    killer.once('exit', code => {
      if (code !== 0 && child.exitCode === null && child.signalCode === null) child.kill();
    });
    killer.unref();
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    return;
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // The process group has already exited.
    }
  }, 300).unref();
}

interface CommandOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxStdoutChars?: number;
  input?: string;
  env?: NodeJS.ProcessEnv;
}

export function abortError(): Error {
  const error = new Error('操作已取消');
  error.name = 'AbortError';
  return error;
}

export function execCommand(executable: string, args: readonly string[], options: CommandOptions):
Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(abortError());
      return;
    }
    const child = spawn(executable, args, {
      ...isolatedSpawnOptions(),
      cwd: options.cwd,
      env: options.env ?? getExtendedEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const maxStdoutChars = options.maxStdoutChars ?? 1024 * 1024;
    const onAbort = () => finish(abortError(), true);
    const timer = setTimeout(() => {
      finish(new Error(`命令运行超时（${Math.ceil((options.timeoutMs ?? 15_000) / 1000)} 秒）`), true);
    }, options.timeoutMs ?? 15_000);
    timer.unref();

    function finish(error?: Error, stop = false): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (stop) killProcessTree(child);
      if (error) reject(error);
      else resolve({ stdout, stderr });
    }

    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (settled) return;
      stdout += chunk;
      if (stdout.length > maxStdoutChars) {
        stdout = sliceUtf16Safe(stdout, maxStdoutChars);
        finish(undefined, true);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 8192) stderr = sliceUtf16Safe(stderr + chunk, 8192);
    });
    child.once('error', error => finish(error));
    child.once('close', (code, signal) => {
      if (code === 0) finish();
      else {
        const name = basename(executable);
        const detail = stderr.trim().replace(/\s+/g, ' ').slice(0, 320);
        finish(new Error(`${name} 执行失败（${code ?? signal ?? '未知状态'}）${detail ? ' · ' + detail : ''}`));
      }
    });
    // An exited child can close stdin while an input write is still pending.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);
  });
}
