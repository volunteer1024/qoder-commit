import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { QoderWorkerManager, sameTarget, type QoderTarget } from './qoderWorker';

type State = ReturnType<QoderWorkerManager['getState']>;
type GenerateOptions = Parameters<QoderWorkerManager['generate']>[2];
type Frame = Record<string, unknown>;
type Owner = { pid: number; token: string; createdAt: number };
type WarmPreference = { target: QoderTarget; sequence: number };
type Peer = {
  socket: net.Socket;
  authenticated: boolean;
  warm?: WarmPreference;
  tasks: Map<string, AbortController>;
};
type Job = {
  peer: Peer;
  id: string;
  target: QoderTarget;
  prompt: string;
  deadline: number;
  keepWarm: boolean;
  controller: AbortController;
};
type Pending = {
  finish: (error?: Error, frame?: Frame) => void;
  onStatus?: (message: string) => void;
};
type Connection = { socket: net.Socket; pending: Map<string, Pending> };

const MAX_FRAME_CHARS = 1024 * 1024;
const MAX_REQUEST_TIME = 180_000;
const CONNECT_DEADLINE = 4_000;
const WORKER_ENV = 'AI_COMMIT_CLI_WORKER_IDENTITY';
// v2 workers use the per-request rules instead of the original fixed Chinese system prompt.
const IPC_VERSION = 'v2';
const execFileAsync = promisify(execFile);

class ConnectionLostError extends Error {}
class RequestCanceledError extends Error {
  constructor() {
    super('提交信息生成已取消');
    this.name = 'AbortError';
  }
}

export function resolveIpcPaths() {
  const uid = process.getuid?.();
  const name = `aic-qoder-${uid ?? 'user'}-${IPC_VERSION}`;
  const override = process.env.AI_COMMIT_CLI_IPC_DIR;
  let dir = path.resolve(override || path.join(os.tmpdir(), name));
  if (process.platform !== 'win32' && Buffer.byteLength(path.join(dir, 's.sock')) > 96) {
    const suffix = override ? `-${createHash('sha256').update(dir).digest('hex').slice(0, 12)}` : '';
    dir = path.join('/tmp', name + suffix);
  }
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()
      || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) {
    throw new Error('Qoder Commit 的 IPC 目录必须属于当前用户且仅允许该用户访问。');
  }
  const pipeHash = createHash('sha256').update(fs.realpathSync(dir)).digest('hex');
  return {
    socket: process.platform === 'win32' ? `\\\\.\\pipe\\aic-qoder-${pipeHash}-${IPC_VERSION}` : path.join(dir, 's.sock'),
    lock: path.join(dir, 'leader.lock'),
    eviction: path.join(dir, 'leader.evict'),
    worker: path.join(dir, 'worker.json'),
  };
}

type IpcPaths = ReturnType<typeof resolveIpcPaths>;

function isTarget(value: unknown): value is QoderTarget {
  return typeof value === 'object' && value !== null
    && 'executable' in value && typeof value.executable === 'string' && value.executable.length > 0
    && 'model' in value && typeof value.model === 'string'
    && (!('useProviderOutputLimit' in value) || value.useProviderOutputLimit === true);
}

function isWorkerState(value: unknown): value is State {
  return value === 'warming' || value === 'ready' || value === 'busy' || value === 'cold';
}

function send(socket: net.Socket, frame: Frame): void {
  if (!socket.destroyed && socket.writable) {
    if (socket.writableLength > MAX_FRAME_CHARS) {
      socket.destroy();
    } else {
      socket.write(JSON.stringify(frame) + '\n');
    }
  }
}

function readFrames(socket: net.Socket, onFrame: (frame: Frame) => void): void {
  let buffered = '';
  socket.setEncoding('utf8').on('data', (chunk: string) => {
    buffered += chunk;
    let newline = buffered.indexOf('\n');
    while (newline !== -1 && !socket.destroyed) {
      if (newline > MAX_FRAME_CHARS) {
        socket.destroy();
        return;
      }
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
        socket.destroy();
        return;
      }
      onFrame(frame as Frame);
      newline = buffered.indexOf('\n');
    }
    if (buffered.length > MAX_FRAME_CHARS) socket.destroy();
  });
}

