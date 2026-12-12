import { constants, promises as fs } from "node:fs";
import * as path from "node:path";
import { execCommand, sliceUtf16Safe } from "./process";

const MAX_STATUS_CHARS = 65_536;
const MAX_UNTRACKED_FILES = 8;
const MAX_UNTRACKED_BYTES = 32 * 1024;
const MAX_DIRECTORY_DEPTH = 4;
const GIT_TIMEOUT_MS = 10_000;

const UNMERGED_CODES = new Set(["UU", "AA", "DD", "AU", "UA", "DU", "UD"]);
const LOCKFILES = [
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock",
  "Cargo.lock", "poetry.lock", "uv.lock",
];
const GENERATED_FILES = ["*.min.js", "*.min.css", "*.map"];
const DIFF_EXCLUDES = [...LOCKFILES, ...GENERATED_FILES].flatMap((name) => [
  `:!${name}`, `:!**/${name}`,
]);
const GIT_OPTIONS = ["--no-pager", "--no-optional-locks", "-c", "core.quotepath=false"];
const DIFF_OPTIONS = ["--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short"];
const PREVIEW_EXCLUDES = [
  "node_modules/", `/${"*/".repeat(MAX_DIRECTORY_DEPTH + 1)}`, ...LOCKFILES, ...GENERATED_FILES,
].map((pattern) => `--exclude=${pattern}`);

const GIT_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v",
  '"': '"', "\\": "\\",
};

export interface GitChanges {
  status: string;
  diff: string;
  staged: boolean;
}

interface GitOptions {
  signal?: AbortSignal;
  gitPath?: string;
}

export function unquoteGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  return value.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\[abfnrtv"\\]/gu, (escape) => {
    if (escape.length === 2) return GIT_ESCAPES[escape[1]];
    const octets = escape.split("\\").slice(1).map((octet) => parseInt(octet, 8));
    return Buffer.from(octets).toString("utf8");
  });
}

function getCompleteLines(stdout: string, truncated: boolean): string[] {
  const complete = truncated ? stdout.slice(0, stdout.lastIndexOf("\n") + 1) : stdout;
  const withoutTail = complete.replace(/[\r\n]+$/u, "");
  return withoutTail ? withoutTail.split(/\r?\n/u) : [];
}

function isStaged(line: string): boolean {
  return ![" ", "?", "!"].includes(line[0]) && !UNMERGED_CODES.has(line.slice(0, 2));
}

function isGenerated(name: string): boolean {
  return LOCKFILES.includes(name) || /\.(?:min\.(?:js|css)|map)$/u.test(name);
}

async function lstatIfPresent(filePath: string) {
  try {
    return await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function isOrdinaryDirectory(folder: string): Promise<boolean> {
  const directory = await lstatIfPresent(folder);
  if (!directory?.isDirectory()) return false;
  const [dotGit, head] = await Promise.all([
    lstatIfPresent(path.join(folder, ".git")),
    lstatIfPresent(path.join(folder, "HEAD")),
  ]);
  if (dotGit) return false;
  if (!head?.isFile()) return true;
  const [objects, refs] = await Promise.all([
    lstatIfPresent(path.join(folder, "objects")),
    lstatIfPresent(path.join(folder, "refs")),
  ]);
  return !objects?.isDirectory() || !refs?.isDirectory();
}

async function readUntrackedPreview(
  root: string,
  relative: string,
  directories: Map<string, Promise<boolean>>,
): Promise<string> {
  const parts = relative.split("/");
  if (parts.length > MAX_DIRECTORY_DEPTH + 1 ||
      parts.some((part) => ["", ".", "..", ".git", "node_modules"].includes(part.toLowerCase())) ||
      isGenerated(parts[parts.length - 1])) {
    return "";
  }

  try {
    let folder = root;
    for (const part of parts.slice(0, -1)) {
      folder = path.join(folder, part);
      let allowed = directories.get(folder);
      if (!allowed) {
        allowed = isOrdinaryDirectory(folder);
        directories.set(folder, allowed);
      }
      if (!(await allowed)) return "";
    }

    const filePath = path.resolve(folder, parts[parts.length - 1]);
    const inside = path.relative(root, filePath);
    if (path.isAbsolute(inside) || inside === ".." || inside.startsWith(`..${path.sep}`)) return "";
    if (await fs.realpath(filePath) !== filePath) return "";
    const before = await lstatIfPresent(filePath);
    if (!before?.isFile() || before.size > MAX_UNTRACKED_BYTES) return "";

    const flags = process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const file = await fs.open(filePath, flags);
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
          opened.size > MAX_UNTRACKED_BYTES || await fs.realpath(filePath) !== filePath) {
        return "";
      }
      const buffer = Buffer.alloc(MAX_UNTRACKED_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > MAX_UNTRACKED_BYTES) return "";
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(contents)) return "";
      const diffPath = /[\r\n\t]/u.test(relative) ? JSON.stringify(`b/${relative}`) : `b/${relative}`;
      const plusLines = contents.replace(/\r\n?/gu, "\n").replace(/\n$/u, "").replace(/^/gmu, "+");
      return contents ? `+++ ${diffPath}\n${plusLines}` : `+++ ${diffPath}`;
    } finally {
      await file.close();
    }
  } catch {
    // A file may disappear, become unreadable, or change type during collection.
    return "";
  }
}

