import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { type Config, readConfig, runwayFile } from "./config.ts";
import { landingsDirectory } from "./landings.ts";
import { findAirfield, mainCheckout, sharedGitDirectory } from "./repository.ts";
import { run, runOrThrow } from "./run.ts";

/** Landings take seconds. This is for a queue that waits for others, or whose process has died. */
const landingTimeoutMs = 10 * 60_000;
const attempts = 3;
const fetchAttempts = 6;
/** How git-airfield says that it stopped by itself, most often because the remote could not be reached. */
const stoppedByItself = "drain stopped:";
/** How Git says that somebody else pushed while the queue did. The branch is still queued then, and the queue only has to go on. */
const overtaken = /cannot lock ref|incorrect old value|\[rejected\]|fetch first|non-fast-forward/;
const overtakenAttempts = 10;

const verdictSchema = z.object({
  state: z.string(),
  reason: z.string().optional(),
  card: z.object({ reason: z.string(), summary: z.string(), tail: z.string().optional() }).optional(),
});
type Verdict = z.infer<typeof verdictSchema>;

type RemoteConfig = Config & { remote: string };

function remoteConfig(cwd: string): RemoteConfig {
  const config = readConfig(cwd);
  if (config.remote === undefined) throw new Error("This project's queue lands on the main checkout's branch, not on a remote's.");
  return { ...config, remote: config.remote };
}

/**
 * Updates the remote's target branch, which all worktrees share. When two fetch at the same moment, Git lets one of them write
 * it and fails the other, which then only has to look again.
 */
export async function fetchTarget(cwd: string): Promise<void> {
  const { remote, target } = remoteConfig(cwd);
  for (let attempt = 1; ; attempt += 1) {
    const fetched = await run(cwd, "git", ["fetch", remote, target]);
    if (fetched.ok) return;
    if (attempt === fetchAttempts || !fetched.err.includes("cannot lock ref"))
      throw new Error(`"git fetch ${remote} ${target}" failed in ${cwd}:\n${fetched.err}`);
    await sleep(attempt * 200);
  }
}

/** The queue's clone, made on first use. */
async function openClone(cwd: string, { remote, target }: RemoteConfig): Promise<string> {
  const clone = join(landingsDirectory(cwd), "queue");
  if (existsSync(clone)) return clone;
  const url = await runOrThrow(cwd, "git", ["remote", "get-url", remote]);
  mkdirSync(landingsDirectory(cwd), { recursive: true });
  // Another session may make it at the same moment: the first rename wins.
  const draft = mkdtempSync(`${clone}-`);
  try {
    const git = async (...args: string[]) => runOrThrow(draft, "git", args);
    await git("init", "--quiet", `--initial-branch=${target}`);
    // Reads the commits that are here already from this repository instead of copying them.
    writeFileSync(join(draft, ".git/objects/info/alternates"), `${join(sharedGitDirectory(cwd), "objects")}\n`);
    await git("remote", "add", remote, url);
    await git("fetch", "--quiet", "--no-tags", remote, target);
    await git("sparse-checkout", "set", "--no-cone", `/${runwayFile}`);
    await git("checkout", "--quiet", "-B", target, `${remote}/${target}`);
    if (!existsSync(join(draft, runwayFile))) throw new Error(`${remote}/${target} has no ${runwayFile}, which configures the queue. Push one first.`);
    try {
      renameSync(draft, clone);
    } catch (error) {
      if (!existsSync(clone)) throw error;
    }
  } finally {
    rmSync(draft, { recursive: true, force: true });
  }
  return clone;
}

/** Where git-airfield runs: the main checkout, or the queue's own clone when it lands on a remote. */
export async function queueFolder(cwd: string): Promise<string> {
  return readConfig(cwd).remote === undefined ? mainCheckout(cwd) : openClone(cwd, remoteConfig(cwd));
}

