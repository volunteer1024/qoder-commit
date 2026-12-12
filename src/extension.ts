import { basename } from 'node:path';
import * as vscode from 'vscode';
import { getGitChanges } from './git';
import { buildCommitPrompt, cleanCommitMessage, COMMIT_SYSTEM_PROMPT } from './prompt';
import { SharedQoderWorkerClient } from './qoderIpc';
import { type QoderTarget } from './qoderWorker';
import { CommitRulesEditor } from './rulesEditor';
import { execCommand, findExecutable, getEmptyCwd, releaseEmptyCwd, sliceUtf16Safe } from './process';

const ID = 'aiCommitCli';
const DISPLAY_NAME = 'Qoder Commit';
const DEFAULT_QODER_MODEL = 'efficient';
const DEFAULT_CURSOR_MODEL = 'gpt-5.4-nano-none';
const WARM_TOUCH_INTERVAL = 15_000;
const COLD_CHECK_INTERVAL = 1_500;

// The version 1 contract from the built-in Git extension. Only the members used here are declared.
interface GitChange {
  readonly status: number;
  readonly uri: vscode.Uri;
  readonly originalUri: vscode.Uri;
  readonly renameUri: vscode.Uri | undefined;
}

interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly inputBox: { value: string };
  readonly state: {
    readonly HEAD?: { name?: string; commit?: string };
    readonly mergeChanges: GitChange[];
    readonly indexChanges: GitChange[];
    readonly workingTreeChanges: GitChange[];
    readonly untrackedChanges?: GitChange[];
    readonly onDidChange: vscode.Event<void>;
  };
  readonly ui: { readonly selected: boolean; readonly onDidChange: vscode.Event<void> };
}

interface GitApi {
  readonly git: { readonly path: string };
  readonly repositories: GitRepository[];
  readonly onDidOpenRepository: vscode.Event<GitRepository>;
  readonly onDidCloseRepository: vscode.Event<GitRepository>;
  getRepository(uri: vscode.Uri): GitRepository | null;
}

interface GitExtension {
  readonly enabled: boolean;
  readonly onDidChangeEnablement: vscode.Event<boolean>;
  getAPI(version: 1): GitApi;
}

function settings() {
  const config = vscode.workspace.getConfiguration(ID);
  const provider = config.get<string>('provider', 'qodercli') === 'cursor-agent' ? 'cursor-agent' : 'qodercli';
  const qoder = provider === 'qodercli';
  const pathSetting = qoder ? 'qoderCliPath' : 'cursorAgentPath';
  const commitRules = config.get('commitRules');
  return {
    provider,
    pathSetting,
    model: config.get('model', '').trim() || (qoder ? DEFAULT_QODER_MODEL : DEFAULT_CURSOR_MODEL),
    executablePath: config.get(pathSetting, '').trim(),
    commitRules: typeof commitRules === 'string' && commitRules.trim() ? commitRules : '',
    keepWarm: qoder && config.get('keepWarm', true),
    maxDiffChars: Math.trunc(Math.min(100_000, Math.max(1_000, config.get('maxDiffChars', 3_500)))),
    timeoutMs: Math.trunc(Math.min(180, Math.max(10, config.get('timeoutSeconds', 30))) * 1000),
  };
}

function getTarget(config: ReturnType<typeof settings>): QoderTarget | undefined {
  const names = config.provider === 'qodercli' ? ['qodercli', 'qoder'] : ['cursor-agent'];
  const executable = findExecutable(names, config.executablePath);
  return executable ? {
    executable,
    model: config.model,
    ...(config.commitRules && config.provider === 'qodercli' ? { useProviderOutputLimit: true } : {}),
  } : undefined;
}

function getRepoChangeSignature(repo: GitRepository): string {
  const state = repo.state;
  const groups = [state.mergeChanges, state.indexChanges, state.workingTreeChanges, state.untrackedChanges ?? []];
  return JSON.stringify([state.HEAD?.name, state.HEAD?.commit, ...groups.map(changes =>
    changes.map(change => JSON.stringify([change.status, change.uri.toString(),
      change.originalUri.toString(), change.renameUri?.toString()])).sort())]);
}

function contextUri(arg: unknown): vscode.Uri | undefined {
  if (arg instanceof vscode.Uri) return arg;
  if (arg && typeof arg === 'object') {
    if ('rootUri' in arg && arg.rootUri instanceof vscode.Uri) return arg.rootUri;
    if ('resourceUri' in arg && arg.resourceUri instanceof vscode.Uri) return arg.resourceUri;
  }
}

