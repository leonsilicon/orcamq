import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readConfig } from "./config.ts";
import { sharedGitDirectory } from "./repository.ts";

const landingSchema = z.object({
  branch: z.string(),
  worktree: z.string(),
  /** The branch's commit when it was queued last. */
  head: z.string(),
  /** What the change is, for an agent that resolves its conflicts or repairs it. */
  request: z.string(),
  /** The commands of its tests. orcamq doesn't run them: they are for `landed` and for repairs. */
  tests: z.array(z.string()).default([]),
  /** The target's commit after the landing. */
  tip: z.string().optional(),
  /** `checked` is for projects that check what has landed: orcamq never sets it. */
  state: z.enum(["queued", "landed", "checked", "stuck"]),
  /** The files whose conflicts the agent resolved. */
  resolved: z.array(z.string()).default([]),
  /** Regenerated files that kept the target's version in a conflict. */
  regenerate: z.array(z.string()).default([]),
});

/** A branch on its way to the target. Its record stays until `removeLanding`. */
export type Landing = z.infer<typeof landingSchema>;

export const landingsDirectory = (cwd: string): string => join(sharedGitDirectory(cwd), readConfig(cwd).records);
/** The record's file, whose time says when it changed last. */
export const landingFile = (cwd: string, branch: string): string => join(landingsDirectory(cwd), `${encodeURIComponent(branch)}.json`);
const read = (file: string): Landing => landingSchema.parse(JSON.parse(readFileSync(file, "utf8")));

export function readLanding(cwd: string, branch: string): Landing | undefined {
  const file = landingFile(cwd, branch);
  return existsSync(file) ? read(file) : undefined;
}

/** Replaces the record in one step, so that nobody reads half of it. */
export function writeLanding(cwd: string, landing: Landing): void {
  const file = landingFile(cwd, landing.branch);
  mkdirSync(landingsDirectory(cwd), { recursive: true });
  const draft = `${file}.${process.pid}`;
  writeFileSync(draft, `${JSON.stringify(landing, null, 2)}\n`);
  renameSync(draft, file);
}

export const removeLanding = (cwd: string, branch: string): void => rmSync(landingFile(cwd, branch), { force: true });

export function listLandings(cwd: string): Landing[] {
  const directory = landingsDirectory(cwd);
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .map((name) => read(join(directory, name)));
}

export function describeLandings(cwd: string): string {
  const lines = listLandings(cwd).map(({ state, branch, request, tests }) =>
    [`${state.padEnd(7)}  ${branch}`, ...request.split("\n"), ...tests].join("\n         "),
  );
  return lines.join("\n") || "The queue has no record of any branch.";
}
