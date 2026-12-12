import type { GitChanges } from "./git";

const COMMIT_TYPES = {
  feat: "新增功能",
  fix: "修复缺陷",
  docs: "变更文档",
  chore: "日常维护",
  refactor: "内部重构",
  test: "变更测试",
  perf: "性能优化",
  ci: "持续集成流水线",
  build: "构建系统",
  revert: "撤销已有变更",
} as const;
type CommitType = keyof typeof COMMIT_TYPES;

const COMMIT_TYPE_LIST = Object.keys(COMMIT_TYPES).join(" / ");
const COMMIT_TYPE_GUIDE = Object.entries(COMMIT_TYPES)
  .map(([type, description]) => `${type}（${description}）`)
  .join("、");

export const COMMIT_SYSTEM_PROMPT =
  `你是Git提交信息生成器。只输出一行中文commit message，格式严格为 <type>: <简明中文描述>。按主要变更选择类型 ${COMMIT_TYPE_GUIDE}。不要代码块或任何解释。`;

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
    `规则：<type> 仅限 ${COMMIT_TYPE_LIST}。整行最多 ${MAX_COMMIT_LENGTH} 字，结尾不加句号。`,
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
  return Object.hasOwn(COMMIT_TYPES, lower) ? lower as CommitType : "chore";
}

const INFERRED_TYPES: ReadonlyArray<readonly [CommitType, RegExp]> = [
  ["revert", /^(?:回退|回滚|撤销)\s*(?:上次|上一个|此前|先前|之前|提交|变更|.+(?:提交|改动|变更)$)/u],
  ["refactor", /^重构/u],
  ["perf", /^(?:优化|提升|改善).*性能$/u],
  ["test", /^(?:新增|添加|补充|完善|更新|调整).*(?:单元测试|集成测试|端到端测试|回归测试|测试用例)$/u],
  ["ci", /^(?:新增|添加|配置|调整|更新|优化)\s*(?:CI\b|持续集成|GitHub Actions\b)\s*(?:工作流|流水线|配置|脚本)?$/iu],
  ["build", /^(?:新增|添加|配置|调整|更新|优化)\s*构建(?:脚本|配置|流程)$/u],
  ["fix", /^(?:修复|修正|解决)/u],
  ["feat", /^(?:新增|添加|支持|实现)/u],
  ["docs", /文档|readme/iu],
];

function inferType(subject: string): CommitType {
  return INFERRED_TYPES.find(([, pattern]) => pattern.test(subject))?.[0] ?? "chore";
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