async function selectRepository(git: GitApi, context: unknown[]): Promise<GitRepository | undefined> {
  const repos = git.repositories.filter(repo => repo.rootUri.scheme === 'file');
  for (const arg of context) {
    const uri = contextUri(arg);
    if (uri) {
      const exact = repos.find(item => item.rootUri.toString() === uri.toString());
      if (exact) return exact;
      const containing = git.getRepository(uri);
      if (containing?.rootUri.scheme === 'file') return containing;
    }
  }
  if (repos.length === 1) return repos[0];
  if (repos.length === 0) {
    void vscode.window.showInformationMessage(`${DISPLAY_NAME}：未找到 Git 仓库。`);
    return;
  }
  const selected = repos.filter(repo => repo.ui.selected);
  if (selected.length === 1) return selected[0];
  const editor = vscode.window.activeTextEditor;
  const active = editor && git.getRepository(editor.document.uri);
  if (active?.rootUri.scheme === 'file') return active;
  const picked = await vscode.window.showQuickPick(repos.map(repo => ({
    label: basename(repo.rootUri.fsPath),
    description: repo.rootUri.fsPath,
    repo,
  })), { placeHolder: '选择要生成提交信息的 Git 仓库' });
  return picked?.repo;
}

async function generateWithCursor(target: QoderTarget, prompt: string, timeoutMs: number,
  signal: AbortSignal): Promise<string> {
  let input = COMMIT_SYSTEM_PROMPT + '\n\n' + prompt;
  // Leave headroom for the operating system's command-line size limit and argument escaping.
  const limit = process.platform === 'win32' ? 14_000 : 32_000;
  if (input.length > limit) input = sliceUtf16Safe(input, limit) + '\n[变更已截断]';
  const result = await execCommand(target.executable, [
    '-p', '--trust', '--mode', 'ask', '--output-format', 'json', '--model', target.model, '--', input,
  ], { cwd: await getEmptyCwd(), timeoutMs, signal, maxStdoutChars: 32_768 });
  let frame: { is_error?: boolean; result?: unknown; subtype?: string } | null;
  try {
    frame = JSON.parse(result.stdout);
  } catch {
    throw new Error('Cursor Agent 返回了无效响应。请检查登录状态和 CLI 版本。');
  }
  if (!frame || typeof frame.result !== 'string') throw new Error('Cursor Agent 未返回结果。');
  if (frame.is_error || frame.subtype?.startsWith('error')) {
    throw new Error(`Cursor Agent 生成失败 · ${sliceUtf16Safe(frame.result.replace(/\s+/g, ' '), 200)}`);
  }
  return frame.result;
}