function readRecord(file: string): Frame | undefined {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) return undefined;
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof value === 'object' && value !== null) return value as Frame;
  } catch {
    // The owner can be finishing the write or removing an old record.
  }
  return undefined;
}

function validPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff;
}

function readOwner(file: string): Owner | undefined {
  const value = readRecord(file);
  if (value && validPid(value.pid) && typeof value.token === 'string' && value.token.length > 0
      && typeof value.createdAt === 'number') {
    return { pid: value.pid, token: value.token, createdAt: value.createdAt };
  }
  return undefined;
}

function dead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function staleIdentity(file: string): string | undefined {
  const owner = readOwner(file);
  if (owner) return dead(owner.pid) ? owner.token : undefined;
  try {
    const stat = fs.lstatSync(file);
    if (Date.now() - stat.mtimeMs > 1_500) return `${stat.dev}:${stat.ino}:${stat.mtimeMs}`;
  } catch {
    // No lock remains to evict.
  }
}

function unlink(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function claim(file: string): Owner | undefined {
  const owner = { pid: process.pid, token: randomUUID(), createdAt: Date.now() };
  let fd: number;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw error;
  }
  try {
    fs.writeFileSync(fd, JSON.stringify(owner));
  } catch (error) {
    unlink(file);
    throw error;
  } finally {
    fs.closeSync(fd);
  }
  return owner;
}

function release(file: string, token: string): void {
  if (readOwner(file)?.token === token) unlink(file);
}

function elect(paths: IpcPaths): Owner | undefined {
  const owner = claim(paths.lock);
  if (owner) return owner;
  const staleLeader = staleIdentity(paths.lock);
  if (!staleLeader) return undefined;

  // Advance past abandoned eviction tickets without ever unlinking a successor
  // that another contender may have just acquired.
  let previous = staleLeader;
  const abandoned: string[] = [];
  while (abandoned.length < 64) {
    const suffix = createHash('sha256').update(staleLeader + ':' + previous).digest('hex').slice(0, 32);
    const ticket = paths.eviction + '-' + suffix;
    const eviction = claim(ticket);
    if (!eviction) {
      const staleTicket = staleIdentity(ticket);
      if (!staleTicket) return undefined;
      previous = staleTicket;
      abandoned.push(ticket);
      continue;
    }
    try {
      if (staleIdentity(paths.lock) !== staleLeader) return undefined;
      if (process.platform !== 'win32') {
        const original = fs.lstatSync(paths.socket, { throwIfNoEntry: false });
        if (original?.isSocket()) unlink(paths.socket);
      }
      unlink(paths.lock);
      const next = claim(paths.lock);
      for (const oldTicket of abandoned) unlink(oldTicket);
      return next;
    } finally {
      release(ticket, eviction.token);
    }
  }
}

async function isOwnedWorker(pid: number, identity: string): Promise<boolean> {
  try {
    if (process.platform === 'linux') {
      const procDir = `/proc/${pid}`;
      const stat = fs.statSync(procDir);
      if (stat.uid !== process.getuid?.()) return false;
      const status = fs.readFileSync(path.join(procDir, 'stat'), 'utf8');
      const fields = status.slice(status.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[2]) !== pid) return false;
      const env = fs.readFileSync(path.join(procDir, 'environ'), 'utf8');
      return env.split('\0').includes(`${WORKER_ENV}=${identity}`);
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('/bin/ps', ['eww', '-p', String(pid), '-o', 'uid=,pgid=,command='], {
        timeout: 500,
        maxBuffer: 1024 * 1024,
      });
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)/.exec(stdout);
      return Number(match?.[1]) === process.getuid?.()
        && Number(match?.[2]) === pid
        && match?.[3].split(/\s+/).includes(`${WORKER_ENV}=${identity}`) === true;
    }
  } catch {
    // The process already exited or cannot be authenticated.
  }
  return false;
}

