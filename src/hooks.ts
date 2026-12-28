import { spawnSync } from "node:child_process";
import { backOff } from "exponential-backoff";
import { z } from "zod";
import { readConfig } from "./config.ts";
import { fixConflict } from "./fix.ts";
import { type Landing, readLanding, writeLanding } from "./landings.ts";
import { currentBranch, git, gitOrThrow, gitPaths, isCheckedOut, mainCheckout } from "./repository.ts";

/** git-airfield starts the fixer for an item's first three attempts. */
const fixerAttempts = 3;
const tenMinutes = 10 * 60 * 1000;

const landedSchema = z.object({ id: z.string(), head: z.string(), tip: z.string() });
const failedSchema = z.object({
  item: z.object({ id: z.string(), attempt: z.number() }),
  card: z.object({ reason: z.string(), summary: z.string(), tail: z.string().optional() }),
});

/** Shows a notification: nobody reads the log of a background job. */
export function notify(title: string, message: string): void {
  if (process.platform === "darwin") {
    const script = ["on run {message, heading}", "display notification message with title heading", "end run"];
    spawnSync("/usr/bin/osascript", [...script.flatMap((line) => ["-e", line]), message, title]);
  } else spawnSync("notify-send", [title, message]);
}

/** Starts a Claude session in `worktree`, in an Orca tab. */
export function startSession(worktree: string, prompt: string): void {
  const { status, stderr, error } = spawnSync(
    "orca",
    ["agent", "launch", "--agent", "claude", "--surface", "terminal", "--worktree", `path:${worktree}`, "--prompt", prompt],
    { encoding: "utf8" },
  );
  if (status !== 0) throw new Error(`Orca started no session in ${worktree}: ${error?.message ?? stderr.trim()}`);
}

/** Pushes the target branch to `remote`, never forced. A newer landing that overtakes it counts as success. */
export async function pushTarget(cwd: string, remote: string, target: string, startingDelay = 30_000): Promise<void> {
  const main = mainCheckout(cwd);
  await backOff(
    async () => {
      const push = git(["push", remote, `refs/heads/${target}:refs/heads/${target}`], main, {
        timeoutMs: tenMinutes,
        env: { GIT_TERMINAL_PROMPT: "0" },
      });
      if (!push.ok) throw new Error(push.err || "git push timed out.");
    },
    // Two pushes at once refuse one of them, and the second attempt then has nothing left to push.
    { numOfAttempts: 5, startingDelay, timeMultiple: 2, maxDelay: tenMinutes },
  );
}

/** After a landing: records it, warns when the main checkout didn't follow, pushes, and runs the project's own command. */
export async function reportLanded(input: unknown, cwd: string, warn: typeof notify = notify): Promise<void> {
  const { id, head, tip } = landedSchema.parse(input);
  const { target, push, landed: command } = readConfig(cwd);
  const main = mainCheckout(cwd);
  const landing = readLanding(main, id);
  const landed: Landing | undefined = landing && { ...landing, state: "landed", tip };
  if (landed) writeLanding(main, landed);

  // The branch's own files. A branch that was on the target's tip already has no older merge base: its last commit has to do.
  const changed = new Set([
    ...gitPaths(["diff", "--name-only", "-z", `${tip}...${head}`], main),
    ...gitPaths(["diff", "--name-only", "-z", `${tip}^`, tip], main),
  ]);
  const behind = gitPaths(["diff", "--name-only", "-z", "HEAD"], main).filter((file) => changed.has(file));
  if (behind.length > 0) warn(`The main checkout is behind ${target}`, `A commit of these files undoes ${id}: ${behind.join(", ")}`);

  if (command !== undefined) {
    const json = JSON.stringify(landed ?? { branch: id, head, tip, state: "landed" });
    const { status } = spawnSync("sh", ["-c", command], { cwd: main, input: json, stdio: ["pipe", "inherit", "inherit"] });
    if (status !== 0) warn(`After the landing of ${id}`, `"${command}" failed with ${status ?? "a signal"}.`);
  }
  if (push !== undefined) {
    try {
      await pushTarget(main, push, target);
    } catch (error) {
      warn(`${target} was not pushed to ${push}`, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
}

/** Starts a session for a branch that the queue can't land by itself. */
export function reportStuck(branch: string, reason: string, cwd: string, start: typeof startSession = startSession): void {
  const { target, commands, repairNote = `Repair this in this worktree, commit it, and land it with \`${commands.land}\`.` } = readConfig(cwd);
  const landing = readLanding(cwd, branch);
  if (!landing) throw new Error(`${branch} is stuck, and wasn't queued with ${commands.land}: ${reason}`);
  writeLanding(cwd, { ...landing, state: "stuck" });
  start(
    landing.worktree,
    [
      `The merge queue couldn't land ${branch} (${git(["rev-parse", branch], cwd).out}) on ${target}:`,
      reason,
      `What its author said:\n${landing.request}`,
      ...(landing.tests.length > 0 ? [`Its tests:\n${landing.tests.join("\n")}`] : []),
      repairNote,
    ].join("\n\n"),
  );
}

/** After a failure: reports it, unless the fixer is about to resolve the conflict. */
export function reportFailed(input: unknown, cwd: string, start: typeof startSession = startSession): void {
  const { item, card } = failedSchema.parse(input);
  if (card.reason === "conflict" && item.attempt <= fixerAttempts && isCheckedOut(item.id, cwd)) return;
  reportStuck(item.id, [card.summary, card.tail].filter(Boolean).join("\n"), cwd, start);
}

/** git-airfield's fixer: resolves a conflict, and starts a session for the branch when it can't. */
export async function fixOrReport(cwd: string, reason: string | undefined): Promise<void> {
  // Other failures go to `reportFailed`.
  if (reason !== "conflict") return;
  const branch = currentBranch(cwd);
  try {
    await fixConflict(cwd);
    console.log(`${branch} is rebased and queued again at ${gitOrThrow(["rev-parse", "--short", "HEAD"], cwd)}.`);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    console.error(why);
    reportStuck(branch, why, cwd);
  }
}
