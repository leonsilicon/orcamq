import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describeAgentLine } from "../src/agent.ts";
import { isRegenerated, readConfig } from "../src/config.ts";
import { type Conflict, fixConflict } from "../src/fix.ts";
import { clashingEdits, waitForCheckout } from "../src/gate.ts";
import { reportFailed, reportLanded } from "../src/hooks.ts";
import { init } from "../src/init.ts";
import { land } from "../src/land.ts";
import { landingFile, listLandings, readLanding, writeLanding } from "../src/landings.ts";
import { landOnRemote, queueFolder } from "../src/remote.ts";
import { findAirfield, git, gitOrThrow } from "../src/repository.ts";
import { describeQueue } from "../src/status.ts";
import { runAirfield } from "../src/tab.ts";
import { waitForLanding } from "../src/wait.ts";

// Each test starts dozens of Git processes, which take long while the computer is busy.
setDefaultTimeout(30_000);

const cli = join(import.meta.dir, "../dist/cli.js");
const root = realpathSync(mkdtempSync(join(tmpdir(), "orcamq-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeAll(() => {
  // These tests may run inside a Git hook, which sets GIT_DIR and friends.
  for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
  // A file monitor, hooks or signing would make these tests slow, or fail.
  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  // As in an agent's terminal, whose environment the queue inherits.
  process.env["GIT_EDITOR"] = "false";
});

const read = (cwd: string, file: string) => readFileSync(join(cwd, file), "utf8");
function write(cwd: string, file: string, text: string) {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), text);
}
function commit(cwd: string, files: Record<string, string>, message: string) {
  for (const [file, text] of Object.entries(files)) write(cwd, file, text);
  gitOrThrow(["add", "--all"], cwd);
  gitOrThrow(["commit", "--quiet", "-m", message], cwd);
}
const subjects = (cwd: string, range: string) => gitOrThrow(["log", "--format=%s", range], cwd);
const queueNothing = () => {};

/** A main checkout on `main`, and a worktree with the branch `feature`. */
function repository(config: Record<string, unknown> = {}) {
  const directory = mkdtempSync(join(root, "case-"));
  const main = join(directory, "main");
  const feature = join(directory, "feature");
  mkdirSync(main);
  gitOrThrow(["init", "--quiet", "-b", "main"], main);
  gitOrThrow(["config", "user.name", "Test"], main);
  gitOrThrow(["config", "user.email", "test@example.com"], main);
  const text = JSON.stringify({ regenerated: ["**/*.lock"], ...config });
  commit(main, { "orcamq.json": text, "a.txt": "a\n", "b.txt": "b\n", "bun.lock": "1\n" }, "Start");
  gitOrThrow(["worktree", "add", "--quiet", "-b", "feature", feature], main);
  return { directory, main, feature };
}

test("a wrong configuration names the mistake", () => {
  const { main } = repository({ traget: "trunk" });
  expect(() => readConfig(main)).toThrow("traget");
});

test("a branch that merged the target lands as one commit with only its own changes", () => {
  const { main, feature } = repository();
  commit(feature, { "a.txt": "mine\n" }, "Change a");
  commit(main, { "b.txt": "theirs\n" }, "Change b");
  gitOrThrow(["merge", "--quiet", "--no-edit", "main"], feature);
  land({ cwd: feature, request: "Change a" }, queueNothing);
  expect(subjects(feature, "main..HEAD")).toBe("Change a");
  expect(gitOrThrow(["diff", "--name-only", "main", "HEAD"], feature)).toBe("a.txt");
  expect(readLanding(main, "feature")).toMatchObject({ state: "queued", head: gitOrThrow(["rev-parse", "HEAD"], feature) });
});

test("land refuses what can't be queued, and keeps no record of it", () => {
  const { main, feature } = repository({ check: `grep -q "bun test" || { echo "Name a test."; exit 1; }` });
  const queue = (cwd: string, tests: string[] = []) => () => land({ cwd, request: "x", tests }, queueNothing);
  expect(queue(main)).toThrow("not on main");
  expect(queue(feature)).toThrow("no commit that main lacks");
  write(feature, "a.txt", "mine\n");
  expect(queue(feature)).toThrow("Commit everything first");
  commit(feature, {}, "Change a");
  expect(queue(feature)).toThrow("Name a test.");
  const fails = () => {
    throw new Error("no queue");
  };
  expect(() => land({ cwd: feature, request: "x", tests: ["bun test a"] }, fails)).toThrow("no queue");
  expect(listLandings(main)).toEqual([]);
  expect(queue(feature, ["bun test a"])().tests).toEqual(["bun test a"]);
});

