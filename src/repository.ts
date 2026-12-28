import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}

export interface GitOptions {
  env?: Record<string, string>;
  timeoutMs?: number;
}

const maxBuffer = 256 * 1024 * 1024;

export function git(args: string[], cwd: string, { env, timeoutMs }: GitOptions = {}): GitResult {
  const { status, stdout, stderr, error } = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
    maxBuffer,
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
  });
  return { ok: status === 0, out: (stdout ?? "").trimEnd(), err: (stderr || error?.message || "").trim() };
}

/** What Git prints, or its error thrown. */
export function gitOrThrow(args: string[], cwd: string, options?: GitOptions): string {
  const { ok, out, err } = git(args, cwd, options);
  if (!ok) throw new Error(`git ${args.join(" ")} failed in ${cwd}:\n${err || out}`);
  return out;
}

/** The paths of a Git command that ends them with NUL (`-z`). */
export const gitPaths = (args: string[], cwd: string): string[] => gitOrThrow(args, cwd).split("\0").filter(Boolean);

/** The Git directory that every worktree shares. */
export const sharedGitDirectory = (cwd: string): string =>
  gitOrThrow(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);

/** The main checkout, where the target branch is checked out. */
export const mainCheckout = (cwd: string): string => dirname(sharedGitDirectory(cwd));

export const currentBranch = (cwd: string): string => gitOrThrow(["branch", "--show-current"], cwd);

/** Whether a worktree has `branch` checked out. */
export const isCheckedOut = (branch: string, cwd: string): boolean =>
  gitOrThrow(["worktree", "list", "--porcelain"], cwd).split("\n").includes(`branch refs/heads/${branch}`);

/** The version that orcamq is tested with. */
const airfieldTool = "github:rokartur/git-airfield@0.3.0";

/** The path of git-airfield: ORCAMQ_AIRFIELD, on PATH, or where mise keeps it. mise installs it when it is missing. */
export function findAirfield(cwd: string): string {
  if (process.env["ORCAMQ_AIRFIELD"]) return process.env["ORCAMQ_AIRFIELD"];
  // mise's shim is on PATH for every version that is installed, but fails where none is chosen.
  if (spawnSync("git-airfield", ["--version"], { cwd }).status === 0) return "git-airfield";
  const locate = () => {
    const { status, stdout } = spawnSync("mise", ["where", airfieldTool], { cwd, encoding: "utf8" });
    const file = join((stdout ?? "").trim(), "git-airfield");
    return status === 0 && existsSync(file) ? file : undefined;
  };
  const found = locate();
  if (found !== undefined) return found;
  spawnSync("mise", ["install", airfieldTool], { cwd, stdio: ["ignore", "ignore", "inherit"], timeout: 5 * 60_000 });
  const installed = locate();
  if (installed !== undefined) return installed;
  throw new Error(`git-airfield isn't installed. Install it with: mise use --global ${airfieldTool}`);
}

/** Queues the branch checked out in `cwd`, and returns git-airfield's reply. */
export function submit(cwd: string): string {
  const { status, stdout, stderr } = spawnSync(findAirfield(cwd), ["submit"], { cwd, encoding: "utf8" });
  if (status !== 0) throw new Error(`git-airfield didn't queue the branch:\n${(stderr || stdout).trim()}`);
  return stdout.trim();
}
