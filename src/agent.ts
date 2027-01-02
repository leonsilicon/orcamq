import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { relative } from "node:path";
import { z } from "zod";

/** The lines of `claude --output-format stream-json` that say what the agent does. It prints others too. */
const lineSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("assistant"),
    message: z.object({
      content: z.array(
        z.object({
          type: z.string(),
          text: z.string().optional(),
          name: z.string().optional(),
          input: z.record(z.string(), z.unknown()).optional(),
        }),
      ),
    }),
  }),
  z.object({ type: z.literal("result"), is_error: z.boolean(), result: z.string().optional() }),
]);

const detailLength = 160;

/** What a tool works on: a file, a command or a pattern, on one line. */
function detailOf(input: Record<string, unknown>, cwd: string): string {
  const { file_path: file, command, pattern } = input;
  if (typeof file === "string") return file.startsWith(`${cwd}/`) ? relative(cwd, file) : file;
  const text = [command, pattern].find((value) => typeof value === "string") ?? "";
  const line = text.replaceAll(/\s+/g, " ").trim();
  return line.length > detailLength ? `${line.slice(0, detailLength)}…` : line;
}

/** One line of the agent's output for a person to read, or nothing when it says nothing new. */
export function describeAgentLine(line: string, cwd: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    // An error from before the session began.
    return line.trim() || undefined;
  }
  const { success, data } = lineSchema.safeParse(json);
  if (!success) return undefined;
  // A result repeats the last message, unless the session failed.
  if (data.type === "result") return data.is_error ? data.result || "The agent failed." : undefined;
  const shown = data.message.content.flatMap(({ type, text, name, input }) => {
    if (type === "text") return text?.trim() || [];
    return type === "tool_use" && name ? `→ ${name} ${detailOf(input ?? {}, cwd)}`.trimEnd() : [];
  });
  return shown.length > 0 ? shown.join("\n") : undefined;
}

export interface AgentOptions {
  cwd: string;
  prompt: string;
  /** The tools it may use without asking. It is refused every other one that needs permission. */
  allowedTools: string[];
  timeoutMs: number;
  model?: string | undefined;
}

/** Runs Claude Code without anybody to ask, and prints each step. Throws when it fails or takes too long. */
export async function runAgent({ cwd, prompt, allowedTools, timeoutMs, model }: AgentOptions): Promise<void> {
  const { CLAUDECODE: _, ...env } = process.env;
  const agent = spawn(
    "claude",
    [
      "--print",
      // Its plain output comes only when it has finished.
      ...["--output-format", "stream-json", "--verbose"],
      ...(model === undefined ? [] : ["--model", model]),
      ...["--permission-mode", "acceptEdits", "--strict-mcp-config", "--allowedTools", ...allowedTools],
    ],
    { cwd, env, stdio: ["pipe", "pipe", "inherit"], timeout: timeoutMs },
  );
  agent.stdin.on("error", () => {});
  // Fails here without `claude`, whose output would otherwise never end.
  await once(agent, "spawn");
  const ended = new Promise<number | null>((done, fail) => agent.on("error", fail).on("close", done));
  agent.stdin.end(prompt);
  for await (const line of createInterface({ input: agent.stdout })) {
    const shown = describeAgentLine(line, cwd);
    if (shown !== undefined) console.log(shown);
  }
  const code = await ended;
  if (code !== 0) throw new Error(`The agent ended with ${code ?? "a timeout"}.`);
}