async function recoverOldWorker(paths: IpcPaths): Promise<void> {
  const old = readRecord(paths.worker);
  if (!old || !validPid(old.pid) || typeof old.identity !== 'string'
      || !/^[0-9a-f-]{36}$/.test(old.identity)) {
    unlink(paths.worker);
    return;
  }
  await stopOldWorker(old.pid, old.identity);
  unlink(paths.worker);
}

async function stopOldWorker(pid: number, identity: string): Promise<void> {
  if (!await isOwnedWorker(pid, identity)) return;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      return;
    }
    await delay(signal === 'SIGTERM' ? 300 : 100);
    if (!await isOwnedWorker(pid, identity)) return;
  }
  throw new Error('无法清理上一个窗口的 Qoder CLI 进程。');
}

class QoderIpcServer {
  private readonly peers = new Set<Peer>();
  private readonly worker: QoderWorkerManager;
  private readonly server: net.Server;
  private readonly queue: Job[] = [];
  private busy = false;
  private closed = false;
  private sequence = 0;
  private target?: QoderTarget;
  private broadcasted = '';

  constructor(private readonly paths: IpcPaths, private readonly owner: Owner) {
    const workerIdentity = randomUUID();
    this.worker = new QoderWorkerManager({
      onStateChange: () => this.broadcast(),
      workerIdentity,
      onWorkerPid: (pid) => {
        try {
          if (pid !== undefined) {
            fs.writeFileSync(paths.worker, JSON.stringify({ pid, identity: workerIdentity }), { mode: 0o600 });
          } else {
            unlink(paths.worker);
          }
        } catch {
          // A running process is still tracked by the origin window.
        }
      },
    });
    this.server = net.createServer((socket) => this.accept(socket));
  }