function conflicting(config: Record<string, unknown> = {}) {
  const repo = repository(config);
  commit(repo.feature, { "a.txt": "mine\n", "bun.lock": "mine\n" }, "Change a");
  land({ cwd: repo.feature, request: "Make a mine" }, queueNothing);
  commit(repo.main, { "a.txt": "theirs\n", "bun.lock": "theirs\n" }, "Change a too");
  return repo;
}

test("an agent resolves a conflict, and regenerated files keep the target's version", async () => {
  const { main, feature } = conflicting();
  const asked: Conflict[] = [];
  const queued: string[] = [];
  await fixConflict(
    feature,
    (conflict) => {
      asked.push(conflict);
      write(feature, "a.txt", "both\n");
    },
    (cwd) => queued.push(cwd),
  );
  expect(asked).toMatchObject([{ files: ["a.txt"], request: "Make a mine", target: "main" }]);
  expect(queued).toEqual([feature]);
  expect([read(feature, "a.txt"), read(feature, "bun.lock")]).toEqual(["both\n", "theirs\n"]);
  expect(subjects(feature, "main..HEAD")).toBe("Change a");
  expect(readLanding(main, "feature")).toMatchObject({ state: "queued", resolved: ["a.txt"], regenerate: ["bun.lock"] });
});

test("a conflict that the agent leaves open puts the branch back", async () => {
  const { feature } = conflicting();
  const before = gitOrThrow(["rev-parse", "HEAD"], feature);
  let failure = "";
  await fixConflict(feature, queueNothing, queueNothing).catch((error: Error) => (failure = error.message));
  expect(failure).toContain("left conflicts in a.txt");
  expect(gitOrThrow(["rev-parse", "HEAD"], feature)).toBe(before);
  expect(gitOrThrow(["status", "--porcelain"], feature)).toBe("");
});

test("a landing waits for uncommitted edits in the files that it changes", async () => {
  const { main, feature } = repository();
  commit(feature, { "a.txt": "mine\n", "new.txt": "new\n" }, "Change a");
  write(main, "b.txt", "editing\n");
  expect(clashingEdits(feature)).toEqual([]);
  write(main, "new.txt", "also new\n");
  expect(clashingEdits(feature)).toEqual(["new.txt"]);
  setTimeout(() => rmSync(join(main, "new.txt")), 100);
  await waitForCheckout(feature, 5000, 20);
});

test("a landing is recorded, handed to the project's command and pushed", async () => {
  const { directory, main, feature } = repository({ landed: "cat > ../landed.json", push: "origin" });
  const remote = join(directory, "remote.git");
  gitOrThrow(["init", "--quiet", "--bare", remote], main);
  gitOrThrow(["remote", "add", "origin", remote], main);
  commit(feature, { "a.txt": "mine\n" }, "Change a");
  const { head } = land({ cwd: feature, request: "Change a" }, queueNothing);
  gitOrThrow(["merge", "--quiet", "--ff-only", "feature"], main);

  const warnings: string[] = [];
  await reportLanded({ id: "feature", head, tip: head }, main, (title) => warnings.push(title));
  expect(warnings).toEqual([]);
  expect(readLanding(main, "feature")).toMatchObject({ state: "landed", tip: head });
  expect(JSON.parse(read(directory, "landed.json"))).toMatchObject({ branch: "feature", request: "Change a" });
  expect(git(["rev-parse", "main"], remote).out).toBe(head);

  write(main, "a.txt", "a\n");
  await reportLanded({ id: "feature", head, tip: head }, main, (title) => warnings.push(title));
  expect(warnings).toEqual(["The main checkout is behind main"]);
});

