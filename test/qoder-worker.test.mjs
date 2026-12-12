import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { QoderWorkerManager } from '../dist/qoderWorker.js';
import { releaseEmptyCwd } from '../dist/process.js';

const posix = { skip: process.platform === 'win32' ? 'uses a POSIX executable fixture' : false };
const request = { timeoutMs: 6000 };
const GOOD_TEXT = 'feat: 添加拆包测试 🧪';

async function eventually(read, predicate) {
  const deadline = Date.now() + 6000;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail('The expected worker state did not arrive');
}

async function fixture(options, use) {
  const dir = await mkdtemp(join(tmpdir(), 'aic-worker-test-'));
  const executable = join(dir, 'qoder-test');
  const trace = join(dir, 'trace.jsonl');
  const pidEvents = [];
  const manager = new QoderWorkerManager({ ...options, onWorkerPid: (pid) => pidEvents.push(pid) });
  try {
    await writeFile(trace, '');
    await writeFile(executable, String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
const mode = args[args.indexOf('--input-format') + 1];
const model = args[args.indexOf('--model') + 1];
const output = ${JSON.stringify(GOOD_TEXT)};
const trace = (type, info = {}) => fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ type, mode, pid: process.pid, ...info }) + '\n');
const write = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const assistant = (text, stop = 'end_turn') => ({
  type: 'assistant',
  message: { stop_reason: stop, content: [{ type: 'thinking', thinking: 'ignored' }, { type: 'text', text }] },
});
trace('spawn', { args, model, cwd: process.cwd(), cwdFiles: fs.readdirSync(process.cwd()), identity: process.env.AI_COMMIT_CLI_WORKER_IDENTITY });
if (mode === 'stream-json' && model === 'startup-error') {
  process.stderr.write('Not logged in · Please run /login\n', () => process.exit(1));
}
if (model === 'delayed-close') {
  process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200));
}
function respond(prompt) {
  trace('prompt', { length: prompt.length, testKind: prompt.slice(0, 8) });
  if (prompt === 'hang') return;
  if (prompt === 'bad') {
    write({ type: 'result', subtype: 'error_during_execution', errors: ['temporarily unavailable'] });
    return;
  }
  if (mode === 'text') {
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'fix: 单次生成' }));
    return;
  }
  write({ ...assistant('wrong response'), isApiErrorMessage: true });
  write({ type: 'system', subtype: 'model_queue_status', status: 'queued', queue_count: 17, wait_time_ms: 1500 });
  write({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 4, retry_delay_ms: 500 });
  if (prompt === 'flood') process.stdout.write(Buffer.alloc(300_000, 120).toString() + '\n');
  const frame = Buffer.from(JSON.stringify(assistant(output)) + '\n');
  const emojiOffset = frame.indexOf(Buffer.from('🧪'));
  process.stdout.write(frame.subarray(0, emojiOffset + 1));
  setTimeout(() => process.stdout.write(frame.subarray(emojiOffset + 1)), 15);
}
if (mode === 'stream-json') {
  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const data = JSON.parse(line);
    if (data.type === 'control_request') {
      trace('initialize', data);
      write({
        type: 'control_response',
        response: {
          subtype: model === 'legacy' ? 'error' : 'success',
          request_id: data.request_id,
        },
      });
    } else if (data.type === 'user') {
      respond(data.message.content);
    }
  });
} else {
  let prompt = '';
  process.stdin.setEncoding('utf8').on('data', (chunk) => { prompt += chunk; });
  process.stdin.on('end', () => respond(prompt));
}
`, { mode: 0o700 });
    const history = async () => (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    await use({ manager, target: { executable, model: 'test-model' }, history, pidEvents });
  } finally {
    manager.dispose();
    await manager.waitForExit();
    await Promise.all([rm(dir, { recursive: true, force: true }), releaseEmptyCwd()]);
  }
}

test('warm qoder generation initializes without a prompt and settles on split UTF-8 end_turn before close', posix, async () => {
  await fixture({ workerIdentity: 'fixture-identity' }, async ({ manager, target, history, pidEvents }) => {
    target.model = 'delayed-close';
    manager.prewarm(target);
    assert.equal(await manager.waitWarmReady(target, 6000), true);
    assert.equal(manager.getState(), 'ready');

    const [spawn, init] = await history();
    assert.deepEqual(init.request, { subtype: 'initialize', skills: [] });
    assert.equal(init.request_id, 'init_0');
    assert.deepEqual((await history()).map((entry) => entry.type), ['spawn', 'control_request']);
    assert.equal(spawn.identity, 'fixture-identity');
    assert.match(spawn.cwd, /ai-commit-cli-empty-/);
    assert.deepEqual(spawn.cwdFiles, []);
    assert.equal(spawn.args[spawn.args.indexOf('--tools') + 1], '');
    assert.equal(spawn.args[spawn.args.indexOf('--thinking') + 1], 'disabled');
    assert.equal(spawn.args[spawn.args.indexOf('--max-output-tokens') + 1], '96');
    assert.equal(spawn.args.includes('--include-partial-messages'), false);

    const statuses = [];
    const text = await manager.generate(target, 'flood', { ...request, onStatus: (status) => statuses.push(status) });
    assert.equal(text, GOOD_TEXT);
    assert.match(statuses[0], /17 人.*2 秒/);
    assert.match(statuses[1], /2\/4/);
    assert.deepEqual(pidEvents, [spawn.pid], 'return the text while the child is still exiting');
    assert.equal(await manager.waitWarmReady(target, 6000), true);
    const starts = pidEvents.filter((pid) => pid !== undefined);
    assert.equal(starts.length, 2);
    assert.notEqual(starts[0], starts[1]);
    assert.deepEqual(pidEvents, [starts[0], undefined, starts[1]]);
    assert.equal((await history()).filter((entry) => entry.type === 'prompt').length, 1);
  });
});

test('custom rules can use the provider output limit in cold and warm modes', posix, async () => {
  await fixture({}, async ({ manager, target, history }) => {
    const customTarget = { ...target, useProviderOutputLimit: true };
    assert.equal(await manager.generate(customTarget, 'custom', { ...request, keepWarm: false }), 'fix: 单次生成');
    manager.prewarm(target);
    assert.equal(await manager.waitWarmReady(target, 6000), true);
    manager.prewarm(customTarget);
    assert.equal(await manager.waitWarmReady(customTarget, 6000), true);
    const starts = (await history()).filter((entry) => entry.type === 'spawn');
    assert.deepEqual(starts.map((entry) => entry.mode), ['text', 'stream-json', 'stream-json']);
    assert.deepEqual(starts.map((entry) => entry.args.includes('--max-output-tokens')), [false, true, false]);
  });
});

test('one-shot fallback uses text stdin for large prompts and does not retry rejected initialization per click', posix, async () => {
  await fixture({}, async ({ manager, target, history }) => {
    target.model = 'legacy';
    manager.prewarm(target);
    assert.equal(await manager.waitWarmReady(target, 6000), false);

    const prompt = '添加'.repeat(50_000);
    assert.equal(await manager.generate(target, prompt, request), 'fix: 单次生成');
    assert.equal(await manager.generate(target, 'again', request), 'fix: 单次生成');
    assert.equal(manager.getState(), 'cold');
    const entries = await history();
    assert.deepEqual(entries.filter((entry) => entry.type === 'spawn').map((entry) => entry.mode), [
      'stream-json', 'text', 'text',
    ]);
    assert.deepEqual(entries.filter((entry) => entry.type === 'prompt').map((entry) => entry.length), [100_000, 5]);
    assert.equal(entries.some((entry) => entry.args?.includes(prompt)), false);
  });
});

test('disabling keepWarm starts a one-shot process and leaves no warm worker', posix, async () => {
  await fixture({}, async ({ manager, target, history, pidEvents }) => {
    assert.equal(await manager.generate(target, 'one shot', { ...request, keepWarm: false }), 'fix: 单次生成');
    await manager.waitForExit();
    const entries = await history();
    assert.deepEqual(entries.map((entry) => entry.type), ['spawn', 'prompt']);
    assert.equal(entries[0].mode, 'text');
    assert.deepEqual(pidEvents, [entries[0].pid, undefined]);
    assert.equal(manager.getState(), 'cold');
  });
});

test('editor activity does not repeatedly launch Qoder after a warm startup failure', posix, async () => {
  await fixture({}, async ({ manager, target, history }) => {
    target.model = 'startup-error';
    manager.prewarm(target);
    assert.equal(await manager.waitWarmReady(target, 6000), false);

    manager.prewarm(target);
    assert.equal(await manager.waitWarmReady(target, 6000), false);
    assert.equal(await manager.generate(target, 'requested manually', request), 'fix: 单次生成');
    assert.deepEqual((await history()).filter((entry) => entry.type === 'spawn').map((entry) => entry.mode), [
      'stream-json', 'text',
    ]);
  });
});

test('warm process expires after an idle period and on age or wall-clock drift', posix, async () => {
  let wall = 0;
  let monotonic = 0;
  await fixture({
    idleTtlMs: 250,
    maxWorkerAgeMs: 500,
    wallTime: () => wall,
    monotonicTime: () => monotonic,
  }, async ({ manager, target, pidEvents }) => {
    manager.prewarm(target);
    assert.equal(await manager.waitWarmReady(target, 6000), true);
    const first = pidEvents[0];
    wall += 550;
    monotonic += 550;
    manager.prewarm(target);
    assert.equal(await manager.waitWarmReady(target, 6000), true);
    const second = pidEvents.at(-1);
    assert.notEqual(second, first);

    wall += 45_000;
    manager.prewarm(target);
    assert.equal(await manager.waitWarmReady(target, 6000), true);
    const third = pidEvents.at(-1);
    assert.notEqual(third, second);
    await eventually(() => manager.getState(), (state) => state === 'cold');
    await manager.waitForExit();
    assert.deepEqual(pidEvents, [first, undefined, second, undefined, third, undefined]);
  });
});

test('cancellation and provider errors leave the generation queue usable', posix, async () => {
  await fixture({}, async ({ manager, target, history }) => {
    manager.prewarm(target);
    assert.equal(await manager.waitWarmReady(target, 6000), true);
    const running = new AbortController();
    const queued = new AbortController();
    const first = assert.rejects(manager.generate(target, 'hang', { ...request, signal: running.signal }), /cancel active/);
    const second = assert.rejects(manager.generate(target, 'never', { ...request, signal: queued.signal }), /cancel queued/);

    await eventually(history, (events) => events.some((event) => event.testKind === 'hang'));
    queued.abort(new Error('cancel queued'));
    await second;
    running.abort(new Error('cancel active'));
    await first;
    assert.equal(await manager.waitWarmReady(target, 6000), true);
    await assert.rejects(manager.generate(target, 'bad', request), /temporarily unavailable/);
    assert.equal(await manager.waitWarmReady(target, 6000), true);
    assert.equal(await manager.generate(target, 'good', request), GOOD_TEXT);
    assert.equal((await history()).some((event) => event.testKind === 'never'), false);
  });
});