/** Queues the commit checked out in `cwd` as `id`. */
async function submit(airfield: string, clone: string, cwd: string, id: string): Promise<void> {
  await runOrThrow(clone, "git", ["fetch", "--quiet", "--no-tags", cwd, `+HEAD:refs/heads/${id}`]);
  // git-airfield queues the branch of the folder it runs in, so this makes one in the clone, with nothing but the configuration in it.
  const folder = mkdtempSync(join(clone, ".git", "submit-"));
  try {
    await runOrThrow(clone, "git", ["worktree", "add", "--quiet", "--force", folder, id]);
    await runOrThrow(folder, airfield, ["submit"]);
  } finally {
    await run(clone, "git", ["worktree", "remove", "--force", folder]);
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Starts a queue that stopped because of an error again. One that a person paused stays paused. */
async function resumeAfterError(airfield: string, clone: string): Promise<void> {
  const { paused } = z.object({ paused: z.string().nullable() }).parse(JSON.parse(await runOrThrow(clone, airfield, ["status"])));
  if (paused?.startsWith(stoppedByItself)) await runOrThrow(clone, airfield, ["resume"]);
}

/** What happened to `id`, also when others push at the same moment as the queue, which then stops. */
async function verdictOn(airfield: string, clone: string, id: string): Promise<Verdict> {
  for (let attempt = 1; ; attempt += 1) {
    const verdict = await askVerdict(airfield, clone, id);
    const { state, reason = "" } = verdict;
    const isOvertaken = state === "paused" && reason.startsWith(stoppedByItself) && overtaken.test(reason);
    if (!isOvertaken || attempt === overtakenAttempts) return verdict;
    await sleep(attempt * 100);
    await resumeAfterError(airfield, clone);
  }
}

async function askVerdict(airfield: string, clone: string, id: string): Promise<Verdict> {
  const { out, err, timedOut } = await run(clone, airfield, ["wait", id], landingTimeoutMs);
  if (timedOut) throw new Error(`${id} is still queued after ${landingTimeoutMs / 60_000} minutes. Look at the queue. Landing it again is safe.`);
  if (out === "") throw new Error(`git-airfield couldn't say what happened to ${id}: ${err}`);
  return verdictSchema.parse(JSON.parse(out));
}

/**
 * Lands the commits of the worktree `cwd` on the remote's target branch, and returns once they are there. The worktree is rebased
 * first, so that its session, which knows the change, resolves a conflict with what has landed before. Returns the branch.
 */
export async function landOnRemote(cwd: string, say: (line: string) => void = console.log): Promise<string> {
  const config = remoteConfig(cwd);
  const { remote, target } = config;
  const airfield = findAirfield(cwd);
  const uncommitted = await runOrThrow(cwd, "git", ["status", "--porcelain", "--untracked-files=no"]);
  if (uncommitted !== "") throw new Error(`Commit everything first:\n${uncommitted}`);
  const branch = await runOrThrow(cwd, "git", ["branch", "--show-current"]);
  if (branch === target) throw new Error(`The queue lands other branches on ${target}, not ${target} itself.`);
  const id = branch || `detached-${basename(cwd)}`;

  /** Returns whether anything is left to land. */
  const rebase = async () => {
    await fetchTarget(cwd);
    if (!(await run(cwd, "git", ["rebase", `${remote}/${target}`])).ok) {
      await run(cwd, "git", ["rebase", "--abort"]);
      throw new Error(`Your commits conflict with ${target}. Run "git rebase ${remote}/${target}", resolve the conflicts, then land it again.`);
    }
    return (await runOrThrow(cwd, "git", ["rev-list", "--count", `${remote}/${target}..HEAD`])) !== "0";
  };

  for (let attempt = 1; await rebase(); attempt += 1) {
    const clone = await openClone(cwd, config);
    await resumeAfterError(airfield, clone);
    await submit(airfield, clone, cwd, id);
    say(`Queued ${id}`);
    const { state, reason, card } = await verdictOn(airfield, clone, id);
    if (state === "landed") {
      // The queue lands copies when the target has moved meanwhile. This makes them the worktree's commits.
      await rebase();
      return id;
    }
    if (state === "paused") throw new Error(`${id} is queued, but the queue is paused: ${reason ?? "no reason given"}\nIt lands once the queue resumes.`);
    // Another branch landed after the rebase above and conflicts with this one: rebase again.
    if (attempt === attempts || card?.reason !== "conflict")
      throw new Error([`${id} didn't land: ${card?.summary ?? state}`, card?.tail].filter(Boolean).join("\n"));
  }
  return id;
}
