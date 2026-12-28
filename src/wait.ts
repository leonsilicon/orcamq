import { setTimeout as sleep } from "node:timers/promises";
import { readConfig } from "./config.ts";
import { readLanding } from "./landings.ts";
import { git, mainCheckout } from "./repository.ts";

export interface WaitOptions {
  timeoutMs?: number;
  pollMs?: number;
  say?: (line: string) => void;
}

/**
 * Waits until the queued `branch` has landed, also while an agent resolves its conflicts or a session repairs it. Returns
 * false when `timeoutMs` ran out first.
 */
export async function waitForLanding(
  cwd: string,
  branch: string,
  { timeoutMs = Number.POSITIVE_INFINITY, pollMs = 1000, say = console.log }: WaitOptions = {},
): Promise<boolean> {
  // The worktree may be removed while this waits.
  const main = mainCheckout(cwd);
  const { target, commands } = readConfig(main);
  const end = Date.now() + timeoutMs;
  let isKnown = false;
  let wasStuck = false;
  for (;;) {
    const landing = readLanding(main, branch);
    if (landing === undefined) {
      // Whoever cleans up removes a landed branch and then its record.
      if (isKnown && !git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], main).ok) return true;
      throw new Error(`${branch} isn't in the queue. Land it with: ${commands.land}`);
    }
    isKnown = true;
    if (landing.state === "landed" || landing.state === "checked") return true;
    const isStuck = landing.state === "stuck";
    if (isStuck && !wasStuck)
      say(`The queue couldn't land ${branch} by itself. Another session repairs it in its worktree: leave that alone. This waits until it is on ${target}.`);
    wasStuck = isStuck;
    if (Date.now() >= end) return false;
    await sleep(pollMs);
  }
}
