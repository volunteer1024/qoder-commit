import assert from "node:assert/strict";
import test from "node:test";
import { buildCommitPrompt, cleanCommitMessage, COMMIT_SYSTEM_PROMPT } from "../dist/prompt.js";

test("prompts label index or worktree input and preserve the original diff", () => {
  const changes = { status: " M 示例.ts", diff: "+真实改动", staged: false };
  assert.match(COMMIT_SYSTEM_PROMPT, /feat\/fix\/docs\/chore/u);
  assert.match(buildCommitPrompt(changes), /文件\(工作区\):\n M 示例\.ts\nDiff:\n\+真实改动$/u);
  assert.match(buildCommitPrompt({ ...changes, staged: true }), /文件\(已暂存\):/u);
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

test("all unsupported conventional types normalize to chore", () => {
  for (const type of ["refactor", "perf", "style", "test", "build", "ci", "revert", "unknown"]) {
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

test("plain English cannot enter the input box and Unicode messages stay under 45 characters", () => {
  assert.equal(cleanCommitMessage("feat: Add new workspace feature."), "");
  const message = cleanCommitMessage(`feat: ${"𠮷🚀".repeat(40)}。`);
  assert.equal(Array.from(message).length, 45);
  assert.doesNotMatch(message, /[\uD800-\uDFFF]/u);
});
