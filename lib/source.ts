import type { Guard } from "./guard";
import { getThread, searchPosts } from "./reddit/api";
import type { RedditClient } from "./reddit/client";
import { resolveThreadRef } from "./reddit/refs";
import type { CommentSort, PostSummary, SearchSort, Thread, TimeRange } from "./reddit/types";

/** Everything the tools need from wherever discussions come from. To replace Reddit's API, implement this. */
export interface DiscussionSource {
  search(q: { query: string; sort: SearchSort; timeRange: TimeRange; limit: number }): Promise<PostSummary[]>;
  /** `ref` is a post ID or a link. */
  readThread(ref: string, o: { commentSort: CommentSort }): Promise<Thread>;
  /** A line about the remaining allowance, or null when there's plenty. */
  budgetNote(): string | null;
}

export function redditSource(client: Pick<RedditClient, "get" | "resolveShareLink">, guard?: Pick<Guard, "lastBudget">): DiscussionSource {
  return {
    search: (q) => searchPosts(client, q),
    readThread: async (ref, o) => getThread(client, await resolveThreadRef(ref, client), o),
    budgetNote: () => {
      const b = guard?.lastBudget;
      if (!b || b.remaining > b.limit / 2) return null;
      if (b.remaining < 0) return "Reddit allowance: today's limit is used up. This work may finish: make only the requests still needed to answer, and don't start new Reddit research.";
      return `Reddit allowance: about ${b.remaining} of ${b.limit} requests left in the current 24 hours, shared by all chats and agents. A search is 1 request and each thread is 1.`;
    },
  };
}