test("a session starts for a stuck branch, but not while the fixer still tries", () => {
  const { main, feature } = conflicting({ repairNote: "Good luck." });
  const started: [string, string][] = [];
  const fail = (reason: string, attempt: number) =>
    reportFailed({ item: { id: "feature", attempt }, card: { reason, summary: "It broke" } }, main, (...call) => started.push(call));
  fail("conflict", 3);
  expect(started).toEqual([]);
  fail("conflict", 4);
  expect(started).toMatchObject([[feature, expect.stringMatching(/It broke[^]*Make a mine[^]*Good luck\./)]]);
  expect(readLanding(main, "feature")?.state).toBe("stuck");
});

test("wait goes on while a branch is stuck, and ends once it has landed", async () => {
  const { main, feature } = repository();
  commit(feature, { "a.txt": "mine\n" }, "Change a");
  const landing = land({ cwd: feature, request: "x" }, queueNothing);
  const said: string[] = [];
  const options = { pollMs: 5, say: (line: string) => said.push(line) };
  expect(await waitForLanding(feature, "feature", { ...options, timeoutMs: 0 })).toBe(false);
  writeLanding(main, { ...landing, state: "stuck" });
  setTimeout(() => writeLanding(main, { ...landing, state: "landed" }), 50);
  expect(await waitForLanding(feature, "feature", options)).toBe(true);
  expect(said).toHaveLength(1);
  expect(waitForLanding(feature, "other", options)).rejects.toThrow("isn't in the queue");
});

test("the tab's row says what the queue does", () => {
  const quiet = { paused: null, queue: [], failed: [], recent: [] };
  const at = new Date(2026, 11, 28, 9, 54).getTime() / 1000;
  expect(describeQueue(quiet)).toEqual({ state: "idle", message: "Nothing queued" });
  expect(describeQueue({ ...quiet, queue: [{ id: "a" }, { id: "b" }] })).toEqual({ state: "working", message: "Landing a, 1 waiting" });
  expect(describeQueue({ ...quiet, queue: [{ id: "a" }], paused: "No network" })).toEqual({ state: "blocked", message: "Paused: No network" });
  expect(describeQueue({ ...quiet, failed: [{ id: "b" }], recent: [{ at: at + 60 }, { at, landed: ["a"] }] })).toEqual({
    state: "idle",
    message: "Landed a at 09:54, not landed: b",
  });
});

test("the agent's steps are readable", () => {
  const line = (content: unknown) => JSON.stringify({ type: "assistant", message: { content } });
  expect(describeAgentLine(line([{ type: "tool_use", name: "Edit", input: { file_path: "/w/a.txt" } }]), "/w")).toBe("→ Edit a.txt");
  expect(describeAgentLine('{"type":"system"}', "/w")).toBeUndefined();
  expect(describeAgentLine("Not logged in", "/w")).toBe("Not logged in");
});

const airfield = (() => {
  try {
    return findAirfield(root);
  } catch {
    return undefined;
  }
})();

