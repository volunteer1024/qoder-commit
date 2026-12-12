import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { DEFAULT_COMMIT_RULES } from './prompt';

const SETTINGS = 'aiCommitCli';
const KEY = 'commitRules';

export class CommitRulesEditor {
  private panel?: vscode.WebviewPanel;

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'aiCommitCli.rules',
      'Qoder Commit 提交规则',
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] },
    );
    this.panel = panel;

    const saved = vscode.workspace.getConfiguration(SETTINGS).get<unknown>(KEY);
    let saving = false;
    let result: { type: 'saved'; rules: string } | { type: 'error' } | undefined;
    const postResult = async () => {
      const reply = result;
      if (this.panel !== panel || !panel.visible || !reply) return;
      if (await panel.webview.postMessage(reply) && result === reply) result = undefined;
    };
    const viewState = panel.onDidChangeViewState(() => void postResult());
    const messages = panel.webview.onDidReceiveMessage(async (message: unknown) => {
      if (saving || !message || typeof message !== 'object'
        || !('type' in message) || message.type !== 'save'
        || !('rules' in message) || typeof message.rules !== 'string') return;

      saving = true;
      result = undefined;
      const rules = message.rules.trim() ? message.rules : undefined;
      try {
        await vscode.workspace.getConfiguration(SETTINGS).update(KEY, rules, vscode.ConfigurationTarget.Global);
        result = { type: 'saved', rules: rules ?? '' };
      } catch {
        result = { type: 'error' };
      } finally {
        saving = false;
        await postResult();
      }
    });
    panel.onDidDispose(() => {
      messages.dispose();
      viewState.dispose();
      this.panel = undefined;
    });
    panel.webview.html = editorHtml(typeof saved === 'string' && saved.trim() ? saved : '');
  }

  dispose(): void {
    this.panel?.dispose();
  }
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function editorHtml(saved: string): string {
  const nonce = randomBytes(16).toString('base64');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <title>Qoder Commit 提交规则</title>
  <style nonce="${nonce}">
    body { margin: 0; padding: 24px; font: var(--vscode-font-size, 13px) var(--vscode-font-family, sans-serif); }
    main { max-width: 52rem; margin-inline: auto; }
    label { display: block; font-size: 1.4em; font-weight: 600; }
    p { color: var(--vscode-descriptionForeground); }
    textarea {
      box-sizing: border-box;
      display: block;
      width: 100%;
      min-height: 19rem;
      padding: 10px;
      resize: vertical;
      font: inherit;
      line-height: 1.6;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-editorWidget-border, transparent));
    }
    textarea::placeholder { color: var(--vscode-input-placeholderForeground); opacity: 1; }
    textarea:focus-visible, button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
    button {
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 2px;
      padding: 5px 12px;
      font: inherit;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      cursor: pointer;
    }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary {
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
    }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button:disabled { opacity: .6; cursor: default; }
    #status { color: var(--vscode-descriptionForeground); }
    #status.error { color: var(--vscode-errorForeground); }
  </style>
</head>
<body>
  <main>
    <form id="rules-form">
      <label for="rules">提交规则</label>
      <p id="hint">可填写语言、格式、提交类型等要求。留空保存时使用占位提示中的默认规则。</p>
      <textarea id="rules" aria-describedby="hint" placeholder="${escapeAttribute(DEFAULT_COMMIT_RULES)}" data-saved="${escapeAttribute(saved)}" spellcheck="false"></textarea>
      <div class="actions">
        <button id="save" type="submit" aria-keyshortcuts="Control+Enter Meta+Enter">保存</button>
        <button id="clear" type="button" class="secondary">清空</button>
        <span id="status" role="status"></span>
      </div>
    </form>
  </main>
  <script nonce="${nonce}">
    (() => {
      const vscode = acquireVsCodeApi();
      const form = document.getElementById('rules-form');
      const rules = document.getElementById('rules');
      const save = document.getElementById('save');
      const clear = document.getElementById('clear');
      const status = document.getElementById('status');
      rules.value = rules.dataset.saved;
      rules.removeAttribute('data-saved');

      function setStatus(text, error = false) {
        status.textContent = text;
        status.classList.toggle('error', error);
      }

      function setSaving(saving) {
        rules.readOnly = saving;
        save.disabled = saving;
        clear.disabled = saving;
      }

      form.addEventListener('submit', event => {
        event.preventDefault();
        if (save.disabled) return;
        setSaving(true);
        setStatus('正在保存…');
        vscode.postMessage({ type: 'save', rules: rules.value });
      });
      rules.addEventListener('keydown', event => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          form.requestSubmit();
        }
      });
      rules.addEventListener('input', () => setStatus(''));
      clear.addEventListener('click', () => {
        rules.value = '';
        setStatus('');
        rules.focus();
      });
      window.addEventListener('message', ({ data }) => {
        if (!save.disabled) return;
        if (data?.type === 'saved') {
          rules.value = data.rules;
          setSaving(false);
          setStatus(data.rules ? '已保存自定义规则。' : '已恢复默认规则。');
        } else if (data?.type === 'error') {
          setSaving(false);
          setStatus('保存失败，请检查用户设置是否可写。', true);
        }
      });
    })();
  </script>
</body>
</html>`;
}
