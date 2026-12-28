import { spawn } from "node:child_process";

export interface RunResult {
  ok: boolean;
  out: string;
  err: string;
  timedOut: boolean;
}

/** Runs a program without holding up this process, and never throws. */
export async function run(cwd: string, program: string, args: string[], timeoutMs = 2 * 60_000): Promise<RunResult> {
  return new Promise((done) => {
    const child = spawn(program, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const end = (ok: boolean) => {
      clearTimeout(timer);
      done({ ok, out: out.trim(), err: err.trim(), timedOut });
    };
    child.stdout.setEncoding("utf8").on("data", (text: string) => (out += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => (err += text));
    child.on("error", (error) => {
      err += error.message;
      end(false);
    });
    child.on("close", (code) => end(code === 0));
  });
}

export async function runOrThrow(cwd: string, program: string, args: string[], timeoutMs?: number): Promise<string> {
  const { ok, out, err, timedOut } = await run(cwd, program, args, timeoutMs);
  if (!ok) throw new Error(`"${[program, ...args].join(" ")}" ${timedOut ? "timed out" : "failed"} in ${cwd}:\n${err || out}`);
  return out;
}
