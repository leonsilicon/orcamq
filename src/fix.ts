import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runAgent } from "./agent.ts";
import { isRegenerated, readConfig } from "./config.ts";
import { readLanding, writeLanding } from "./landings.ts";
import { currentBranch, git, gitOrThrow, gitPaths, submit } from "./repository.ts";

/** What the agent may use: it edits files in the worktree and reads history. orcamq runs every other Git command. */
const allowedTools = [
  ...["Read", "Edit", "Write", "Glob", "Grep"],
  ...["show", "log", "diff", "blame", "rm"].map((command) => `Bash(git ${command}:*)`),
];
const thirtyMinutes = 30 * 60 * 1000;

export interface Conflict {
  cwd: string;
  branch: string;
  target: string;
  request: string;
  files: string[];
  model?: string | undefined;
}

/** Lets Claude Code resolve the conflicts in `files`, in the worktree whose rebase stopped on them. */
async function resolveWithAgent({ cwd, branch, target, request, files, model }: Conflict): Promise<void> {
  const prompt = `Resolve the merge conflicts in this worktree. The branch ${branch} is being rebased onto ${target}, and Git stopped at a commit that conflicts.

Files with conflicts:
${files.map((file) => `- ${file}`).join("\n")}

In the conflict markers, the first side (HEAD) is ${target}, with the work of other sessions that landed first. The second side is this branch. \`git show REBASE_HEAD\` shows the branch's commit, and \`git log -p -5 ${target} -- <file>\` shows what ${target} changed.

What the branch's author said about it:
${request}

Rules:
- Keep what both sides intended. Never drop ${target}'s change to make the branch's fit. When both sides changed the same behaviour, keep ${target}'s structure and apply the branch's intent to it.
- When one side deleted or moved a file that the other changed, find where that code lives now and apply the change there. Delete a file with \`git rm\`.
- Edit only what the conflicts need, including callers that no longer match. Leave no conflict marker behind.
- Don't stage, commit, continue the rebase, compile or test: that happens after you.
- When you can't tell what is right, leave the markers of that conflict in place and say why. A session with more context then takes over.`;
  await runAgent({ cwd, prompt, allowedTools, timeoutMs: thirtyMinutes, model });
}

const conflicts = (cwd: string) => gitPaths(["diff", "--name-only", "--diff-filter=U", "-z"], cwd);

const isRebasing = (cwd: string) =>
  existsSync(gitOrThrow(["rev-parse", "--path-format=absolute", "--git-path", "rebase-merge"], cwd));

/** Takes the target's version, which a rebase calls "ours", or the branch's where the target never had the file. */
function takeTargetsVersion(file: string, cwd: string): void {
  const stages = gitOrThrow(["ls-files", "--unmerged", "--", file], cwd)
    .split("\n")
    .map((line) => line.split(/\s+/)[2]);
  if (stages.includes("2")) gitOrThrow(["checkout", "--ours", "--", file], cwd);
  else if (stages.includes("1")) rmSync(join(cwd, file), { force: true });
  gitOrThrow(["add", "--all", "--", file], cwd);
}

const hasMarkers = (file: string, cwd: string) =>
  existsSync(join(cwd, file)) && /^(?:<{7}|>{7}) /m.test(readFileSync(join(cwd, file), "utf8"));

/**
 * Rebases the branch in `cwd` onto the target and queues it again. An agent resolves what Git can't, and regenerated files
 * take the target's version. Throws, with the branch as it was, when a conflict stays open.
 */
export async function fixConflict(
  cwd: string,
  resolve: (conflict: Conflict) => unknown = resolveWithAgent,
  queue: (cwd: string) => unknown = submit,
): Promise<void> {
  const config = readConfig(cwd);
  const { target, model } = config;
  const branch = currentBranch(cwd);
  const landing = readLanding(cwd, branch);
  const resolved = new Set(landing?.resolved);
  const regenerate = new Set(landing?.regenerate);
  try {
    let step = git(["rebase", target], cwd);
    while (isRebasing(cwd)) {
      const files = conflicts(cwd);
      if (files.length === 0) throw new Error(`The rebase stopped: ${step.err || step.out}`);
      const byTool = files.filter((file) => isRegenerated(file, config));
      for (const file of byTool) {
        takeTargetsVersion(file, cwd);
        regenerate.add(file);
      }
      const forAgent = files.filter((file) => !byTool.includes(file));
      if (forAgent.length > 0) {
        await resolve({ cwd, branch, target, request: landing?.request ?? "(no note)", files: forAgent, model });
        const open = forAgent.filter((file) => hasMarkers(file, cwd));
        if (open.length > 0) throw new Error(`The agent left conflicts in ${open.join(", ")}.`);
        for (const file of forAgent) resolved.add(file);
      }
      gitOrThrow(["add", "--all"], cwd);
      // Agents' terminals set GIT_EDITOR=false, which the queue inherits and which wins over core.editor.
      step = git(["rebase", "--continue"], cwd, { env: { GIT_EDITOR: "true" } });
    }
    if (!step.ok) throw new Error(`git rebase failed: ${step.err || step.out}`);
  } catch (error) {
    if (isRebasing(cwd)) gitOrThrow(["rebase", "--abort"], cwd);
    throw error;
  }
  if (landing)
    writeLanding(cwd, {
      ...landing,
      head: gitOrThrow(["rev-parse", "HEAD"], cwd),
      state: "queued",
      resolved: [...resolved],
      regenerate: [...regenerate],
    });
  queue(cwd);
}
