import { existsSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { z } from "zod";
import { gitOrThrow, mainCheckout } from "./repository.ts";

export const configFile = "orcamq.json";
/** git-airfield's own configuration. */
export const runwayFile = ".runway.toml";

const configSchema = z.strictObject({
  $schema: z.string().optional(),
  /** The branch that everything lands on. The same as `target` in `.runway.toml`. */
  target: z.string().default("main"),
  /**
   * The remote whose target branch everything lands on, for projects where others push there too. The queue then runs in a clone
   * of its own, and never touches the main checkout. Without it, branches land on the main checkout's target branch.
   */
  remote: z.string().optional(),
  /** The remote that gets the target branch after each landing on the main checkout. Without it, nothing is pushed. */
  push: z.string().optional(),
  /** The folder in the shared Git directory for the queue's records, for a project that had some before orcamq. */
  records: z.string().default("orcamq"),
  /** Globs of files that a tool writes. In a conflict they keep the target's version, for the tool to write again. */
  regenerated: z.array(z.string()).default([]),
  /** Runs in the main checkout after each landing, with the landing as JSON on its input. */
  landed: z.string().optional(),
  /** Runs in the worktree before a branch is queued, with the landing as JSON on its input. Refuses it by failing. */
  check: z.string().optional(),
  /** What agents are told to run, for a project with commands of its own around these. */
  commands: z.object({ land: z.string().default("orcamq land"), wait: z.string().default("orcamq wait") }).prefault({}),
  /** What a session is told that repairs a branch, after what went wrong. */
  repairNote: z.string().optional(),
  /** The model of the agent that resolves conflicts. */
  model: z.string().optional(),
});
export type Config = z.infer<typeof configSchema>;

/** The configuration in the main checkout. A branch's own counts only while that has none, as when the project gets its queue. */
export function readConfig(cwd: string): Config {
  const main = join(mainCheckout(cwd), configFile);
  const own = join(gitOrThrow(["rev-parse", "--show-toplevel"], cwd), configFile);
  const file = existsSync(main) ? main : own;
  if (!existsSync(file)) throw new Error(`There is no ${file}. Make one with: orcamq init`);
  const parsed = configSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) throw new Error(`${file} is wrong:\n${z.prettifyError(parsed.error)}`);
  if (parsed.data.remote !== undefined && parsed.data.push !== undefined)
    throw new Error(`${file} is wrong:\nWith "remote", the queue pushes by itself. Remove "push".`);
  return parsed.data;
}

export const isRegenerated = (file: string, { regenerated }: Pick<Config, "regenerated">): boolean =>
  regenerated.some((glob) => matchesGlob(file, glob));
