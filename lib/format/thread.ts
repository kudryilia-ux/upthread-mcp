import type { Comment, CommentSort, Thread } from "../reddit/types";
import { collapse, formatDate, formatRatio, formatScore, redactUsernames, trimText } from "./common";

export const THREAD_LIMITS = { postChars: 4000, commentChars: 600, topLevel: 20, depth2: 3, depth3: 2 } as const;
/** One request already returns up to 100 comments, so fewer threads per call means more of each, not more requests. */
export function limitsFor(threads: number) {
  if (threads === 1) return { ...THREAD_LIMITS, commentChars: 1000, topLevel: 50, depth2: 5, depth3: 3, totalChars: 30_000 };
  if (threads <= 3) return { ...THREAD_LIMITS, commentChars: 800, topLevel: 35, depth2: 4, depth3: 2, totalChars: 14_000 };
  return { ...THREAD_LIMITS, totalChars: Infinity };
}
type Limits = ReturnType<typeof limitsFor>;

const isNoise = (c: Comment) =>
  c.body === "[deleted]" || c.body === "[removed]" || c.author === "AutoModerator" || c.stickied;

export function selectComments(comments: Comment[], limits: Limits = limitsFor(5), depth = 0): Comment[] {
  const cap = [limits.topLevel, limits.depth2, limits.depth3][depth] ?? 0;
  return comments
    .filter((c) => !isNoise(c))
    .slice(0, cap)
    .map((c) => ({ ...c, replies: selectComments(c.replies, limits, depth + 1) }));
}

function count(comments: Comment[]): number {
  return comments.reduce((n, c) => n + 1 + count(c.replies), 0);
}

function renderComments(comments: Comment[], depth: number, out: string[], commentChars: number) {
  for (const c of comments) {
    const indent = "  ".repeat(depth) + (depth > 0 ? "↳ " : "");
    const score = c.scoreHidden ? "[score hidden]" : `[▲${formatScore(c.score)}]`;
    const markers = [c.isOp ? "(OP)" : "", c.isMod ? "(mod)" : ""].filter(Boolean).join(" ");
    const body = trimText(collapse(redactUsernames(c.body)), commentChars);
    const date = depth === 0 ? ` [${formatDate(c.createdUtc)}]` : "";
    out.push(`${indent}${score} ${markers ? markers + " " : ""}${body}${date}`);
    renderComments(c.replies, depth + 1, out, commentChars);
  }
}

export function formatThread({ post, comments }: Thread, commentSort: CommentSort, threads = 5): string {
  const limits = limitsFor(threads);
  const ratio = formatRatio(post.upvoteRatio);
  const lines = [
    `=== [${post.id}] ${post.over18 ? "[NSFW] " : ""}${redactUsernames(post.title)}`,
    [
      `r/${post.subreddit}`,
      `${formatScore(post.score)} points${ratio ? ` (${ratio})` : ""}`,
      `${post.numComments} comments`,
      formatDate(post.createdUtc),
      post.permalink,
    ].join(" · "),
  ];
  if (!post.isSelf) lines.push(`Link: ${redactUsernames(post.url)}`);
  const body = redactUsernames(post.selftext).replace(/\n{3,}/g, "\n\n").trim();
  if (post.isSelf || body) {
    lines.push(`Post (OP): ${body ? trimText(body, THREAD_LIMITS.postChars) : "(no text)"}`);
  }
  const chosen = selectComments(comments, limits);
  const kept: Comment[] = [];
  const rendered: string[] = [];
  let size = 0;
  for (const c of chosen) {
    const part: string[] = [];
    renderComments([c], 0, part, limits.commentChars);
    size += part.join("\n").length;
    if (kept.length && size > limits.totalChars) break;
    kept.push(c);
    rendered.push(...part);
  }
  lines.push("");
  if (kept.length === 0) {
    lines.push("Comments: none shown.");
  } else {
    lines.push(`Comments (${commentSort} · ${count(kept)} shown of ${post.numComments}):`);
    lines.push(...rendered);
  }
  return lines.join("\n");
}
