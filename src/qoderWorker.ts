import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { getEmptyCwd, getExtendedEnv, isolatedSpawnOptions, killProcessTree } from './process';
import { COMMIT_SYSTEM_PROMPT } from './prompt';

const HOUR_MS = 60 * 60 * 1000;
const INIT_REQUEST_ID = 'init_0';
const MAX_FRAME_CHARS = 256 * 1024;
const MAX_DIAGNOSTIC_CHARS = 1500;
const FAST_SETTINGS = JSON.stringify({
    disableAllHooks: true,
    enabledPlugins: {},
    skills: { enabled: false },
    plugins: { autoUpdate: false },
});

export interface QoderTarget {
    executable: string;
    model: string;
    useProviderOutputLimit?: true;
}

export type QoderWorkerState = 'cold' | 'warming' | 'ready' | 'busy';

interface ManagerOptions {
    idleTtlMs?: number;
    maxWorkerAgeMs?: number;
    initializeTimeoutMs?: number;
    wallTime?: () => number;
    monotonicTime?: () => number;
    onStateChange?: () => void;
    onWorkerPid?: (pid: number | undefined) => void;
    workerIdentity?: string;
}

interface GenerateOptions {
    timeoutMs: number;
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
    keepWarm?: boolean;
}

interface WarmSlot {
    target: QoderTarget;
    createdAt: number;
    createdMonotonicAt: number;
    start?: Promise<QoderSession | undefined>;
    session?: QoderSession;
}

export class StreamInitUnsupportedError extends Error {
    constructor() {
        super('当前 qodercli 未完成 stream-json 初始化');
        this.name = 'StreamInitUnsupportedError';
    }
}

export function sameTarget(a?: QoderTarget, b?: QoderTarget): boolean {
    return a?.executable === b?.executable && a?.model === b?.model &&
        a?.useProviderOutputLimit === b?.useProviderOutputLimit;
}

function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function readText(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function assistantText(message: Record<string, unknown>): string {
    if (!Array.isArray(message.content)) return readText(message.content);
    let text = '';
    for (const value of message.content) {
        const block = record(value);
        if (block?.type === 'text') text += readText(block.text);
    }
    return text;
}

function statusMessage(frame: Record<string, unknown>): string | undefined {
    if (frame.subtype === 'model_queue_status') {
        if (frame.status === 'ready') return '模型已就绪，正在生成…';
        const details: string[] = [];
        if (typeof frame.queue_count === 'number' && frame.queue_count >= 0) {
            details.push(`前方 ${frame.queue_count} 人`);
        }
        if (typeof frame.wait_time_ms === 'number' && frame.wait_time_ms >= 0) {
            details.push(`预计约 ${Math.ceil(frame.wait_time_ms / 1000)} 秒`);
        }
        return details.length ? `模型排队中（${details.join('，')}）…` : '模型排队中…';
    }
    if (frame.subtype === 'api_retry') {
        if (typeof frame.attempt === 'number' && typeof frame.max_retries === 'number') {
            return `模型请求重试中（${frame.attempt}/${frame.max_retries}）…`;
        }
        return '模型请求重试中…';
    }
    return undefined;
}

function diagnosticError(fallback: string, detail: string): Error {
    const summary = detail.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim().slice(0, MAX_DIAGNOSTIC_CHARS);
    return new Error(summary ? `${fallback}（${summary}）` : fallback);
}

function waitWithSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
        void work.then(
            (value) => { signal.removeEventListener('abort', abort); resolve(value); },
            (error: unknown) => { signal.removeEventListener('abort', abort); reject(error); },
        );
    });
}

function qoderArgs(target: QoderTarget, warm: boolean): string[] {
    return [
        '-p', '--input-format', warm ? 'stream-json' : 'text', '--output-format', 'stream-json',
        ...(target.model ? ['--model', target.model] : []),
        '--tools', '', '--thinking', 'disabled', '--no-session-persistence',
        '--strict-mcp-config', '--setting-sources', 'local', '--settings', FAST_SETTINGS,
        '--system-prompt', COMMIT_SYSTEM_PROMPT,
        ...(target.useProviderOutputLimit ? [] : ['--max-output-tokens', '96']),
    ];
}

class QoderSession {
    readonly child: ChildProcessWithoutNullStreams;
    readonly closed: Promise<void>;
    readonly initialized: Promise<void>;
    isReady = false;

    private initialize?: (error?: Error) => void;
    private finishTurn?: (error?: Error, text?: string) => void;
    private onStatus?: (message: string) => void;
    private used = false;
    private closedOrDisposed = false;
    private pendingLine = '';
    private droppingFrame = false;
    private stderr = '';
    private lastAssistant = '';

