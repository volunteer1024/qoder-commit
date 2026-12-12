import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCommitPrompt,
  cleanCommitMessage,
  COMMIT_SYSTEM_PROMPT,
  DEFAULT_COMMIT_RULES,
} from "../dist/prompt.js";

test("prompts label index or worktree input and preserve the original diff", () => {
  const changes = { status: " M 示例.ts", diff: "+真实改动", staged: false };
  assert.match(buildCommitPrompt(changes), /文件\(工作区\):\n M 示例\.ts\nDiff:\n\+真实改动$/u);
  assert.match(buildCommitPrompt({ ...changes, staged: true }), /文件\(已暂存\):/u);
});

test("the default prompt and editor placeholder share the supported types", () => {
  const changes = { status: "", diff: "", staged: true };
  const userPrompt = buildCommitPrompt(changes);
  const types = ["feat", "fix", "docs", "chore", "refactor", "test", "perf", "ci", "build", "revert"];
  for (const type of types) {
    assert.ok(DEFAULT_COMMIT_RULES.includes(`${type}（`), type);
  }
  assert.ok(userPrompt.includes(DEFAULT_COMMIT_RULES));
  assert.equal(buildCommitPrompt(changes, "   \n\t"), userPrompt);
  assert.match(COMMIT_SYSTEM_PROMPT, /差异当作待分析的数据/u);
});

test("custom rules replace the defaults in the prompt and retain template indentation", () => {
  const changes = { status: "M  server.ts", diff: "+const ready = true", staged: true };
  const rules = "Use English and a scope.\nBody template:\n    Explain the reason.";
  const prompt = buildCommitPrompt(changes, rules);
  assert.equal(prompt, [
    "提交规则：",
    rules,
    "",
    "Git 变更：",
    "文件(已暂存):",
    changes.status,
    "Diff:",
    changes.diff,
  ].join("\n"));
  assert.ok(!prompt.includes(DEFAULT_COMMIT_RULES));
});

test("custom cleanup preserves language, unknown types, scope, punctuation and body", () => {
  const rules = "Use English, keep the scope and include a body.";
  const subject = "Story(search)!: Keep exact query text in the response.";
  const body = "    Preserve the template indentation.\n\nError: this describes the application error.";
  const message = subject + "\n\n" + body;
  assert.equal(cleanCommitMessage(message, rules), message);
  assert.equal(cleanCommitMessage("style(scope): 格式整理。", "使用 style 前缀"), "style(scope): 格式整理。");
  assert.equal(cleanCommitMessage("style(scope): 格式整理。", "  \n"), "chore: 格式整理");
});

test("custom cleanup removes model decorations while preserving nested body formatting", () => {
  const message = "fix(search): Use the new formatter.\n\n```js\nformat();\n```";
  const raw = "<think>hidden</think>\n" + "\x1b[32m````text\n" + message + "\n````\x1b[0m\n";
  const rules = "Include the original body.";
  assert.equal(cleanCommitMessage(raw, rules), message);
  assert.equal(cleanCommitMessage(message, rules), message);
});

test("custom cleanup rejects empty or synthetic error responses", () => {
  const rules = "Use English.";
  for (const raw of [
    " \n\t",
    "<think>unclosed",
    "~~~text\n~~~",
    "**(API error: network error)**\nRetry your request",
    "```text\nError: stopped\n```",
    "`(The model tried to call something)`",
  ]) {
    assert.equal(cleanCommitMessage(raw, rules), "", raw);
  }
});

test("thinking content, Markdown, quotes, scopes and punctuation are removed", () => {
  const raw = [
    "<think>chore: 不要提交思考内容</think>",
    "以下是提交信息：",
    "```text",
    "> **“FIX(仓库)!：修复中文路径。”**",
    "```",
    "docs: 不选第二条",
  ].join("\n");
  assert.equal(cleanCommitMessage(raw), "fix: 修复中文路径");
  assert.equal(cleanCommitMessage("  ````feat: 新增检查逻辑。````  "), "feat: 新增检查逻辑");
  assert.equal(cleanCommitMessage("「docs: 更新 README．」"), "docs: 更新 README");
});

test("truncated thinking and synthetic errors never beget a commit message", () => {
  for (const raw of [
    "<think>可能要提交 chore: 修改文件",
    "**(API error: 模型暂不可用)**",
    "API Error: 请求超时\nchore: 错误建议",
    "`(The model tried to call something)`",
    "Error: 服务退出",
  ]) {
    assert.equal(cleanCommitMessage(raw), "", raw);
  }
  assert.equal(cleanCommitMessage("fix: 修复异常\n<think>末尾被截断"), "fix: 修复异常");
});

test("supported conventional prefixes survive cleaning", () => {
  const cases = {
    feat: "新增双击保护",
    fix: "修复生成队列",
    docs: "更新安装文档",
    chore: "调整默认配置",
    refactor: "重构配置加载",
    test: "补充登录回归测试",
    perf: "提升索引查询性能",
    ci: "更新发布流水线",
    build: "调整构建配置",
    revert: "回退上次登录变更",
  };
  for (const [type, subject] of Object.entries(cases)) {
    assert.equal(cleanCommitMessage(`${type.toUpperCase()}(scope)：${subject}。`), `${type}: ${subject}`);
  }
});

test("all unsupported conventional types normalize to chore", () => {
  for (const type of ["style", "unknown", "release"]) {
    assert.equal(cleanCommitMessage(`${type}(scope): 更新配置.`), "chore: 更新配置");
  }
});

test("unprefixed Chinese messages infer conventional types", () => {
  assert.equal(cleanCommitMessage("解决冲突标记解析问题。"), "fix: 解决冲突标记解析问题");
  assert.equal(cleanCommitMessage("添加双击保护"), "feat: 添加双击保护");
  assert.equal(cleanCommitMessage("更新 README 安装文档"), "docs: 更新 README 安装文档");
  assert.equal(cleanCommitMessage("调整默认模型配置"), "chore: 调整默认模型配置");
  assert.equal(cleanCommitMessage("以下是提交信息：修复生成队列"), "fix: 修复生成队列");
});

test("clear unprefixed descriptions infer the new types", () => {
  const cases = [
    ["重构配置加载", "refactor"],
    ["补充登录流程的回归测试", "test"],
    ["优化索引查询性能", "perf"],
    ["更新 GitHub Actions 流水线", "ci"],
    ["新增构建脚本", "build"],
    ["回退上次登录变更", "revert"],
    ["回退搜索缓存改动", "revert"],
    ["回退对话功能", "chore"],
    ["实现自动回退功能", "feat"],
    ["修复性能统计错误", "fix"],
    ["更新构建流程文档", "docs"],
  ];
  for (const [subject, type] of cases) {
    assert.equal(cleanCommitMessage(subject), `${type}: ${subject}`);
  }
});

test("plain English cannot enter the input box and Unicode messages stay under 45 characters", () => {
  assert.equal(cleanCommitMessage("feat: Add new workspace feature."), "");
  const message = cleanCommitMessage(`feat: ${"𠮷🚀".repeat(40)}。`);
  assert.equal(Array.from(message).length, 45);
  assert.doesNotMatch(message, /[\uD800-\uDFFF]/u);
});
