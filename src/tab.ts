import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openTab, reportStatus } from "orcatab";
import { landingsDirectory } from "./landings.ts";
import { queueFolder } from "./remote.ts";
import { findAirfield, mainCheckout } from "./repository.ts";
import { describeQueue, queueStatusSchema } from "./status.ts";

const pollMs = 5000;
/** Orca says "No update in 30m" about a row that has been working or blocked for that long without a new report. */
const repeatMs = 10 * 60 * 1000;

/**
 * Drops the row that this terminal has in Orca's sidebar. Orca keeps the row of the first program that reported, such as a shell
 * that reports each command it runs, and ignores every other program's reports until then.
 */
function releaseRow(): void {
  try {
    writeFileSync("/dev/tty", "\u001b]7501;state=clear\u001b\\");
  } catch {
    // Without a terminal there is no row.
  }
}

/** Runs `git airfield top` in this terminal, and reports the queue to the tab's row in Orca's sidebar while it is open. */
export async function runTop(cwd: string): Promise<number> {
  const folder = await queueFolder(cwd);
  const airfield = findAirfield(mainCheckout(cwd));
  let code: number | undefined;
  const ended = new Promise<void>((done, fail) => {
    spawn(airfield, ["top"], { cwd: folder, stdio: "inherit" })
      .on("error", fail)
      .on("exit", (exitCode) => {
        code = exitCode ?? 1;
        done();
      });
  });
  releaseRow();
  let last = "";
  let reportedAt = 0;
  while (code === undefined) {
    // Without an answer the row keeps its age, which is then right.
    const answer = await promisify(execFile)(airfield, ["status"], { cwd: folder }).catch(() => undefined);
    if (answer !== undefined) {
      const { state, message } = describeQueue(queueStatusSchema.parse(JSON.parse(answer.stdout)));
      const row = `${state} ${message}`;
      if (row !== last || Date.now() - reportedAt >= repeatMs) {
        // Orca ignores a report that is the same as the last one.
        const since = new Date().toLocaleTimeString("en-GB", { timeStyle: "short" });
        reportStatus(state, row === last ? `${message} (still at ${since})` : message);
        last = row;
        reportedAt = Date.now();
      }
    }
    await Promise.race([ended, sleep(pollMs)]);
  }
  return code;
}

/** Runs git-airfield on the queue in this terminal, such as `pause`, and returns its exit code. */
export async function runAirfield(cwd: string, args: string[]): Promise<number> {
  const folder = await queueFolder(cwd);
  return spawnSync(findAirfield(mainCheckout(cwd)), args, { cwd: folder, stdio: "inherit" }).status ?? 1;
}

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
const filesOf = (main: string) => ({
  handleFile: join(landingsDirectory(main), "tab/handle"),
  exitFile: join(landingsDirectory(main), "tab/exit"),
});

/** The terminal of the queue's tab, while its command runs. */
function openHandle(main: string): string | undefined {
  const { handleFile, exitFile } = filesOf(main);
  if (!existsSync(handleFile) || !existsSync(exitFile) || readFileSync(exitFile, "utf8").trim() !== "") return undefined;
  const handle = readFileSync(handleFile, "utf8");
  return spawnSync("orca", ["terminal", "show", "--terminal", handle]).status === 0 ? handle : undefined;
}

/** Opens the queue's Orca tab behind the others, unless it is open, and returns its terminal. */
export function openQueueTab(cwd: string): string {
  const main = mainCheckout(cwd);
  const open = openHandle(main);
  if (open !== undefined) return open;
  const { handleFile, exitFile } = filesOf(main);
  mkdirSync(join(landingsDirectory(main), "tab"), { recursive: true });
  // A worktree's copy goes away with it, and the tab stays open for days.
  const installed = join(main, "node_modules/orcamq/dist/cli.js");
  const cli = existsSync(installed) ? installed : fileURLToPath(new URL("cli.js", import.meta.url));
  const own = process.env["ORCAMQ_AIRFIELD"];
  const command = `${own ? `ORCAMQ_AIRFIELD=${quote(own)} ` : ""}${quote(process.execPath)} ${quote(cli)} top`;
  const handle = openTab({ title: "Merge queue", command, cwd: main, exitFile });
  writeFileSync(handleFile, handle);
  return handle;
}

/** Brings that tab to the front, for a person who wants to see it. */
export function showQueueTab(cwd: string): void {
  if (spawnSync("orca", ["terminal", "switch", "--terminal", openQueueTab(cwd)]).status !== 0)
    throw new Error("Orca didn't show the tab.");
}
