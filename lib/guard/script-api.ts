import { z } from "zod";
import { saveActivity } from "./activity";
import type { Guard } from "./index";

// For projects that call Reddit themselves: ask before every request (retries included), then report the answer.
const app = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).refine((a) => a !== "upthread", "reserved name");
const body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("ask"), app, login: z.boolean().default(false),
    /** Which daily allowance to use: "jobs" for large scheduled work, "other" for everything else. */
    lane: z.enum(["jobs", "other"]).default("other"),
    /** Names one run, so it can finish even if the daily limit is reached partway through. */
    job: z.string().regex(/^[\w.:-]{1,64}$/).optional(),
    /** Roughly how many requests the whole job needs; checked before it starts. */
    need: z.number().int().min(1).max(5000).optional() }).strict(),
  z.object({
    action: z.literal("report"), app,
    outcome: z.enum(["ok", "blocked", "login_rejected", "rate_limited", "forbidden", "error"]),
    probe: z.boolean().default(false),
    reset_seconds: z.number().min(0).max(3600).optional(),
    /** Reddit's x-ratelimit-used header: lets the owner see use that nobody reported. */
    used: z.number().min(0).max(1e6).optional(),
  }).strict(),
]);

const STATUS: Record<string, number> = { blocked: 423, login_rejected: 423, paused: 423, daily_limit: 429, busy: 429, unavailable: 503 };
const json = (status: number, data: unknown) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

export async function handleScriptRequest(req: Request, guard: Guard): Promise<Response> {
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return json(400, { send: false, code: "bad_request", message: "NOT SENT: this permission request was malformed. Fix the script; don't call Reddit without permission." });
  }
  const r = parsed.data;
  if (r.action === "report") {
    const recorded = await guard.report(r.app, r.outcome, { probe: r.probe, resetSeconds: r.reset_seconds, used: r.used });
    if (r.outcome !== "ok") {
      await saveActivity(guard.store, { at: Date.now(), from: r.app, via: "script", what: "Reported a problem", outcome: r.outcome, ms: 0, requests: [{ kind: "link", sent: false, result: `reported:${r.outcome}` }] });
    }
    return recorded ? json(200, { recorded }) : json(503, { recorded, code: "unavailable", message: "The outcome couldn't be recorded. Stop calling Reddit if it was a block." });
  }
  const d = await guard.ask(r.lane, r.app, r.login, { job: r.job, need: r.need });
  const result = d.ok ? "allowed" : d.code;
  await saveActivity(guard.store, {
    at: Date.now(), from: r.app, via: "script", what: "Asked to send a request", outcome: result, ms: 0,
    requests: [{ kind: r.login ? "login" : "link", sent: d.ok, result }], ...(r.job ? { job: r.job } : {}),
  });
  if (d.ok) return json(200, { send: true, wait_ms: d.waitMs, probe: d.probe, remaining: d.remaining, limit: d.limit });
  return json(STATUS[d.code] ?? 503, { send: false, code: d.code, message: d.message, retry_at: d.retryAt === null ? null : new Date(d.retryAt).toISOString() });
}
