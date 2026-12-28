import { existsSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { z } from "zod";
import { mainCheckout } from "./repository.ts";

export const configFile = "orcamq.json";

const configSchema = z.strictObject({
  $schema: z.string().optional(),
  /** The branch that everything lands on. The same as `target` in `.runway.toml`. */
  target: z.string().default("main"),
  /** The remote that gets the target branch after each landing. Without it, nothing is pushed. */
  push: z.string().optional(),
  /** Globs of files that a tool writes. In a conflict they keep the target's version, for the tool to write again. */
  regenerated: z.array(z.string()).default([]),
  /** Runs in the main checkout after each landing, with the landing as JSON on its input. */
  landed: z.string().optional(),
  /** Runs in the worktree before a branch is queued, with the landing as JSON on its input. Refuses it by failing. */
  check: z.string().optional(),
  /** What a session is told that repairs a branch, after what went wrong. */
  repairNote: z.string().default("Repair this in this worktree, commit it, and land it with `orcamq land`."),
  /** The model of the agent that resolves conflicts. */
  model: z.string().optional(),
});
export type Config = z.infer<typeof configSchema>;

/** The configuration in the main checkout, never a branch's own. */
export function readConfig(cwd: string): Config {
  const file = join(mainCheckout(cwd), configFile);
  if (!existsSync(file)) throw new Error(`There is no ${file}. Make one with: orcamq init`);
  const parsed = configSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) throw new Error(`${file} is wrong:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export const isRegenerated = (file: string, { regenerated }: Pick<Config, "regenerated">): boolean =>
  regenerated.some((glob) => matchesGlob(file, glob));