/** A folder of programs that a landing finds before the real ones, and a way to run orcamq with them. */
function programs(directory: string, scripts: Record<string, string>) {
  const bin = join(directory, "bin");
  for (const [name, script] of Object.entries({ orcamq: `exec node '${cli}' "$@"`, ...scripts })) {
    write(bin, name, `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const env = { ...process.env, PATH: `${bin}:${process.env["PATH"]}` };
  return (cwd: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync("orcamq", args, { cwd, encoding: "utf8", env });
    return { status, output: `${stdout}${stderr}` };
  };
}

/** CI installs git-airfield, so there these tests may not be skipped. */
const withAirfield = test.skipIf(airfield === undefined && !process.env["CI"]);

withAirfield(
  "with git-airfield itself, two branches land and an agent resolves their conflict",
  async () => {
    const { directory, main, feature } = repository();
    const orcamq = programs(directory, {
      claude: `cat > /dev/null; printf 'both\\n' > a.txt`,
      orca: `echo "$@" >> '${directory}/orca-calls'; exit 1`,
    });
    expect(orcamq(main, "init").output).toContain("Wrote .runway.toml");
    commit(main, {}, "Add the queue");
    const other = join(directory, "other");
    gitOrThrow(["worktree", "add", "--quiet", "-b", "other", other], main);
    commit(feature, { "a.txt": "mine\n" }, "Change a");
    commit(other, { "a.txt": "theirs\n" }, "Change a too");

    for (const cwd of [other, feature])
      expect(orcamq(cwd, "land", "--no-tab", "--request", "Change a")).toEqual({
        status: 0,
        output: `${cwd === other ? "other" : "feature"} has landed.\n`,
      });
    expect(read(main, "a.txt")).toBe("both\n");
    expect(subjects(main, "main~2..main")).toBe("Change a\nChange a too");
    expect(gitOrThrow(["status", "--porcelain"], main)).toBe("");
    expect(existsSync(join(directory, "orca-calls"))).toBe(false);
  },
  100_000,
);

withAirfield(
  "with git-airfield itself, branches land on a remote that others push to",
  () => {
    const { directory, main, feature } = repository();
    const orcamq = programs(directory, {});
    const remote = join(directory, "remote.git");
    gitOrThrow(["init", "--quiet", "--bare", "-b", "main", remote], main);
    gitOrThrow(["remote", "add", "origin", remote], main);
    gitOrThrow(["rm", "--quiet", "orcamq.json"], main);
    expect(orcamq(main, "init", "--remote", "origin").output).toContain("Wrote orcamq.json and .runway.toml");
    commit(main, {}, "Add the queue");
    gitOrThrow(["push", "--quiet", "origin", "main"], main);
    const before = gitOrThrow(["rev-parse", "main"], main);

    // Somebody else pushes, and the main checkout has edits and doesn't follow.
    const other = join(directory, "other");
    gitOrThrow(["clone", "--quiet", remote, other], main);
    for (const [key, value] of [["user.name", "Other"], ["user.email", "other@example.com"]] as const) gitOrThrow(["config", key, value], other);
    commit(other, { "b.txt": "theirs\n" }, "Change b");
    gitOrThrow(["push", "--quiet", "origin", "main"], other);
    write(main, "a.txt", "editing\n");

    commit(feature, { "a.txt": "mine\n" }, "Change a");
    const landed = orcamq(feature, "land", "--no-tab");
    expect(landed).toEqual({ status: 0, output: "Queued feature\nfeature has landed.\n" });
    expect(subjects(remote, "main~2..main")).toBe("Change a\nChange b");
    expect(gitOrThrow(["rev-parse", "HEAD"], feature)).toBe(gitOrThrow(["rev-parse", "main"], remote));
    expect([gitOrThrow(["rev-parse", "main"], main), read(main, "a.txt")]).toEqual([before, "editing\n"]);

    // A conflict is for the session that made the change, and leaves its branch as it was.
    gitOrThrow(["pull", "--quiet"], other);
    commit(other, { "a.txt": "theirs\n" }, "Change a too");
    gitOrThrow(["push", "--quiet", "origin", "main"], other);
    commit(feature, { "a.txt": "mine again\n" }, "Change a again");
    const head = gitOrThrow(["rev-parse", "HEAD"], feature);
    const refused = orcamq(feature, "land", "--no-tab");
    expect(refused.status).toBe(1);
    expect(refused.output).toContain('Run "git rebase origin/main"');
    expect(gitOrThrow(["rev-parse", "HEAD"], feature)).toBe(head);
    expect(JSON.parse(orcamq(main, "status").output)).toMatchObject({ queue: [], paused: null });
  },
  100_000,
);

/** A project whose queue lands on `remote`, and somebody else's clone of that. */
function remoteProject() {
  const { directory, main } = repository();
  const remote = join(directory, "remote.git");
  gitOrThrow(["init", "--quiet", "--bare", "-b", "main", remote], main);
  gitOrThrow(["remote", "add", "origin", remote], main);
  gitOrThrow(["rm", "--quiet", "orcamq.json"], main);
  init(main, "origin");
  commit(main, {}, "Add the queue");
  gitOrThrow(["push", "--quiet", "origin", "main"], main);
  const other = join(directory, "other");
  gitOrThrow(["clone", "--quiet", remote, other], main);
  gitOrThrow(["config", "user.name", "Other"], other);
  gitOrThrow(["config", "user.email", "other@example.com"], other);
  const worktree = (name: string) => {
    const folder = join(directory, name);
    gitOrThrow(["worktree", "add", "--quiet", "-b", name, folder, "origin/main"], main);
    return folder;
  };
  const landed = (file: string) => gitOrThrow(["show", `main:${file}`], remote);
  return { directory, main, other, worktree, landed };
}
const quietly = async (cwd: string) => landOnRemote(cwd, () => {});

withAirfield(
  "branches land on the remote at the same moment, while others push to it",
  async () => {
    const { other, worktree, landed } = remoteProject();
    const worktrees = ["one", "two", "three"].map((name) => {
      const folder = worktree(name);
      commit(folder, { [`${name}.txt`]: name }, name);
      return folder;
    });
    const pushDirectly = async () => {
      for (const name of ["d1", "d2", "d3", "d4"]) {
        commit(other, { [`${name}.txt`]: name }, name);
        // Git refuses the push when the queue has landed something meanwhile.
        for (;;) {
          gitOrThrow(["pull", "--quiet", "--rebase"], other);
          if (git(["push", "--quiet"], other).ok) break;
          await Bun.sleep(50);
        }
        await Bun.sleep(50);
      }
    };
    await Promise.all([pushDirectly(), ...worktrees.map(quietly)]);
    const names = ["one", "two", "three", "d1", "d2", "d3", "d4"];
    expect(names.map((name) => landed(`${name}.txt`))).toEqual(names);
  },
  100_000,
);

withAirfield(
  "the remote's queue refuses conflict markers, and has nothing to do for what has landed",
  async () => {
    const { worktree, landed } = remoteProject();
    const bad = worktree("bad");
    commit(bad, { "a.txt": "<<<<<<< HEAD\n1\n=======\n2\n>>>>>>> mine\n" }, "Markers");
    await expect(quietly(bad)).rejects.toThrow("This branch adds conflict markers");
    const good = worktree("good");
    commit(good, { "a.txt": "good\n" }, "Good");
    await quietly(good);
    await quietly(good);
    expect(landed("a.txt")).toBe("good");
  },
  100_000,
);

withAirfield(
  "the remote's queue resumes after an error, but not when a person paused it",
  async () => {
    const { directory, main, worktree, landed } = remoteProject();
    const clone = await queueFolder(main);
    const url = gitOrThrow(["remote", "get-url", "origin"], clone);
    const one = worktree("one");
    commit(one, { "a.txt": "one\n" }, "One");
    gitOrThrow(["remote", "set-url", "origin", join(directory, "gone.git")], clone);
    await expect(quietly(one)).rejects.toThrow("the queue is paused");
    gitOrThrow(["remote", "set-url", "origin", url], clone);
    await quietly(one);
    expect(landed("a.txt")).toBe("one");

    expect(await runAirfield(main, ["pause", "A release"])).toBe(0);
    commit(one, { "a.txt": "two\n" }, "Two");
    await expect(quietly(one)).rejects.toThrow("A release");
    expect(landed("a.txt")).toBe("one");
  },
  100_000,
);

test("records stay in the folder that a project had before", () => {
  const { main, feature } = repository();
  const config = JSON.parse(read(main, "orcamq.json"));
  write(main, "orcamq.json", JSON.stringify({ ...config, records: "old-queue" }));
  expect(landingFile(feature, "a/b")).toBe(join(realpathSync(main), ".git/old-queue/a%2Fb.json"));
});

test("globs find regenerated files in folders of any depth, also hidden ones", () => {
  const regenerated = ["**/-*", "**/*.lock", "**/generated/**", "**/.rexc/**"];
  for (const file of ["bun.lock", "a/Cargo.lock", "-a.ts", "a/-types.ts", "a/generated/b.rs", ".rexc/node/link/lib.rs", "a/.rexc/b/.c", "a/.b/-c.ts", "generated/.d/e"])
    expect([file, isRegenerated(file, { regenerated })]).toEqual([file, true]);
  for (const file of ["a/types.ts", "package.json", "a/generator.ts", "a/b-c.ts"]) expect([file, isRegenerated(file, { regenerated })]).toEqual([file, false]);
});

test("a missing agent is an error that the queue can handle", () => {
  const script = `import { runAgent } from ${JSON.stringify(join(import.meta.dir, "../src/agent.ts"))};
    await runAgent({ cwd: ".", prompt: "", allowedTools: [], timeoutMs: 1000 }).catch((error) => console.log("caught", error.code));`;
  const { stdout, status } = spawnSync(process.execPath, ["-e", script], { cwd: root, env: { PATH: "/nowhere" }, encoding: "utf8", timeout: 20_000 });
  expect(stdout.trim()).toBe("caught ENOENT");
  expect(status).toBe(0);
});
