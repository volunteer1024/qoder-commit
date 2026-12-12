import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { getGitChanges, unquoteGitPath } from "../dist/git.js";

const gitExe = promisify(execFile);
const git = (cwd, ...args) => gitExe("git", ["-C", cwd, ...args]);
const commit = (cwd) => git(cwd,
  "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
const write = async (root, file, content) => {
  const location = path.join(root, file);
  await mkdir(path.dirname(location), { recursive: true });
  await writeFile(location, content);
};

async function fixture(t, files) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "aic-git-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const root = path.join(folder, "repo");
  await mkdir(root);
  await git(root, "init", "-q");
  await Promise.all([
    git(root, "-c", "core.autocrlf=false", "status", "--short"),
    ...Object.entries(files).map(([name, contents]) => write(root, name, contents)),
  ]);
  await git(root, "add", "-A");
  await commit(root);
  return { folder, root };
}

test("an unstaged first line retains its leading space and produces a worktree patch", async (t) => {
  const { root } = await fixture(t, { "中文.ts": "before\n" });
  await write(root, "中文.ts", "worktree-only\n");
  const changes = await getGitChanges(root, 3500);
  assert.equal(changes.staged, false);
  assert.equal(changes.status, " M 中文.ts");
  assert.match(changes.diff, /\+worktree-only/u);
  assert.match(changes.diff, /\+\+\+ b\/中文.ts/u);
});

test("the index takes precedence over unstaged changes and Git optional locks", async (t) => {
  const { root } = await fixture(t, { "code.ts": "before\n", "wip.ts": "before\n" });
  await write(root, "code.ts", "included-by-index\n");
  await git(root, "add", "code.ts");
  await Promise.all([
    write(root, "code.ts", "excluded-worktree-version\n"),
    write(root, "wip.ts", "excluded-worktree-file\n"),
    write(root, "scratch.ts", "excluded-untracked-file\n"),
    write(root, ".git/index.lock", ""),
  ]);
  const changes = await getGitChanges(root, 3500);
  assert.equal(changes.staged, true);
  assert.equal(changes.status, "M  code.ts");
  assert.match(changes.diff, /\+included-by-index/u);
  assert.doesNotMatch(changes.diff, /excluded-/u);
});

test("staged lockfiles block worktree fallback at the root and in nested packages", async (t) => {
  const { root } = await fixture(t, {
    "package-lock.json": "before\n",
    "packages/web/pnpm-lock.yaml": "before\n",
    "app.ts": "before\n",
  });
  await Promise.all([
    write(root, "package-lock.json", "root-lock\n"),
    write(root, "packages/web/pnpm-lock.yaml", "nested-lock\n"),
    write(root, "app.ts", "unfinished-content\n"),
  ]);
  await git(root, "add", "package-lock.json", "packages/web/pnpm-lock.yaml");
  const changes = await getGitChanges(root, 3500);
  assert.equal(changes.staged, true);
  assert.match(changes.status, /packages\/web\/pnpm-lock\.yaml/u);
  assert.doesNotMatch(changes.status, /app\.ts/u);
  assert.equal(changes.diff, "");
});

test("binary-only staged changes never fall back to working file diffs", async (t) => {
  const { root } = await fixture(t, { "app.ts": "before\n" });
  await Promise.all([
    write(root, "image.bin", Buffer.from([0, 0x80, 0xFF])),
    write(root, "app.ts", "unfinished-content\n"),
  ]);
  await git(root, "add", "image.bin");
  const changes = await getGitChanges(root, 3500);
  assert.deepEqual({ staged: changes.staged, status: changes.status }, {
    staged: true, status: "A  image.bin",
  });
  assert.doesNotMatch(changes.diff, /unfinished-content/u);
});

test("untracked preview handles quoted paths and ignores sensitive traversal boundaries", async (t) => {
  const { root } = await fixture(t, { ".gitignore": "*.ignore\n" });
  const inputs = {
    "docs/新建/文件.md": "说明正文\n第二行\n",
    "docs/ignore.ignore": "ignored-marker",
    "docs/node_modules/pkg/file.js": "node-modules-marker",
    "docs/levels/a/b/c/too-deep.md": "deep-marker",
    "docs/pnpm-lock.yaml": "lock-marker",
    "docs/app.min.js": "generated-marker",
    "docs/big.txt": "large-marker".repeat(3300),
    "docs/data.bin": Buffer.from("binary-marker\0"),
    "bare/config": "bare-marker",
  };
  if (process.platform !== "win32") inputs["docs/行\n名称.md"] = "quoted-path-marker";
  await Promise.all([
    ...Object.entries(inputs).filter(([name]) => name !== "bare/config")
      .map(([file, contents]) => write(root, file, contents)),
    mkdir(path.join(root, "nested")),
    mkdir(path.join(root, "bare")),
  ]);
  await Promise.all([
    git(path.join(root, "nested"), "init", "-q"),
    git(path.join(root, "bare"), "init", "--bare", "-q"),
  ]);
  // The marker is a regular file inside a bare repository.
  await write(root, "bare/dev.txt", inputs["bare/config"]);
  await write(root, "nested/dev.txt", "nested-repo-marker");
  if (process.platform !== "win32") {
    await symlink(path.join(root, ".gitignore"), path.join(root, "docs", "linked.md"));
  }
  const changes = await getGitChanges(root, 3500);
  assert.equal(changes.staged, false);
  assert.match(changes.diff, /\+\+\+ b\/docs\/新建\/文件\.md\n\+说明正文\n\+第二行/u);
  if (process.platform !== "win32") assert.match(changes.diff, /\+quoted-path-marker/u);
  assert.doesNotMatch(changes.diff,
    /ignored-marker|node-modules-marker|deep-marker|lock-marker|generated-marker|large-marker|binary-marker|bare-marker|nested-repo-marker|\+\+\+ b\/docs\/linked\.md/u);
});