  async listen(): Promise<void> {
    await recoverOldWorker(this.paths);
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.paths.socket, () => {
        this.server.removeListener('error', reject);
        this.server.unref();
        resolve();
      });
    });
  }

  async dispose(): Promise<void> {
    this.closed = true;
    for (const peer of this.peers) {
      send(peer.socket, { type: 'closing' });
      this.disconnect(peer);
      peer.socket.destroySoon();
    }
    const close = this.server.listening
      ? new Promise<void>((resolve) => this.server.close(() => resolve()))
      : Promise.resolve();
    this.worker.dispose();
    await this.worker.waitForExit();
    await close;
    release(this.paths.lock, this.owner.token);
  }

  private accept(socket: net.Socket): void {
    socket.unref();
    socket.on('error', () => socket.destroy());
    const peer: Peer = { socket, authenticated: false, tasks: new Map() };
    this.peers.add(peer);
    const handshake = setTimeout(() => socket.destroy(), 2_000);
    handshake.unref();
    socket.once('close', () => {
      clearTimeout(handshake);
      this.disconnect(peer);
    });
    readFrames(socket, (frame) => {
      if (!peer.authenticated) {
        if (frame.type !== 'hello' || frame.token !== this.owner.token) {
          socket.destroy();
          return;
        }
        clearTimeout(handshake);
        peer.authenticated = true;
        send(socket, { type: 'hello_ack', ...this.stateFrame() });
      } else {
        this.receive(peer, frame);
      }
    });
  }

  private disconnect(peer: Peer): void {
    if (!this.peers.delete(peer)) return;
    for (const id of peer.tasks.keys()) this.cancel(peer, id);
    if (peer.warm) this.reconcileWarmth();
  }

  private stateFrame(): Frame {
    return { state: this.busy ? 'busy' : this.worker.getState(), target: this.target };
  }

  private broadcast(): void {
    if (this.closed) return;
    const frame = this.stateFrame();
    const key = JSON.stringify(frame);
    if (this.broadcasted === key) return;
    this.broadcasted = key;
    for (const peer of this.peers) {
      if (peer.authenticated) send(peer.socket, { type: 'state', ...frame });
    }
  }

  private reconcileWarmth(touch = false): void {
    if (this.closed || this.busy) return;
    let preferred: WarmPreference | undefined;
    for (const peer of this.peers) {
      if (peer.warm && (!preferred || peer.warm.sequence > preferred.sequence)) preferred = peer.warm;
    }
    const changed = !sameTarget(this.target, preferred?.target);
    this.target = preferred?.target;
    if (!this.target) this.worker.disposeWorker();
    else if (changed || touch) this.worker.prewarm(this.target);
    this.broadcast();
  }

  private reply(peer: Peer, id: string, frame: Frame): void {
    send(peer.socket, { ...frame, id });
  }

  private cancel(peer: Peer, id: string): void {
    const controller = peer.tasks.get(id);
    if (!controller) return;
    controller.abort();
    peer.tasks.delete(id);
    const index = this.queue.findIndex((job) => job.peer === peer && job.id === id);
    if (index !== -1) this.queue.splice(index, 1);
  }

  private receive(peer: Peer, frame: Frame): void {
    const { type, id, target, timeoutMs } = frame;
    if (typeof id !== 'string' || id.length > 128) return;
    if (type === 'cancel') {
      this.cancel(peer, id);
      return;
    }
    if (peer.tasks.has(id)) return;
    if (type === 'ping') {
      this.reply(peer, id, { type: 'ack', ...this.stateFrame() });
      return;
    }
    if (type === 'dispose_worker') {
      peer.warm = undefined;
      this.reconcileWarmth();
      this.reply(peer, id, { type: 'ack' });
      return;
    }
    if (type === 'prewarm' && isTarget(target)) {
      peer.warm = { target, sequence: ++this.sequence };
      this.reconcileWarmth(true);
      this.reply(peer, id, { type: 'ack' });
      return;
    }
    if ((type !== 'generate' && type !== 'wait_warm_ready') || !isTarget(target)
        || typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)
        || timeoutMs < 1 || timeoutMs > MAX_REQUEST_TIME) {
      this.reply(peer, id, { type: 'error', message: '无效的 Qoder IPC 请求。' });
      return;
    }
    const controller = new AbortController();
    if (type === 'wait_warm_ready') {
      peer.tasks.set(id, controller);
      void this.worker.waitWarmReady(target, timeoutMs, controller.signal).then(
        (ready) => this.reply(peer, id, { type: 'ack', ready }),
        () => this.reply(peer, id, { type: 'ack', ready: false }),
      ).finally(() => peer.tasks.delete(id));
      return;
    }
    if (typeof frame.prompt !== 'string' || frame.prompt.length > 300_000 || this.queue.length >= 128) {
      this.reply(peer, id, { type: 'error', message: 'Qoder 请求过大或队列已满。' });
      return;
    }
    peer.tasks.set(id, controller);
    const job: Job = {
      peer, id, target, controller, prompt: frame.prompt, deadline: performance.now() + timeoutMs,
      keepWarm: frame.keepWarm !== false,
    };
    peer.warm = job.keepWarm ? { target, sequence: ++this.sequence } : undefined;
    this.queue.push(job);
    if (this.busy) this.reply(peer, id, { type: 'status', message: '等待其他窗口的提交信息生成完成…' });
    void this.runQueue();
  }

  private async runQueue(): Promise<void> {
    if (this.busy || this.closed) return;
    this.busy = true;
    this.broadcast();
    try {
      while (!this.closed) {
        const job = this.queue.shift();
        if (!job) break;
        const { id, target, peer, controller } = job;
        const budget = Math.floor(job.deadline - performance.now());
        try {
          if (budget <= 0) throw new Error('等待 Qoder CLI 超时。');
          this.target = target;
          const text = await this.worker.generate(target, job.prompt, {
            timeoutMs: budget,
            signal: controller.signal,
            keepWarm: job.keepWarm,
            onStatus: (message) => this.reply(peer, id, { type: 'status', message }),
          });
          if (!controller.signal.aborted) this.reply(peer, id, { type: 'result', text });
        } catch (error) {
          if (!controller.signal.aborted) {
            this.reply(peer, id, { type: 'error', message: error instanceof Error ? error.message : String(error) });
          }
        } finally {
          peer.tasks.delete(id);
        }
      }
    } finally {
      this.busy = false;
      this.reconcileWarmth(true);
    }
  }
}

export class SharedQoderWorkerClient {
  private connection?: Connection;
  private connecting?: Promise<Connection>;
  private leader?: QoderIpcServer;
  private paths?: IpcPaths;
  private disposed = false;
  private disposal?: Promise<void>;
  private desired?: QoderTarget;
  private currentTarget?: QoderTarget;
  private state: State = 'cold';
  private reconnect?: NodeJS.Timeout;