    constructor(
        target: QoderTarget,
        cwd: string,
        private readonly warm: boolean,
        initializeTimeoutMs: number,
        workerIdentity?: string,
    ) {
        const env = getExtendedEnv();
        if (workerIdentity) env.AI_COMMIT_CLI_WORKER_IDENTITY = workerIdentity;
        this.child = spawn(target.executable, qoderArgs(target, warm), {
            ...isolatedSpawnOptions(), cwd, env, stdio: 'pipe',
        });
        this.closed = new Promise((resolve) => this.child.once('close', (code, signal) => {
            this.consumeLine(this.pendingLine);
            this.closedOrDisposed = true;
            this.isReady = false;
            this.fail(diagnosticError(`qodercli 已退出（${signal ?? code ?? '未知状态'}）`, this.stderr));
            resolve();
        }));
        this.child.on('error', (error) => this.fail(diagnosticError('无法启动 qodercli', error.message)));
        this.child.stdin.on('error', (error) => this.fail(diagnosticError('无法向 qodercli 写入数据', error.message)));
        this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.consumeChunk(chunk));
        this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
            this.stderr = (this.stderr + chunk).slice(-MAX_DIAGNOSTIC_CHARS);
        });

        this.initialized = warm ? new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => this.initialize?.(new StreamInitUnsupportedError()), initializeTimeoutMs);
            timer.unref();
            this.initialize = (error) => {
                clearTimeout(timer);
                this.initialize = undefined;
                if (error) reject(error);
                else { this.isReady = true; resolve(); }
            };
            this.child.stdin.write(JSON.stringify({
                type: 'control_request',
                request_id: INIT_REQUEST_ID,
                request: { subtype: 'initialize', skills: [] },
            }) + '\n');
        }) : Promise.resolve();
    }

    run(prompt: string, options: GenerateOptions, signal: AbortSignal): Promise<string> {
        signal.throwIfAborted();
        if (this.used || this.closedOrDisposed || (this.warm && !this.isReady)) {
            throw diagnosticError('qodercli 已关闭或尚未就绪', this.stderr);
        }
        this.used = true;
        return new Promise((resolve, reject) => {
            const abort = () => this.finishTurn?.(signal.reason);
            this.onStatus = options.onStatus;
            this.finishTurn = (error, text) => {
                this.finishTurn = undefined;
                this.onStatus = undefined;
                signal.removeEventListener('abort', abort);
                if (error) reject(error);
                else resolve(text ?? '');
            };
            signal.addEventListener('abort', abort, { once: true });
            if (this.warm) {
                this.child.stdin.write(JSON.stringify({
                    type: 'user',
                    message: { role: 'user', content: prompt },
                }) + '\n');
            } else {
                this.child.stdin.end(prompt);
            }
        });
    }

    dispose(): void {
        if (this.closedOrDisposed) return;
        this.closedOrDisposed = true;
        this.isReady = false;
        this.fail(new Error('qodercli 进程已关闭'));
        killProcessTree(this.child);
    }

    private fail(error: Error): void {
        this.initialize?.(error);
        this.finishTurn?.(error);
    }

    private consumeChunk(chunk: string): void {
        let start = 0;
        for (let newline = chunk.indexOf('\n'); newline !== -1; newline = chunk.indexOf('\n', start)) {
            if (!this.droppingFrame && this.pendingLine.length + newline - start <= MAX_FRAME_CHARS) {
                this.consumeLine(this.pendingLine + chunk.slice(start, newline));
            }
            this.pendingLine = '';
            this.droppingFrame = false;
            start = newline + 1;
        }
        if (this.droppingFrame) return;
        if (this.pendingLine.length + chunk.length - start > MAX_FRAME_CHARS) {
            this.pendingLine = '';
            this.droppingFrame = true;
        } else {
            this.pendingLine += chunk.slice(start);
        }
    }

    private consumeLine(line: string): void {
        if (this.closedOrDisposed || !line.trim()) return;
        let frame: Record<string, unknown> | undefined;
        try { frame = record(JSON.parse(line)); } catch { return; }
        if (!frame || frame.isApiErrorMessage === true) return;

        if (frame.type === 'control_response' && this.initialize) {
            const response = record(frame.response) ?? frame;
            const requestId = response.request_id ?? frame.request_id;
            if (requestId === INIT_REQUEST_ID) {
                this.initialize(response.subtype === 'success' ? undefined : new StreamInitUnsupportedError());
            }
            return;
        }
        if (!this.finishTurn) return;

        switch (frame.type) {
            case 'system': {
                const status = statusMessage(frame);
                if (status) this.onStatus?.(status);
                break;
            }
            case 'assistant': {
                const message = record(frame.message);
                if (!message || message.isApiErrorMessage === true) break;
                const text = assistantText(message).trim();
                if (text) {
                    this.lastAssistant = text;
                    if (message.stop_reason === 'end_turn' || frame.stop_reason === 'end_turn') {
                        this.finishTurn(undefined, text);
                    }
                }
                break;
            }
            case 'result': {
                const errors = Array.isArray(frame.errors) ? frame.errors.filter((value) => typeof value === 'string') : [];
                const text = readText(frame.result).trim();
                if (frame.is_error === true || readText(frame.subtype).startsWith('error')) {
                    this.finishTurn(diagnosticError('qodercli 生成失败', errors.join('\n') || text || this.stderr));
                } else if (text || this.lastAssistant) {
                    this.finishTurn(undefined, text || this.lastAssistant);
                } else {
                    this.finishTurn(diagnosticError('qodercli 未返回提交信息', this.stderr));
                }
                break;
            }
        }
    }
}

