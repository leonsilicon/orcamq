#!/usr/bin/env node
import { createRequire } from "node:module";
import { json } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { readConfig } from "./config.ts";
import { waitForCheckout } from "./gate.ts";
import { fixOrReport, reportFailed, reportLanded } from "./hooks.ts";
import { init } from "./init.ts";
import { land } from "./land.ts";
import { describeLandings } from "./landings.ts";
import { landOnRemote } from "./remote.ts";
import { openQueueTab, runAirfield, runTop, showQueueTab } from "./tab.ts";
import { waitForLanding } from "./wait.ts";

const usage = `Lands the branches of coding agents on one local branch, one at a time.

  orcamq land --request <text> [--test <command>]... [--no-tab]
      In a worktree: queues its branch, and waits up to 90 seconds until it has landed.
  orcamq wait <branch>   Waits until a queued branch has landed, however long that takes
  orcamq list            Shows the branches that are queued, landed or stuck
  orcamq show            Shows the queue in its Orca tab
  orcamq init [--remote <name>]
      Writes orcamq.json and .runway.toml in the main checkout. With --remote, branches land on that remote's branch
  orcamq status | pause <reason> | resume | cancel <branch> | retry <branch>
      Runs git-airfield on the queue

Run by the queue and its tab: top, gate, fix, landed, failed.

Options:
  -r, --request <text>   What the change is meant to do, for an agent that has to resolve its conflicts. Not needed with a remote
  -t, --test <command>   A command that tests the change. Can be repeated
  --no-tab               Don't open the queue's Orca tab
  -h, --help             Show this
  -v, --version          Show the version`;

const ninetySeconds = 90_000;
class UsageError extends Error {}

function openTabUnless(isUnwanted: boolean | undefined, cwd: string): void {
  if (isUnwanted) return;
  try {
    openQueueTab(cwd);
  } catch (error) {
    console.error(`The queue's tab didn't open: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      request: { type: "string", short: "r" },
      test: { type: "string", short: "t", multiple: true },
      "no-tab": { type: "boolean" },
      remote: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.version) {
    console.log(createRequire(import.meta.url)("../package.json").version);
    return 0;
  }
  const [command, branch, ...rest] = positionals;
  if (values.help || command === undefined) {
    console.log(usage);
    return values.help ? 0 : 2;
  }
  if (rest.length > 0 || (branch !== undefined && !["wait", "pause", "cancel", "retry"].includes(command))) throw new UsageError(`${command} takes no more arguments.`);
  const cwd = process.cwd();
  switch (command) {
    case "land": {
      if (readConfig(cwd).remote !== undefined) {
        openTabUnless(values["no-tab"], cwd);
        console.log(`${await landOnRemote(cwd)} has landed.`);
        return 0;
      }
      if (!values.request?.trim()) throw new UsageError("Say what the change is meant to do: orcamq land --request '<text>'");
      const { branch: queued } = land({ cwd, request: values.request, tests: values.test ?? [] });
      openTabUnless(values["no-tab"], cwd);
      if (await waitForLanding(cwd, queued, { timeoutMs: ninetySeconds })) console.log(`${queued} has landed.`);
      else
        console.log(
          `${queued} is queued but hasn't landed yet, so the task isn't finished. Don't land it again.\nRun this in the background, and finish the task once it ends:\n  ${readConfig(cwd).commands.wait} ${queued}`,
        );
      return 0;
    }
    case "wait":
      if (branch === undefined) throw new UsageError("Name the branch: orcamq wait <branch>");
      await waitForLanding(cwd, branch);
      console.log(`${branch} has landed.`);
      return 0;
    case "list":
      console.log(describeLandings(cwd));
      return 0;
    case "show":
      showQueueTab(cwd);
      return 0;
    case "init": {
      const written = init(cwd, values.remote);
      console.log(written.length > 0 ? `Wrote ${written.join(" and ")}. Commit them.` : "Both files are there already.");
      return 0;
    }
    case "status":
    case "resume":
      return await runAirfield(cwd, [command]);
    case "pause":
    case "cancel":
    case "retry":
      if (branch === undefined) throw new UsageError(`Say ${command === "pause" ? "why" : "which branch"}: orcamq ${command} …`);
      return await runAirfield(cwd, [command, branch]);
    case "top":
      return await runTop(cwd);
    case "gate":
      await waitForCheckout(cwd);
      return 0;
    case "fix":
      await fixOrReport(cwd, process.env["RUNWAY_REASON"]);
      return 0;
    case "landed":
      await reportLanded(await json(process.stdin), cwd);
      return 0;
    case "failed":
      reportFailed(await json(process.stdin), cwd);
      return 0;
    default:
      throw new UsageError(`There is no command ${command}. See orcamq --help`);
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  const isUsage = error instanceof UsageError || (error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"));
  console.error(`orcamq: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = isUsage ? 2 : 1;
}
