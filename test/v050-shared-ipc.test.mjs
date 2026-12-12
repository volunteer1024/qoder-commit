import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const posix = {
  skip: process.platform === 'win32' ? 'uses a POSIX executable fixture' : false,
  timeout: 30_000,
};

async function eventually(read, expected, message) {
  const deadline = performance.now() + 9_000;
  do {
    const result = await read();
    if (expected(result)) return result;
    await delay(20);
  } while (performance.now() < deadline);
  assert.fail(message);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

class Window {
  child;
  requests = new Map();
  statuses = new Map();
  sequence = 0;

  constructor(executable, dir) {
    this.child = fork(new URL('./fixtures/ipc-window.cjs', import.meta.url), [executable], {
      env: { ...process.env, AI_COMMIT_CLI_IPC_DIR: dir },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    this.exited = once(this.child, 'exit');
    this.child.on('message', item => {
      if (item.status) {
        this.statuses.set(item.id, [...(this.statuses.get(item.id) ?? []), item.status]);
        return;
      }
      const pending = this.requests.get(item.id);
      this.requests.delete(item.id);
      if (item.error) pending?.reject(Object.assign(new Error(item.error), { name: item.name }));
      else pending?.resolve(item.value);
    });
    this.child.once('exit', () => {
      for (const pending of this.requests.values()) pending.reject(new Error('Test window exited'));
      this.requests.clear();
    });
  }

  request(operation, options = {}) {
    const id = ++this.sequence;
    const result = new Promise((resolve, reject) => {
      this.requests.set(id, { resolve, reject });
      this.child.send({ id, operation, ...options }, error => {
        if (error) reject(error);
      });
    });
    return { id, result };
  }

  call(operation, options) {
    return this.request(operation, options).result;
  }

  async close() {
    if (this.child.connected) await this.call('close');
    await this.exited;
  }
}

async function fixture(use) {
  const dir = await mkdtemp(join('/tmp', 'aic-ipc-'));
  const ipcDir = join(dir, 'ipc');
  const executable = join(dir, 'qoder-test');
  const trace = join(dir, 'trace.jsonl');
  const unlock = join(dir, 'unlock');
  const windows = [];
  await mkdir(ipcDir, { mode: 0o700 });
  await writeFile(trace, '');
  const history = async () => (await readFile(trace, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  const waitPrompt = (value) => eventually(history,
    events => events.some(event => event.prompt === value), `CLI never received ${value}`);
  const cleanup = () => eventually(async () =>
    Promise.all(['leader.lock', 's.sock', 'worker.json'].map(name => exists(join(ipcDir, name)))),
    entries => entries.every(entry => !entry), 'leader left IPC state behind');
  try {
    await writeFile(executable, String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const traceFile = ${JSON.stringify(trace)};
const unlock = ${JSON.stringify(unlock)};
const trace = (type, extra = {}) => fs.appendFileSync(traceFile, JSON.stringify({
  type, pid: process.pid, cwd: process.cwd(), ...extra
}) + '\n');
const write = value => process.stdout.write(JSON.stringify(value) + '\n');
const result = prompt => write({ type: 'result', subtype: 'success', result: 'feat: 处理' + prompt });
const mode = process.argv[process.argv.indexOf('--input-format') + 1];
setInterval(() => {}, 1000);
trace('start', { mode });
process.on('exit', () => trace('exit'));
process.on('SIGTERM', () => process.exit(0));
function respond(prompt) {
  trace('prompt', { prompt });
  write({ type: 'system', subtype: 'model_queue_status', status: 'queued', queue_count: 5, wait_time_ms: 1000 });
  if (prompt === 'hang') return;
  if (prompt === 'failover' && fs.readFileSync(traceFile, 'utf8').split('\n')
      .filter(line => line.includes('"prompt":"failover"')).length === 1) return;
  if (prompt === 'gate') {
    const poll = setInterval(() => {
      if (!fs.existsSync(unlock)) return;
      clearInterval(poll);
      result(prompt);
    }, 10);
    return;
  }
  result(prompt);
}
if (mode === 'stream-json') {
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const value = JSON.parse(line);
    if (value.type === 'control_request') {
      write({ type: 'control_response', response: { subtype: 'success', request_id: value.request_id } });
    } else if (value.type === 'user') respond(value.message.content);
  });
} else {
  let prompt = '';
  process.stdin.setEncoding('utf8').on('data', chunk => { prompt += chunk; });
  process.stdin.on('end', () => respond(prompt));
}
`, { mode: 0o700 });
    const window = () => {
      const value = new Window(executable, ipcDir);
      windows.push(value);
      return value;
    };
    await use({ window, history, waitPrompt, ipcDir, cleanup, unlock: () => writeFile(unlock, '') });
  } finally {
    for (const item of windows) {
      if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill('SIGKILL');
    }
    await Promise.all(windows.map(item => item.exited));
    const entries = (await history()).filter(event => event.type === 'start');
    for (const event of entries) {
      if (alive(event.pid)) {
        try { process.kill(-event.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    }
    const workspaces = [...new Set(entries.map(event => event.cwd))]
      .filter(cwd => basename(cwd).startsWith('ai-commit-cli-empty-'));
    await Promise.all([dir, ...workspaces].map(cwd => rm(cwd, { recursive: true, force: true })));
  }
}

test('three processes share one warm worker and run queued requests in FIFO order', posix, async () => {
  await fixture(async ({ window, history, waitPrompt, cleanup, unlock }) => {
    const windows = [window(), window(), window()];
    await Promise.all(windows.map(item => item.call('prewarm')));
    assert.deepEqual(await Promise.all(windows.map(item => item.call('ready'))), [true, true, true]);
    const initialStarts = (await history()).filter(event => event.type === 'start');
    assert.equal(initialStarts.length, 1);

    const first = windows[0].request('generate', { prompt: 'gate' });
    await waitPrompt('gate');
    const second = windows[1].request('generate', { prompt: 'second' });
    await eventually(() => windows[1].statuses.get(second.id) ?? [],
      messages => messages.some(message => /等待其他窗口/.test(message)), 'second was not queued');
    const third = windows[2].request('generate', { prompt: 'third' });
    await eventually(() => windows[2].statuses.get(third.id) ?? [],
      messages => messages.some(message => /等待其他窗口/.test(message)), 'third was not queued');
    assert.equal((await history()).filter(event => event.type === 'start').length, 1);
    await unlock();
    assert.deepEqual(await Promise.all([first.result, second.result, third.result]),
      ['feat: 处理gate', 'feat: 处理second', 'feat: 处理third']);
    assert.deepEqual((await history()).filter(event => event.type === 'prompt').map(event => event.prompt),
      ['gate', 'second', 'third']);
    assert.match(windows[0].statuses.get(first.id).join(' '), /5 人/);

    await Promise.all(windows.map(item => item.close()));
    await cleanup();
    assert.equal((await history()).filter(event => event.type === 'start').some(event => alive(event.pid)), false);
  });
});

test('queued and running requests can be canceled without interrupting other windows', posix, async () => {
  await fixture(async ({ window, history, waitPrompt, cleanup }) => {
    const leader = window();
    const follower = window();
    await leader.call('prewarm');
    assert.equal(await leader.call('ready'), true);
    const active = leader.request('generate', { prompt: 'hang' });
    const activeRejected = assert.rejects(active.result, { name: 'AbortError' });
    await waitPrompt('hang');
    const queued = follower.request('generate', { prompt: 'never' });
    const queuedRejected = assert.rejects(queued.result, { name: 'AbortError' });
    await eventually(() => follower.statuses.get(queued.id) ?? [],
      messages => messages.some(message => /等待其他窗口/.test(message)), 'request never queued');

    await follower.call('cancel', { request: queued.id });
    await queuedRejected;
    await leader.call('cancel', { request: active.id });
    await activeRejected;
    assert.equal(await follower.call('generate', { prompt: 'survives' }), 'feat: 处理survives');
    assert.equal((await history()).some(event => event.prompt === 'never'), false);

    await follower.close();
    await leader.close();
    await cleanup();
  });
});

test('follower retries an active request after leader SIGKILL and reclaims the abandoned worker', posix, async () => {
  await fixture(async ({ window, history, waitPrompt, cleanup, ipcDir }) => {
    const [leader, follower, contender] = [window(), window(), window()];
    await leader.call('prewarm');
    await follower.call('prewarm');
    await contender.call('prewarm');
    assert.equal(await follower.call('ready'), true);
    const lock = join(ipcDir, 'leader.lock');
    const before = JSON.parse(await readFile(lock, 'utf8'));
    assert.equal(before.pid, leader.child.pid);

    const request = follower.request('generate', { prompt: 'failover' });
    const events = await waitPrompt('failover');
    const worker = events.find(event => event.prompt === 'failover').pid;
    leader.child.kill('SIGKILL');
    await leader.exited;
    assert.equal(await request.result, 'feat: 处理failover');
    assert.match(follower.statuses.get(request.id).join(' '), /正在重新连接/);
    const after = JSON.parse(await readFile(lock, 'utf8'));
    assert.ok([follower.child.pid, contender.child.pid].includes(after.pid));
    assert.equal(alive(worker), false);
    assert.deepEqual((await history()).filter(event => event.prompt === 'failover').map(event => event.pid)
      .filter(pid => pid === worker), [worker]);

    const current = after.pid === follower.child.pid ? follower : contender;
    const other = current === follower ? contender : follower;
    await other.close();
    await current.close();
    await cleanup();
  });
});

test('disabling heat in a follower preserves the leader preference and idle workers exit with the last window', posix, async () => {
  await fixture(async ({ window, history, cleanup }) => {
    const [leader, follower] = [window(), window()];
    await leader.call('prewarm');
    await follower.call('prewarm');
    assert.equal(await leader.call('ready'), true);
    await follower.call('clear');
    assert.equal(await leader.call('state'), 'ready');
    assert.equal(await follower.call('generate', { prompt: 'cold', keepWarm: false }), 'feat: 处理cold');
    assert.equal(await leader.call('ready'), true);
    assert.deepEqual((await history()).filter(event => event.type === 'start').map(event => event.mode),
      ['stream-json', 'text', 'stream-json']);

    await follower.close();
    await leader.call('clear');
    await eventually(() => leader.call('state'), state => state === 'cold', 'worker stayed warm after explicit clear');
    await leader.close();
    await cleanup();
    assert.equal((await history()).filter(event => event.type === 'start').some(event => alive(event.pid)), false);
  });
});

test('contenders advance past a dead eviction owner and elect only one successor', posix, async () => {
  await fixture(async ({ window, history, cleanup, ipcDir }) => {
    const deadWindow = window();
    const deadPid = deadWindow.child.pid;
    await deadWindow.close();
    const owner = { pid: deadPid, token: randomUUID(), createdAt: Date.now() };
    const suffix = createHash('sha256').update(owner.token + ':' + owner.token).digest('hex').slice(0, 32);
    const ticket = join(ipcDir, 'leader.evict-' + suffix);
    await Promise.all([
      writeFile(join(ipcDir, 'leader.lock'), JSON.stringify(owner), { mode: 0o600 }),
      writeFile(ticket, JSON.stringify({ ...owner, token: randomUUID() }), { mode: 0o600 }),
    ]);
    const contestants = [window(), window(), window()];
    await Promise.all(contestants.map(item => item.call('prewarm')));
    assert.deepEqual(await Promise.all(contestants.map(item => item.call('ready'))), [true, true, true]);
    assert.equal((await history()).filter(event => event.type === 'start').length, 1);
    assert.equal(await exists(ticket), false);
    await Promise.all(contestants.map(item => item.close()));
    await cleanup();
  });
});
