# orcamq

A local merge queue for the coding agents in [Orca](https://orca.dev).

Many agents, each in a worktree of its own, finish at about the same time. With orcamq none of them merges anything: each queues its
branch, and the queue lands one after the other on the main checkout's branch. When two conflict, an agent resolves it. When that agent
can't, a Claude session starts in the branch's worktree.

```sh
orcamq land --request 'Let the editor open files by dragging' --test 'bun test ./drag.test.ts'
```

The queue itself is [git-airfield](https://github.com/rokartur/git-airfield). orcamq adds the conflict agent, the repair sessions, a
gate for uncommitted edits, and an Orca tab whose row in the sidebar says what the queue is doing.

## Set up a project

You need Orca with its `orca` command, Claude Code, Node 22.5 or later, and git-airfield
(`mise use --global github:rokartur/git-airfield`). The project's main checkout has to stay on the branch that everything lands on.

In the main checkout, with orcamq in the project's `node_modules` or installed globally:

```sh
orcamq init
```

This writes `orcamq.json` and `.runway.toml`, which is git-airfield's. Commit both. They are read from the main checkout, never from a
branch. Then tell your agents, in `AGENTS.md` or `CLAUDE.md`:

```md
Never merge into the main branch or push it. Commit your work and run `orcamq land --request '<what the change is meant to do>'` in your
worktree. Your task is finished once the branch has landed: if the command prints an `orcamq wait` command, run that in the background.
Leave the worktree alone until then.
```

## A landing

1. `orcamq land` refuses uncommitted files, and turns a branch that merged the main branch into one commit, because git-airfield replays commits.
2. The queue replays the branch onto the main branch. **A conflict** starts Claude Code in the branch's worktree, which only edits files and reads
   history; orcamq rebases and queues the branch again. When a conflict stays open, the branch goes back to how it was.
3. **The gate** waits up to 10 minutes while the main checkout has uncommitted edits in a file that the landing changes. Without it, the next
   commit there would undo the landing. Add gates of your own, such as a type check, to `.runway.toml`.
4. The main branch moves. orcamq runs your `landed` command and pushes, if you set them.
5. When the queue gives up, a Claude session starts in the worktree, and `orcamq wait` goes on until its repair has landed.

## Commands

| Command              | What it does                                                                   |
| -------------------- | ------------------------------------------------------------------------------ |
| `orcamq land`        | Queues the worktree's branch, and waits up to 90 seconds until it has landed    |
| `orcamq wait <branch>` | Waits until a queued branch has landed, however long that takes               |
| `orcamq list`        | Shows the branches that are queued, landed or stuck                            |
| `orcamq show`        | Shows the queue in its Orca tab, with keys to retry, cancel and pause           |
| `orcamq init`        | Writes the two configuration files where they are missing                      |

## `orcamq.json`

| Key           | Default  | What it is                                                                                                      |
| ------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| `target`      | `main`   | The branch that everything lands on. `.runway.toml` has it too                                                  |
| `push`        | nothing  | The remote that gets the target after each landing, never forced                                                |
| `regenerated` | `[]`     | Globs of files that a tool writes, such as lockfiles. In a conflict they keep the target's version               |
| `check`       | nothing  | A command that can refuse a branch before it is queued. Runs in the worktree, with the landing as JSON on its input |
| `landed`      | nothing  | A command for after each landing. Runs in the main checkout, with the landing as JSON on its input               |
| `repairNote`  | land it  | What a repair session is told after what went wrong                                                             |
| `model`       | Claude's | The model of the conflict agent                                                                                 |

A regenerated file that kept the target's version may be out of date. The landing's `regenerate` lists them, so that `landed` can write them again.

## From code

```ts
import { land, listLandings, removeLanding, waitForLanding } from "orcamq";
```

The records are in `.git/orcamq`, one file for each branch. A landed branch keeps its record, its worktree and its branch: remove them when
you no longer need them, the record last.

## Limits

- It needs a local main branch that only the queue moves. Projects where others push to the remote's main branch aren't supported yet.
- The conflict agent and the repair sessions are Claude Code only.
- It has been tried on macOS only.

orcamq is not an official Orca project.

## Development

```sh
bun install
bun run typecheck
bun run test
```

One test lands two conflicting branches with git-airfield itself, and is skipped where that isn't installed.

To release, change the version in `package.json`, commit it, and push a tag of that version, such as `v0.1.1`. GitHub Actions publishes it to
npm by trusted publishing.

## License

[MIT](LICENSE)
