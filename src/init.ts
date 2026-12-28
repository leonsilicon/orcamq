import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configFile, runwayFile } from "./config.ts";
import { currentBranch, mainCheckout } from "./repository.ts";

/** The main checkout's own orcamq where it has one, or the one on PATH. The queue runs these outside of any package manager. */
const command = (name: string) =>
  `main="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"; PATH="$main/node_modules/.bin:$PATH" orcamq ${name}`;

const remoteRunway = (target: string, remote: string) => `# The local merge queue: https://github.com/leonsilicon/orcamq
# The queue reads this file from its own clone, .git/orcamq/queue, which follows ${remote}/${target}. A version without a [[gate]] or with an
# unknown key stops every landing.
target = "${target}"
push = "${remote}"
batch = 1
jobs = 1

# Nothing is installed in the queue's clone, and only this file is checked out there.
[[gate]]
name = "conflict-markers"
run = '''
if git diff ${target} HEAD | grep -E '^\\+(<<<<<<<|>>>>>>>) '; then
  echo "This branch adds conflict markers."
  exit 1
fi'''
timeout = 120
`;

const runway = (target: string) => `# The local merge queue: https://github.com/leonsilicon/orcamq
# git-airfield reads this file from the main checkout, never from a branch. Leave \`push\` out: it pushes before ${target} moves
# and pauses the queue when the remote can't be reached. \`push\` in ${configFile} pushes after the landing.
target = "${target}"
batch = 1
jobs = 1

# Resolves a conflict in the branch's worktree with an agent, and queues the branch again.
fixer = '''${command("fix")}'''

[hooks]
landed = '''${command("landed")}'''
failed = '''${command("failed")}'''

# Waits while the main checkout has uncommitted edits in files that a landing changes. Add gates of your own below it.
[[gate]]
name = "main-checkout"
run = '''${command("gate")}'''
timeout = 900
`;

/** Writes the two configuration files where they are missing, and returns their names. With `remote`, branches land there. */
export function init(cwd: string, remote?: string): string[] {
  const main = mainCheckout(cwd);
  const target = currentBranch(main);
  if (target === "") throw new Error(`${main} is on no branch. Check out the one that everything lands on.`);
  const files = {
    [configFile]: `${JSON.stringify(remote === undefined ? { target, regenerated: ["**/*.lock", "**/package-lock.json", "**/pnpm-lock.yaml"] } : { target, remote }, null, 2)}\n`,
    [runwayFile]: remote === undefined ? runway(target) : remoteRunway(target, remote),
  };
  const missing = Object.entries(files).filter(([name]) => !existsSync(join(main, name)));
  for (const [name, text] of missing) writeFileSync(join(main, name), text);
  return missing.map(([name]) => name);
}