  getState(): State {
    if (this.state !== 'busy' && this.desired && !sameTarget(this.desired, this.currentTarget)) return 'cold';
    return this.state;
  }

  async prewarm(target: QoderTarget): Promise<void> {
    this.desired = target;
    const connection = await this.connect();
    if (this.desired !== target) return;
    await this.request(connection, { type: 'prewarm', target }, CONNECT_DEADLINE);
  }

  async disposeWorker(): Promise<void> {
    this.desired = undefined;
    clearTimeout(this.reconnect);
    const connection = this.connection ?? await this.connecting?.catch(() => undefined);
    if (connection && !this.desired) {
      await this.request(connection, { type: 'dispose_worker' }, CONNECT_DEADLINE);
    }
  }

  async waitWarmReady(target: QoderTarget, timeoutMs = 30_000, signal?: AbortSignal): Promise<boolean> {
    if (timeoutMs < 1 || signal?.aborted || this.disposed) return false;
    const start = performance.now();
    try {
      const connection = await this.connectForRequest(timeoutMs, signal);
      const budget = Math.min(MAX_REQUEST_TIME, Math.floor(timeoutMs - (performance.now() - start)));
      if (budget < 1 || signal?.aborted) return false;
      const result = await this.request(connection, { type: 'wait_warm_ready', target, timeoutMs: budget },
        budget, signal);
      return result.ready === true;
    } catch {
      return false;
    }
  }