export class QoderWorkerManager {
    private readonly idleTtlMs: number;
    private readonly maxWorkerAgeMs: number;
    private readonly initializeTimeoutMs: number;
    private readonly wallTime: () => number;
    private readonly monotonicTime: () => number;
    private readonly lifetime = new AbortController();
    private readonly stateWaiters = new Set<() => void>();
    private state: QoderWorkerState = 'cold';
    private idleTimer?: NodeJS.Timeout;
    private warm?: WarmSlot;
    private warmTarget?: QoderTarget;
    private retryInitialization?: { target: QoderTarget; after: number };
    private retirement = Promise.resolve();
    private generationTail = Promise.resolve();
    private pendingGenerations = 0;
    private generating = false;

    constructor(private readonly options: ManagerOptions = {}) {
        this.idleTtlMs = options.idleTtlMs ?? HOUR_MS;
        this.maxWorkerAgeMs = options.maxWorkerAgeMs ?? HOUR_MS;
        this.initializeTimeoutMs = options.initializeTimeoutMs ?? 5000;
        this.wallTime = options.wallTime ?? Date.now;
        this.monotonicTime = options.monotonicTime ?? (() => performance.now());
    }

    getState(): QoderWorkerState {
        if (this.generating) return 'busy';
        if (this.warm) return this.warm.session?.isReady ? 'ready' : 'warming';
        return 'cold';
    }

    prewarm(target: QoderTarget): void {
        if (this.lifetime.signal.aborted) return;
        this.warmTarget = target;
        this.refreshWarm();
    }

    waitWarmReady(target: QoderTarget, timeoutMs = 8000, signal?: AbortSignal): Promise<boolean> {
        return new Promise((resolve) => {
            const finish = (ready: boolean) => {
                clearTimeout(timer);
                this.stateWaiters.delete(onChange);
                signal?.removeEventListener('abort', onAbort);
                resolve(ready);
            };
            const onAbort = () => finish(false);
            const onChange = () => {
                if (signal?.aborted || this.lifetime.signal.aborted || !sameTarget(this.warmTarget, target)) {
                    finish(false);
                } else if (sameTarget(this.warm?.target, target) && this.warm?.session?.isReady) {
                    finish(true);
                } else if (!this.warm && !this.pendingGenerations) {
                    finish(false);
                }
            };
            const timer = setTimeout(onAbort, timeoutMs);
            timer.unref();
            this.stateWaiters.add(onChange);
            signal?.addEventListener('abort', onAbort, { once: true });
            onChange();
        });
    }

    generate(target: QoderTarget, prompt: string, options: GenerateOptions): Promise<string> {
        if (this.lifetime.signal.aborted) return Promise.reject(this.lifetime.signal.reason);
        if (options.signal?.aborted) return Promise.reject(options.signal.reason);
        if (options.keepWarm !== false) this.warmTarget = target;
        const operation = new AbortController();
        const dispose = () => operation.abort(this.lifetime.signal.reason);
        const abort = () => operation.abort(options.signal?.reason);
        const timer = setTimeout(() => operation.abort(new Error('生成提交信息超时')), options.timeoutMs);
        timer.unref();
        this.lifetime.signal.addEventListener('abort', dispose, { once: true });
        options.signal?.addEventListener('abort', abort, { once: true });

        this.pendingGenerations++;
        const generation = this.generationTail.then(() => this.runGeneration(target, prompt, options, operation.signal));
        this.generationTail = generation.then(() => {}, () => {}).finally(() => {
            this.pendingGenerations--;
            this.refreshWarm();
        });
        return waitWithSignal(generation, operation.signal).finally(() => {
            clearTimeout(timer);
            this.lifetime.signal.removeEventListener('abort', dispose);
            options.signal?.removeEventListener('abort', abort);
        });
    }

