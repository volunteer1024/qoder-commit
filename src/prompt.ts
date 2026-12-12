import type { GitChanges } from "./git";

export const COMMIT_SYSTEM_PROMPT =
  "你是Git提交信息生成器。只输出一行中文commit message，格式严格为 <type>: <简明中文描述>（type仅限feat/fix/docs/chore），不要代码块或任何解释。";

const COMMIT_TYPES = ["feat", "fix", "docs", "chore"] as const;
type CommitType = (typeof COMMIT_TYPES)[number];

const CONVENTIONAL_PREFIX =
  /^([a-z][a-z0-9-]*)(?:\([^()]*\))?!?\s*[:：]\s*(.*)$/iu;
const ERRORS = /^\(?\s*(?:api\s+error\b|the model tried to call\b|error\s*[:：])/iu;
const INTRO =
  /^(?:(?:以下是|这是|建议的?|生成的)\s*)?(?:(?:中文|Git)\s*)?(?:提交(?:信息|消息|说明)|commit(?:\s+message)?)\s*(?:[：:]\s*|$)/iu;
const MAX_COMMIT_LENGTH = 45;

const WRAPPERS = [
  ["**", "**"],
  ["__", "__"],
  ["`", "`"],
  ["\"", "\""],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
] as const;

export function buildCommitPrompt({ status, diff, staged }: GitChanges): string {
  return [
    "根据以下变更生成中文 commit message，格式严格为：<type>: <简明中文描述>",
    "规则：<type> 仅限 feat / fix / docs / chore；<=45字；结尾不加句号；只输出这一行。",
    `文件(${staged ? "已暂存" : "工作区"}):`,
    status,
    "Diff:",
    diff,
  ].join("\n");
}

function stripLineDecoration(value: string): string {
  let line = value.trim();
  while (line) {
    const withoutDecoration = line
      .replace(/^(?:(?:[-*+>]|\d+[.)、])\s+)+/u, "")
      .replace(/[。．.]+$/u, "")
      .trim();
    const wrapper = WRAPPERS.find(([opening, closing]) =>
      withoutDecoration.length > opening.length + closing.length &&
      withoutDecoration.startsWith(opening) &&
      withoutDecoration.endsWith(closing));
    if (wrapper) {
      line = withoutDecoration.slice(wrapper[0].length, -wrapper[1].length).trim();
    } else if (withoutDecoration === line) {
      return line;
    } else {
      line = withoutDecoration;
    }
  }
  return "";
}

function normalizeType(type: string): CommitType {
  const lower = type.toLowerCase();
  return COMMIT_TYPES.find((known) => known === lower) ?? "chore";
}

function inferType(subject: string): CommitType {
  if (/^(?:修复|修正|解决)/u.test(subject)) return "fix";
  if (/^(?:新增|添加|支持|实现)/u.test(subject)) return "feat";
  if (/(?:文档|readme)/iu.test(subject)) return "docs";
  return "chore";
}

function formatMessage(type: CommitType, rawSubject: string): string {
  const subject = stripLineDecoration(rawSubject).replace(/\s+/gu, " ");
  const prefix = `${type}: `;
  const shortened = Array.from(subject)
    .slice(0, MAX_COMMIT_LENGTH - prefix.length)
    .join("")
    .replace(/[\s。．.]+$/u, "");
  return /\p{Script=Han}/u.test(shortened) ? prefix + shortened : "";
}

export function cleanCommitMessage(raw: string): string {
  const lines = raw
    .replace(/<think\b[^>]*>[\s\S]*?(?:<\/think\s*>|$)/giu, "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/gu, "")
    .split(/\r\n?|\n|\u2028|\u2029/u)
    .filter((line) => !/^\s*(?:`{3,}|~{3,})(?:\s*[\w.+#-]+)?\s*$/u.test(line))
    .map((line) => stripLineDecoration(stripLineDecoration(line).replace(INTRO, "")))
    .filter(Boolean);

  if (lines.some((line) => ERRORS.test(line))) return "";

  for (const line of lines) {
    const match = CONVENTIONAL_PREFIX.exec(line);
    if (match) {
      const message = formatMessage(normalizeType(match[1]), match[2]);
      if (message) return message;
    }
  }

  const plain = lines.find((line) => !CONVENTIONAL_PREFIX.test(line));
  return plain ? formatMessage(inferType(plain), plain) : "";
}
