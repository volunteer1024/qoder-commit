import assert from "node:assert/strict";
import test from "node:test";
import { buildCommitPrompt, cleanCommitMessage, COMMIT_SYSTEM_PROMPT } from "../dist/prompt.js";

test("prompts label index or worktree input and preserve the original diff", () => {
  const changes = { status: " M 示例.ts", diff: "+真实改动", staged: false };
  assert.match(buildCommitPrompt(changes), /文件\(工作区\):\n M 示例\.ts\nDiff:\n\+真实改动$/u);
  assert.match(buildCommitPrompt({ ...changes, staged: true }), /文件\(已暂存\):/u);
});

test("both prompts advertise all supported types", () => {
  const userPrompt = buildCommitPrompt({ status: "", diff: "", staged: true });
  const types = ["feat", "fix", "docs", "chore", "refactor", "test", "perf", "ci", "build", "revert"];
  for (const type of types) {
    assert.ok(COMMIT_SYSTEM_PROMPT.includes(`${type}（`), type);
  }
  assert.ok(userPrompt.includes(types.join(" / ")));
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