    disposeWorker(): void {
        this.warmTarget = undefined;
        this.removeWarm();
        this.notifyState();
    }

    dispose(): void {
        this.lifetime.abort(new Error('qodercli worker 已关闭'));
        this.disposeWorker();
    }

    async waitForExit(): Promise<void> {
        await this.generationTail;
        await this.retirement;
    }

    private async runGeneration(
        target: QoderTarget,
        prompt: string,
        options: GenerateOptions,
        signal: AbortSignal,
    ): Promise<string> {
        signal.throwIfAborted();
        this.generating = true;
        this.notifyState();
        let session: QoderSession | undefined;
        try {
            const slot = this.warm;
            if (options.keepWarm !== false && slot && sameTarget(slot.target, target) && this.isFresh(slot)) {
                const candidate = await waitWithSignal(slot.start!, signal);
                if (this.warm === slot && candidate?.isReady && this.isFresh(slot)) {
                    this.removeWarm(false);
                    session = candidate;
                }
            }
            if (!session) {
                this.removeWarm();
                await waitWithSignal(this.retirement, signal);
                const cwd = await waitWithSignal(getEmptyCwd(), signal);
                signal.throwIfAborted();
                session = this.startSession(target, cwd, false);
            }
            return await session.run(prompt, options, signal);
        } finally {
            if (session) this.retire(session);
            this.generating = false;
            this.notifyState();
        }
    }

    private refreshWarm(): void {
        const target = this.warmTarget;
        if (this.lifetime.signal.aborted || this.pendingGenerations || !target) {
            this.notifyState();
            return;
        }
        if (this.warm && sameTarget(this.warm.target, target) && this.isFresh(this.warm)) {
            if (this.warm.session?.isReady) this.touchWarm(this.warm);
            this.notifyState();
            return;
        }
        this.removeWarm();
        const retry = this.retryInitialization;
        if (retry && sameTarget(retry.target, target) && retry.after > this.wallTime()) {
            this.notifyState();
            return;
        }

        const slot = { target, createdAt: this.wallTime(), createdMonotonicAt: this.monotonicTime() } as WarmSlot;
        this.warm = slot;
        slot.start = this.prepareWarm(slot);
        this.notifyState();
    }

    private async prepareWarm(slot: WarmSlot): Promise<QoderSession | undefined> {
        try {
            await this.retirement;
            if (this.warm !== slot || this.lifetime.signal.aborted) return undefined;
            const cwd = await getEmptyCwd();
            if (this.warm !== slot || this.lifetime.signal.aborted) return undefined;
            slot.session = this.startSession(slot.target, cwd, true);
            void slot.session.closed.then(() => {
                if (this.warm === slot) {
                    this.removeWarm(false);
                    this.notifyState();
                }
            });
            await slot.session.initialized;
            if (this.warm === slot) {
                this.touchWarm(slot);
                this.notifyState();
                return slot.session;
            }
        } catch {
            if (this.warm === slot) {
                // Failed startup can recur on every editor activity event until the CLI is
                // signed in or updated. Explicit generation still tries the one-shot path.
                this.retryInitialization = { target: slot.target, after: this.wallTime() + 60_000 };
                this.removeWarm();
                this.notifyState();
            }
        }
        return undefined;
    }

    private touchWarm(slot: WarmSlot): void {
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => {
            if (this.warm === slot) {
                this.removeWarm();
                this.notifyState();
            }
        }, this.idleTtlMs);
        this.idleTimer.unref();
    }

    private isFresh(slot: WarmSlot): boolean {
        const wallAge = this.wallTime() - slot.createdAt;
        const monoAge = this.monotonicTime() - slot.createdMonotonicAt;
        return monoAge < this.maxWorkerAgeMs && Math.abs(wallAge - monoAge) <= 30_000;
    }

    private removeWarm(retire = true): void {
        clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        const session = this.warm?.session;
        this.warm = undefined;
        if (retire && session) this.retire(session);
    }

    private startSession(target: QoderTarget, cwd: string, warm: boolean): QoderSession {
        const session = new QoderSession(target, cwd, warm, this.initializeTimeoutMs, this.options.workerIdentity);
        const pid = session.child.pid;
        if (pid !== undefined) {
            this.options.onWorkerPid?.(pid);
            void session.closed.then(() => this.options.onWorkerPid?.(undefined));
        }
        return session;
    }

    private retire(session: QoderSession): void {
        session.dispose();
        this.retirement = session.closed;
    }

    private notifyState(): void {
        const state = this.getState();
        if (state !== this.state) {
            this.state = state;
            this.options.onStateChange?.();
        }
        for (const waiter of this.stateWaiters) waiter();
    }
}