let shutdown: (() => Promise<void>) | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const shared = new SharedQoderWorkerClient();
  const rulesEditor = new CommitRulesEditor();
  const output = vscode.window.createOutputChannel(DISPLAY_NAME);
  const inFlightRepos = new Set<string>();
  const activeCommands = new Set<AbortController>();
  const watchedRepos = new Map<string, vscode.Disposable>();
  let git: GitApi | undefined;
  let gitSubscriptions: vscode.Disposable | undefined;
  let lastWarmTouchAt = -Infinity;
  let lastColdCheckAt = -Infinity;
  let trailing: NodeJS.Timeout | undefined;
  let stopping = false;

  const clearTrailing = () => {
    clearTimeout(trailing);
    trailing = undefined;
  };

  function syncWarmWorker(force = false, explicitConfigChange = false): void {
    if (stopping || !vscode.workspace.isTrusted) return;
    const now = performance.now();
    const wasCold = shared.getState() === 'cold';
    if (!force) {
      if (!wasCold && now - lastWarmTouchAt < WARM_TOUCH_INTERVAL) return;
      const coldDelay = COLD_CHECK_INTERVAL - (now - lastColdCheckAt);
      if (wasCold && coldDelay > 0) {
        trailing ??= setTimeout(() => {
          trailing = undefined;
          syncWarmWorker();
        }, Math.ceil(coldDelay)).unref();
        return;
      }
    }
    clearTrailing();
    if (wasCold || force) lastColdCheckAt = now;
    lastWarmTouchAt = now;
    const config = settings();
    const target = config.keepWarm ? getTarget(config) : undefined;
    const update = target ? shared.prewarm(target) : explicitConfigChange ? shared.disposeWorker() : undefined;
    void update?.catch(error => output.appendLine(`预热同步失败 · ${String(error)}`));
  }

  function watchRepo(repo: GitRepository): void {
    const key = repo.rootUri.toString();
    if (watchedRepos.has(key) || repo.rootUri.scheme !== 'file') return;
    let signature = getRepoChangeSignature(repo);
    watchedRepos.set(key, vscode.Disposable.from(
      repo.state.onDidChange(() => {
        const next = getRepoChangeSignature(repo);
        if (next === signature) return;
        signature = next;
        syncWarmWorker();
      }),
      repo.ui.onDidChange(() => syncWarmWorker()),
    ));
  }

  function unwatchRepo(key: string): void {
    watchedRepos.get(key)?.dispose();
    watchedRepos.delete(key);
  }

  const onFileActivity = (uri: vscode.Uri) => {
    if (uri.scheme === 'file' && git?.getRepository(uri)) syncWarmWorker();
  };

  const gitReady = (async () => {
    const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!extension) return;
    try {
      const apiProvider = await extension.activate();
      if (stopping) return;
      const syncGitApi = () => {
        gitSubscriptions?.dispose();
        for (const repo of watchedRepos.keys()) unwatchRepo(repo);
        git = apiProvider.enabled ? apiProvider.getAPI(1) : undefined;
        if (!git) return;
        for (const repo of git.repositories) watchRepo(repo);
        gitSubscriptions = vscode.Disposable.from(
          git.onDidOpenRepository(repo => { watchRepo(repo); syncWarmWorker(); }),
          git.onDidCloseRepository(repo => unwatchRepo(repo.rootUri.toString())),
        );
      };
      syncGitApi();
      context.subscriptions.push(apiProvider.onDidChangeEnablement(syncGitApi));
    } catch (error) {
      output.appendLine(`无法启用内置 Git 扩展 · ${String(error)}`);
    }
  })();

  context.subscriptions.push(output, rulesEditor,
    vscode.commands.registerCommand(`${ID}.editRules`, () => rulesEditor.show()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => syncWarmWorker(true)),
    vscode.workspace.onDidSaveTextDocument(doc => onFileActivity(doc.uri)),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (event.contentChanges.length) onFileActivity(event.document.uri);
    }),
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (editor) onFileActivity(editor.document.uri);
    }),
    vscode.window.onDidChangeWindowState(state => { if (state.focused) syncWarmWorker(); }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration(ID)) syncWarmWorker(true, true);
    }),
    vscode.commands.registerCommand(`${ID}.generate`, async (...args: unknown[]) => {
      await gitReady;
      if (stopping) return;
      if (!git) {
        void vscode.window.showWarningMessage(`${DISPLAY_NAME}：请启用编辑器内置的 Git 扩展。`);
        return;
      }
      const repo = await selectRepository(git, args);
      if (!repo || stopping) return;
      const key = repo.rootUri.toString();
      if (inFlightRepos.has(key)) return;
      inFlightRepos.add(key);
      const currentRepo = () => git?.repositories.find(item => item.rootUri.toString() === key);
      const initialValue = repo.inputBox.value;
      const controller = new AbortController();
      activeCommands.add(controller);
      try {
        const config = settings();
        const target = getTarget(config);
        if (!target) {
          const provider = config.provider === 'qodercli' ? 'qoder / qodercli' : 'cursor-agent';
          void vscode.window.showErrorMessage(`${DISPLAY_NAME}：找不到可执行的 ${provider}。请检查安装路径或设置 ${ID}.${config.pathSetting}。`);
          return;
        }
        const gitPath = git?.git.path;
        await vscode.window.withProgress({
          location: vscode.ProgressLocation.Notification,
          title: DISPLAY_NAME,
          cancellable: true,
        }, async (progress, token) => {
          const cancellation = token.onCancellationRequested(() => controller.abort());
          try {
            if (token.isCancellationRequested) controller.abort();
            progress.report({ message: '读取 Git 变更…' });
            const changes = await getGitChanges(repo.rootUri.fsPath, config.maxDiffChars, {
              gitPath, signal: controller.signal,
            });
            if (!changes.status) {
              void vscode.window.showInformationMessage(`${DISPLAY_NAME}：该仓库没有可用的变更。`);
              return;
            }
            progress.report({ message: '生成提交信息…' });
            const prompt = buildCommitPrompt(changes, config.commitRules);
            const raw = config.provider === 'qodercli'
              ? await shared.generate(target, prompt, {
                signal: controller.signal, timeoutMs: config.timeoutMs, keepWarm: config.keepWarm,
                onStatus: message => progress.report({ message }),
              })
              : await generateWithCursor(target, prompt, config.timeoutMs, controller.signal);
            const destination = currentRepo();
            if (controller.signal.aborted || !destination) return;
            const message = cleanCommitMessage(raw, config.commitRules);
            if (!message) throw new Error('CLI 未返回有效的提交信息。请检查登录状态、模型和提交规则。');
            if (destination.inputBox.value !== initialValue) {
              void vscode.window.showInformationMessage('提交输入框已编辑。', '填入生成结果').then(action => {
                const selected = currentRepo();
                if (action && !stopping && selected) selected.inputBox.value = message;
              });
              return;
            }
            destination.inputBox.value = message;
          } finally {
            cancellation.dispose();
          }
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          output.appendLine(message);
          void vscode.window.showErrorMessage(`${DISPLAY_NAME}：${message}`);
        }
      } finally {
        activeCommands.delete(controller);
        inFlightRepos.delete(key);
      }
    }),
  );

  shutdown = async () => {
    stopping = true;
    clearTrailing();
    gitSubscriptions?.dispose();
    for (const repo of watchedRepos.keys()) unwatchRepo(repo);
    for (const controller of activeCommands) controller.abort();
    try {
      await shared.dispose();
    } finally {
      await releaseEmptyCwd();
    }
  };

  syncWarmWorker(true);
  await gitReady;
}

export async function deactivate(): Promise<void> {
  await shutdown?.();
  shutdown = undefined;
}
