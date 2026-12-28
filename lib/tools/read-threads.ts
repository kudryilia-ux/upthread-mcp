import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { DiscussionSource } from "../source";
import { getGuard } from "../guard";
import { track } from "../guard/activity";
import { BlockedError, RedditError, RequestRefusedError } from "../reddit/errors";
import { SOURCE_NOTE } from "../format/common";
import { formatThread } from "../format/thread";
import { errorName, errorResult, logToolCall, textResult } from "./result";

const TOOL = "read_reddit_threads";

export const READ_THREADS_DESCRIPTION = `Read up to 5 Reddit threads: the post plus its top comments and replies, with scores and dates. Start with the best 2–3: fewer threads per call show more of each. Use it on post IDs from search_reddit_opinions_reviews and on Reddit links the user shares. The comments hold most of the experiences and answers.

comment_sort: best (default), top, controversial (range of views; top-level only), new, qa.`;

/** Claude sometimes sends one text value, or a list written as text, instead of a list. */
function toList(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    const parsed: unknown = JSON.parse(v);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // not JSON: treat as plain text
  }
  return v.split(/[\s,]+/).filter(Boolean);
}

export const readThreadsInput = z
  .object({
    threads: z.preprocess(toList, z.array(z.string().min(1).max(500)).min(1).max(5)).describe("Post IDs or Reddit URLs"),
    comment_sort: z.enum(["best", "top", "controversial", "new", "qa"]).default("best").describe("Comment order"),
  })
  .strict();

type Args = z.output<typeof readThreadsInput>;

export async function runReadThreads(
  args: Args,
  getSource: () => DiscussionSource,
) {
  const started = Date.now();
  let source: DiscussionSource;
  try {
    source = getSource();
  } catch (err) {
    logToolCall(TOOL, { outcome: "error", error: errorName(err) }, started);
    return errorResult(err);
  }
  const results = await Promise.all(
    args.threads.map(async (input) => {
      try {
        const thread = await source.readThread(input, { commentSort: args.comment_sort });
        return { ok: true as const, text: formatThread(thread, args.comment_sort, args.threads.length) };
      } catch (err) {
        const message = err instanceof RedditError ? err.message : errorText(err);
        const stopped = err instanceof RequestRefusedError || err instanceof BlockedError ? err.message : null;
        return { ok: false as const, error: errorName(err), stopped, text: stopped ? `=== [${input}] NOT READ (see the notice at the top)` : `=== [${input}] unavailable: ${message}` };
      }
    }),
  );
  const failed = results.filter((r) => !r.ok);
  const outcome = failed.length === 0 ? "ok" : failed.length === results.length ? "error" : "partial";
  const errors = [...new Set(failed.map((r) => ("error" in r ? r.error : "")))].join(",");
  logToolCall(
    TOOL,
    { outcome, threads_ok: results.length - failed.length, threads_failed: failed.length, ...(errors ? { errors } : {}) },
    started,
  );
  // Say once, first and plainly, when our limit or a block kept threads from being read.
  const notices = [...new Set(results.flatMap((r) => (!r.ok && r.stopped ? [r.stopped] : [])))];
  const body = [...notices, ...results.map((r) => r.text)].join("\n\n");
  if (outcome === "error") return { isError: true, content: [{ type: "text" as const, text: body }] };
  return textResult([SOURCE_NOTE, body, source.budgetNote()].filter(Boolean).join("\n\n"));
}

function errorText(err: unknown): string {
  const r = errorResult(err);
  return (r.content[0] as { text: string }).text;
}

export function registerReadThreads(server: McpServer, getSource: () => DiscussionSource) {
  server.registerTool(
    TOOL,
    {
      title: "Read Reddit threads and comments",
      description: READ_THREADS_DESCRIPTION,
      inputSchema: readThreadsInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => track(() => getGuard().store, `Read ${args.threads.length} thread${args.threads.length === 1 ? "" : "s"}`, () => runReadThreads(args, getSource)),
  );
}
