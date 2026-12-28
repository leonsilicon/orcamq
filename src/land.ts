import { spawnSync } from "node:child_process";
import { readConfig } from "./config.ts";
import { type Landing, readLanding, removeLanding, writeLanding } from "./landings.ts";
import { currentBranch, gitOrThrow, submit } from "./repository.ts";

/**
 * Replaces the commits of a branch that merged the target by one commit with the same files, because git-airfield replays
 * commits one by one and refuses a merge. A branch without merges keeps its commits.
 */
export function flattenMerges(cwd: string, target: string): void {
  const base = gitOrThrow(["merge-base", target, "HEAD"], cwd);
  if (gitOrThrow(["rev-list", "--merges", "--count", `${base}..HEAD`], cwd) === "0") return;
  const own = gitOrThrow(["rev-list", "--no-merges", "--reverse", `${target}..HEAD`], cwd).split("\n").filter(Boolean);
  const messages = own.map((sha) => gitOrThrow(["log", "-1", "--format=%B", sha], cwd));
  const message = messages.length === 1 ? messages.join() : [`Land ${currentBranch(cwd)}`, ...messages].join("\n\n");
  const commit = gitOrThrow(["commit-tree", "HEAD^{tree}", "-p", base, "-m", message], cwd);
  // The files are the same, so this moves the branch only.
  gitOrThrow(["reset", "--soft", commit], cwd);
}

export interface LandOptions {
  cwd: string;
  request: string;
  tests?: string[];
}

/** Queues the branch checked out in `cwd`, and returns its record. */
export function land({ cwd, request, tests = [] }: LandOptions, queue: (cwd: string) => unknown = submit): Landing {
  const { target, check, remote } = readConfig(cwd);
  if (remote !== undefined) throw new Error(`This project's queue lands on ${remote}: use landOnRemote.`);
  const branch = currentBranch(cwd);
  if (branch === "" || branch === target)
    throw new Error(`Run this in the worktree of a branch, not on ${branch || "a detached HEAD"}.`);
  const uncommitted = gitOrThrow(["status", "--porcelain"], cwd);
  if (uncommitted !== "") throw new Error(`Commit everything first:\n${uncommitted}`);
  if (gitOrThrow(["rev-list", "--count", `${target}..HEAD`], cwd) === "0")
    throw new Error(`${branch} has no commit that ${target} lacks.`);

  const worktree = gitOrThrow(["rev-parse", "--show-toplevel"], cwd);
  const landing = (): Landing => ({
    branch,
    worktree,
    head: gitOrThrow(["rev-parse", "HEAD"], cwd),
    request,
    tests,
    state: "queued",
    resolved: [],
    regenerate: [],
  });
  if (check !== undefined) {
    const { status, stdout, stderr } = spawnSync("sh", ["-c", check], { cwd: worktree, encoding: "utf8", input: JSON.stringify(landing()) });
    if (status !== 0) throw new Error(`"${check}" refused the branch:\n${`${stdout}${stderr}`.trim()}`);
  }
  flattenMerges(cwd, target);
  const queued = landing();
  const earlier = readLanding(cwd, branch);
  writeLanding(cwd, queued);
  try {
    queue(cwd);
  } catch (error) {
    if (earlier) writeLanding(cwd, earlier);
    else removeLanding(cwd, branch);
    throw error;
  }
  return queued;
}
