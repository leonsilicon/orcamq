import { z } from "zod";

/** What the tab's row needs of `git airfield status`. */
export const queueStatusSchema = z.object({
  paused: z.string().nullable(),
  queue: z.array(z.object({ id: z.string() })),
  failed: z.array(z.object({ id: z.string() })),
  /** The newest first. */
  recent: z.array(z.object({ at: z.number(), landed: z.array(z.string()).optional() })),
});
export type QueueStatus = z.infer<typeof queueStatusSchema>;

export interface Row {
  state: "idle" | "working" | "blocked";
  message: string;
}

const timeOf = (seconds: number) =>
  new Date(seconds * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** What the tab's row in Orca's sidebar says about the queue. */
export function describeQueue({ paused, queue, failed, recent }: QueueStatus): Row {
  if (paused !== null) return { state: "blocked", message: `Paused: ${paused}` };
  const stuck = failed.length > 0 ? [`not landed: ${failed.map(({ id }) => id).join(", ")}`] : [];
  const [next, ...waiting] = queue;
  if (next !== undefined) {
    const more = waiting.length > 0 ? [`${waiting.length} waiting`] : [];
    return { state: "working", message: [`Landing ${next.id}`, ...more, ...stuck].join(", ") };
  }
  const last = recent.find(({ landed }) => landed !== undefined && landed.length > 0);
  const landed = last ? `Landed ${last.landed?.join(", ")} at ${timeOf(last.at)}` : "Nothing queued";
  return { state: "idle", message: [landed, ...stuck].join(", ") };
}