  async generate(target: QoderTarget, prompt: string, options: GenerateOptions): Promise<string> {
    const deadline = performance.now() + options.timeoutMs;
    // Record the preference before connecting so failover can restore it.
    this.desired = options.keepWarm === false ? undefined : target;
    for (let attempt = 0; ; attempt++) {
      if (options.signal?.aborted) throw new RequestCanceledError();
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1) throw new Error('等待 Qoder CLI 超时。');
      try {
        const connection = await this.connectForRequest(remaining, options.signal);
        const budget = Math.min(MAX_REQUEST_TIME, Math.floor(deadline - performance.now()));
        if (budget < 1) throw new Error('等待 Qoder CLI 超时。');
        const frame = await this.request(connection, {
          type: 'generate', target, prompt, timeoutMs: budget, keepWarm: options.keepWarm,
        }, budget, options.signal, options.onStatus);
        if (typeof frame.text !== 'string') throw new Error('Qoder IPC 返回了无效结果。');
        return frame.text;
      } catch (error) {
        if (!(error instanceof ConnectionLostError) || attempt >= 3 || this.disposed) throw error;
        options.onStatus?.('正在重新连接 Qoder CLI…');
        await delay(100 + Math.floor(Math.random() * 61));
      }
    }
  }

  dispose(): Promise<void> {
    this.disposal ??= this.close();
    return this.disposal;
  }

  private async close(): Promise<void> {
    this.disposed = true;
    this.desired = undefined;
    clearTimeout(this.reconnect);
    this.connection?.socket.destroy();
    await this.connecting?.catch(() => undefined);
    this.connection?.socket.destroy();
    await this.leader?.dispose();
  }

  private connect(): Promise<Connection> {
    if (this.disposed) return Promise.reject(new RequestCanceledError());
    if (this.connection && !this.connection.socket.destroyed) return Promise.resolve(this.connection);
    this.connecting ??= this.open().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private connectForRequest(timeoutMs: number, signal?: AbortSignal): Promise<Connection> {
    if (signal?.aborted) return Promise.reject(new RequestCanceledError());
    return new Promise<Connection>((resolve, reject) => {
      const finish = (error?: unknown, connection?: Connection) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        if (connection) resolve(connection);
        else reject(error);
      };
      const cancel = () => finish(new RequestCanceledError());
      const timer = setTimeout(() => finish(new Error('等待 Qoder CLI 超时。')), timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      this.connect().then((connection) => finish(undefined, connection), (error: unknown) => finish(error));
    });
  }

  private async open(): Promise<Connection> {
    const paths = this.paths ??= resolveIpcPaths();
    const deadline = performance.now() + CONNECT_DEADLINE;
    while (!this.disposed && performance.now() < deadline) {
      const owner = readOwner(paths.lock);
      if (owner) {
        const connection = await this.openSocket(paths.socket, owner.token);
        if (connection) {
          if (this.disposed) {
            connection.socket.destroy();
            break;
          }
          this.connection = connection;
          return connection;
        }
      }
      const elected = elect(paths);
      if (elected) {
        const leader = new QoderIpcServer(paths, elected);
        try {
          await leader.listen();
          this.leader = leader;
          continue;
        } catch (error) {
          await leader.dispose();
          throw error;
        }
      }
      await delay(60 + Math.floor(Math.random() * 51));
    }
    throw new ConnectionLostError('无法连接当前窗口共享的 Qoder CLI。');
  }

  private openSocket(endpoint: string, token: string): Promise<Connection | undefined> {
    return new Promise((resolve) => {
      const socket = net.createConnection(endpoint);
      const connection: Connection = { socket, pending: new Map() };
      const handshake = setTimeout(() => socket.destroy(), 400);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => {
        clearTimeout(handshake);
        resolve(undefined);
        this.onClose(connection);
      });
      socket.once('connect', () => send(socket, { type: 'hello', token }));
      readFrames(socket, (frame) => {
        if (frame.type === 'hello_ack') {
          clearTimeout(handshake);
          this.updateState(frame);
          socket.unref();
          resolve(connection);
        } else {
          this.receive(connection, frame);
        }
      });
    });
  }

  private onClose(connection: Connection): void {
    for (const pending of connection.pending.values()) {
      pending.finish(new ConnectionLostError('与共享 Qoder CLI 的连接已中断。'));
    }
    if (this.connection !== connection) return;
    this.connection = undefined;
    this.currentTarget = undefined;
    this.state = 'cold';
    if (this.desired && !this.disposed) {
      this.reconnect = setTimeout(() => {
        const desired = this.desired;
        if (desired) void this.prewarm(desired).catch(() => {});
      }, 100 + Math.floor(Math.random() * 61));
      this.reconnect.unref();
    }
  }

  private updateState(frame: Frame): void {
    if (isWorkerState(frame.state)) this.state = frame.state;
    this.currentTarget = isTarget(frame.target) ? frame.target : undefined;
  }

  private receive(connection: Connection, frame: Frame): void {
    if (frame.type === 'state' || frame.type === 'warm_target') {
      this.updateState(frame);
    } else if (frame.type === 'closing') {
      connection.socket.destroy();
    } else if (typeof frame.id === 'string') {
      const pending = connection.pending.get(frame.id);
      if (!pending) return;
      if (frame.type === 'status' && typeof frame.message === 'string') pending.onStatus?.(frame.message);
      if (frame.type === 'ack' || frame.type === 'result') pending.finish(undefined, frame);
      if (frame.type === 'error') pending.finish(new Error(String(frame.message ?? 'Qoder 生成失败。')));
    }
  }

  private request(connection: Connection, frame: Frame, timeoutMs: number,
    signal?: AbortSignal, onStatus?: (message: string) => void): Promise<Frame> {
    if (signal?.aborted || this.disposed) return Promise.reject(new RequestCanceledError());
    if (connection.socket.destroyed) return Promise.reject(new ConnectionLostError('与共享 Qoder CLI 的连接已中断。'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, response?: Frame) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        connection.pending.delete(id);
        if (connection.pending.size === 0) connection.socket.unref();
        if (response) resolve(response);
        else reject(error);
      };
      const cancel = () => {
        send(connection.socket, { type: 'cancel', id });
        finish(new RequestCanceledError());
      };
      const timer = setTimeout(() => {
        send(connection.socket, { type: 'cancel', id });
        finish(new Error('等待 Qoder CLI 超时。'));
      }, timeoutMs);
      signal?.addEventListener('abort', cancel, { once: true });
      connection.pending.set(id, { finish, onStatus });
      connection.socket.ref();
      send(connection.socket, { ...frame, id });
    });
  }
}