async function previewUntracked(
  repoRoot: string,
  paths: string[],
  maxDiffChars: number,
  signal?: AbortSignal,
): Promise<string> {
  const root = await fs.realpath(repoRoot);
  const directories = new Map<string, Promise<boolean>>();
  const previews: string[] = [];
  let chars = 0;
  let next = 0;

  while (next < paths.length && previews.length < MAX_UNTRACKED_FILES && chars < maxDiffChars) {
    signal?.throwIfAborted();
    const remaining = MAX_UNTRACKED_FILES - previews.length;
    const batch = paths.slice(next, next + remaining);
    const fragments = await Promise.all(batch.map((relative) =>
      readUntrackedPreview(root, relative, directories)));
    for (const fragment of fragments) {
      if (fragment) {
        previews.push(fragment);
        chars += fragment.length + 1;
      }
    }
    next += batch.length;
  }
  signal?.throwIfAborted();
  return previews.join("\n");
}

export async function getGitChanges(
  repoRoot: string,
  maxDiffChars: number,
  options: GitOptions = {},
): Promise<GitChanges> {
  const cwd = path.resolve(repoRoot);
  const runGit = (args: readonly string[], maxStdoutChars: number) =>
    execCommand(options.gitPath || "git", [...GIT_OPTIONS, ...args], {
      cwd, signal: options.signal, timeoutMs: GIT_TIMEOUT_MS, maxStdoutChars,
    });

  const { stdout } = await runGit(
    ["status", "--short", "--porcelain=v1", "--untracked-files=normal"],
    MAX_STATUS_CHARS,
  );
  const truncated = stdout.length >= MAX_STATUS_CHARS - 1;
  const statusLines = getCompleteLines(stdout, truncated);
  let stagedLines = statusLines.filter(isStaged).map((line) => `${line[0]} ${line.slice(2)}`);

  if (truncated && !stagedLines.length) {
    // A staged path outside the status budget still takes precedence over worktree changes.
    const index = await runGit(
      ["diff", "--staged", "--diff-filter=u", "--name-status", ...DIFF_OPTIONS, "--", "."],
      MAX_STATUS_CHARS,
    );
    stagedLines = getCompleteLines(index.stdout, index.stdout.length >= MAX_STATUS_CHARS - 1)
      .map((line) => line.replace(/^([A-Z])\d*\t/u, "$1  ").replace(/\t/gu, " -> "));
  }

  const staged = stagedLines.length > 0;
  const selectedLines = staged ? stagedLines : statusLines;
  let diff = "";

  if (staged || statusLines.some((line) => !line.startsWith("?? "))) {
    const mode = staged ? ["--staged", "--diff-filter=u"] : [];
    const patch = await runGit(
      ["diff", ...mode, "-U1", ...DIFF_OPTIONS, "--", ".", ...DIFF_EXCLUDES],
      Math.max(maxDiffChars + 8192, 65_536),
    );
    diff = patch.stdout;
  } else if (statusLines.length) {
    let paths = statusLines.map((line) => unquoteGitPath(line.slice(3)));
    if (truncated || paths.some((relative) => relative.endsWith("/"))) {
      // Ask Git to honor repository and global ignore rules while pruning deep directories.
      const listing = await runGit(
        ["ls-files", "--others", "--exclude-standard", ...PREVIEW_EXCLUDES, "-z"],
        MAX_STATUS_CHARS,
      );
      paths = listing.stdout.slice(0, listing.stdout.lastIndexOf("\0") + 1).split("\0").slice(0, -1);
    }
    diff = await previewUntracked(cwd, paths, maxDiffChars, options.signal);
  }

  return {
    status: sliceUtf16Safe(selectedLines.join("\n"), Math.min(maxDiffChars, 8192)),
    diff: sliceUtf16Safe(diff, maxDiffChars).replace(/[\r\n]+$/u, ""),
    staged,
  };
}