test("an untracked-only workspace previews at most eight text files", async (t) => {
  const { root } = await fixture(t, { ".gitignore": "" });
  await Promise.all(Array.from({ length: 12 }, (_, index) => write(root,
    `files/${String(index).padStart(2, "0")}.md`, `preview-${index}\n`)));
  const { diff } = await getGitChanges(root, 3500);
  assert.equal(diff.match(/^\+\+\+ /gmu)?.length, 8);
  assert.match(diff, /preview-7/u);
  assert.doesNotMatch(diff, /preview-8/u);
});

test("quoted Git octal bytes decode together and UTF-16 cutoff keeps emoji intact", async (t) => {
  assert.equal(unquoteGitPath(String.raw`"\344\270\255\346\226\207\t路径.md"`), "中文\t路径.md");
  const { root } = await fixture(t, { "file.ts": "before\n" });
  await write(root, "file.ts", "句子🚀剩余\n");
  const { diff } = await getGitChanges(root, 3500);
  const emoji = diff.indexOf("🚀");
  assert.notEqual(emoji, -1);
  const bounded = await getGitChanges(root, emoji + 1);
  assert.equal(bounded.diff, diff.slice(0, emoji));
});

test("conflicts do not count as staged changes or enter a staged patch", async (t) => {
  const { root } = await fixture(t, { "merge.txt": "base\n", "work.txt": "before\n" });
  const main = (await git(root, "branch", "--show-current")).stdout.trim();
  await git(root, "checkout", "-qb", "feature-test");
  await write(root, "merge.txt", "feature side\n");
  await git(root, "add", "merge.txt");
  await commit(root);
  await git(root, "checkout", "-q", main);
  await write(root, "merge.txt", "main side\n");
  await git(root, "add", "merge.txt");
  await commit(root);
  await assert.rejects(git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "merge", "--no-edit", "feature-test"));
  const conflicted = await getGitChanges(root, 3500);
  assert.equal(conflicted.staged, false);
  assert.equal(conflicted.status, "UU merge.txt");
  assert.match(conflicted.diff, /merge\.txt/u);
  await write(root, "work.txt", "staged-content\n");
  await git(root, "add", "work.txt");
  const staged = await getGitChanges(root, 3500);
  assert.equal(staged.staged, true);
  assert.equal(staged.status, "M  work.txt");
  assert.doesNotMatch(staged.diff, /merge\.txt/u);
});

test("linked worktree changes are collected from their own index and working directory", async (t) => {
  const { root, folder } = await fixture(t, { "shared.txt": "before\n" });
  const linked = path.join(folder, "linked");
  await git(root, "worktree", "add", "--detach", linked, "HEAD");
  await Promise.all([
    write(linked, "shared.txt", "linked-only\n"),
    write(root, "shared.txt", "original-only\n"),
  ]);
  const changes = await getGitChanges(linked, 3500);
  assert.match(changes.diff, /linked-only/u);
  assert.doesNotMatch(changes.diff, /original-only/u);
});

test("submodule patch collection leaves nested worktree contents in their own repository", async (t) => {
  const { root, folder } = await fixture(t, { ".gitignore": "" });
  const child = path.join(folder, "child");
  await mkdir(child);
  await git(child, "init", "-q");
  await write(child, "source.txt", "base\n");
  await git(child, "add", "-A");
  await commit(child);
  await git(root, "-c", "protocol.file.allow=always", "submodule", "add", child, "module");
  await commit(root);
  await git(root, "config", "diff.submodule", "diff");
  await write(path.join(root, "module"), "source.txt", "uncommitted-submodule\n");
  const changes = await getGitChanges(root, 3500);
  assert.match(changes.status, /module/u);
  assert.doesNotMatch(changes.diff, /uncommitted-submodule/u);
});

test("a staged path beyond the bounded status output still blocks worktree diffs", async (t) => {
  const files = Object.fromEntries(Array.from({ length: 450 }, (_, index) =>
    [`a-${String(index).padStart(3, "0")}-${"x".repeat(150)}.txt`, "before\n"]));
  files["zzzz.txt"] = "before\n";
  const { root } = await fixture(t, files);
  await Promise.all(Object.keys(files).map((name) => write(root, name, "working-only\n")));
  await write(root, "zzzz.txt", "index-only\n");
  await git(root, "add", "zzzz.txt");
  const changes = await getGitChanges(root, 3500);
  assert.equal(changes.staged, true);
  assert.equal(changes.status, "M  zzzz.txt");
  assert.match(changes.diff, /index-only/u);
  assert.doesNotMatch(changes.diff, /working-only/u);
});
