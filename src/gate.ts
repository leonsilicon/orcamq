import { setTimeout as sleep } from "node:timers/promises";
import { readConfig } from "./config.ts";
import { gitPaths, mainCheckout } from "./repository.ts";

const tenMinutes = 10 * 60 * 1000;

/** The files that the landing changes and that have uncommitted edits in the main checkout. */
export function clashingEdits(cwd: string): string[] {
  const main = mainCheckout(cwd);
  const { target } = readConfig(cwd);
  const edited = new Set([
    ...gitPaths(["diff", "--name-only", "--no-renames", "-z", "HEAD"], main),
    ...gitPaths(["ls-files", "--others", "--exclude-standard", "-z"], main),
  ]);
  return gitPaths(["diff", "--name-only", "--no-renames", "-z", target, "HEAD"], cwd).filter((file) => edited.has(file));
}

/**
 * Holds a landing until nobody has uncommitted edits in the files it changes. git-airfield would otherwise move the target
 * and leave the main checkout's files behind, and the next commit there would undo the landing.
 */
export async function waitForCheckout(cwd: string, timeoutMs: number = tenMinutes, pollMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let files = clashingEdits(cwd);
  while (files.length > 0 && Date.now() < deadline) {
    await sleep(pollMs);
    files = clashingEdits(cwd);
  }
  if (files.length > 0)
    throw new Error(`The main checkout has uncommitted edits in files that this landing changes:\n${files.join("\n")}`);
}
