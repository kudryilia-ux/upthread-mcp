// The shared limit and stop switch, as pure functions over one small state object. Stores counts, times and
// block status only: never search words, thread IDs, keys or Reddit content.

export type Lane = "upthread" | "jobs" | "other";
export const LANES: Lane[] = ["upthread", "jobs", "other"];

export interface Limits {
  perMinute: number;
  daily: Record<Lane, number>;
}
export const DEFAULT_LIMITS: Limits = { perMinute: 30, daily: { upthread: 250, jobs: 250, other: 50 } };

export const BURST = 6; // a normal question's first requests don't queue
export const MIN_GAP_MS = 250;
export const MAX_WAIT_MS = 120_000; // queue rather than fail; well inside Vercel's 300 s
/** Past the daily limit, work already under way may finish, up to this much extra. New work may not start. */
export const FINISH_SHARE = 0.4;
/** Chats don't say which question a request belongs to, so a lane that has been quiet this long has finished. */
export const QUIET_MS = 10 * 60_000;
const JOB_MS = 6 * 3600_000; // a named job silent for this long is over
export const STOP_MS = 12 * 3600_000;
export const STRIKES = 3; // unexplained 403s in a row that count as a block
const PROBE_MS = 60_000;
const HOUR = 3600_000;
const MINUTE = 60_000;
/** Reddit counts the whole app in fixed 10-minute windows, logins excluded (measured 2026-12-28). */
export const WINDOW = 10 * MINUTE;
/** Small differences come from requests that straddle two windows. */
export const HIDDEN_MIN = 5;

export type StopKind = "blocked" | "login" | "manual";
export interface Stop {
  kind: StopKind;
  since: number;
  /** When one test request is allowed. null: only a person can resume. */
  until: number | null;
  app: string;
  probeAt: number | null;
}
export interface DayCount { sent: number; refused: number; failed: number }
export interface GuardState {
  limits: Limits;
  starts: number[]; // send times still inside the last minute (or scheduled)
  nextSlot: number;
  hours: Record<string, Partial<Record<Lane, number>>>;
  days: Record<string, Record<string, DayCount>>; // date -> app -> counts
  lastSent: Partial<Record<Lane, number>>;
  jobs: Record<string, number>; // "app:job" -> last request
  extra: Partial<Record<Lane, { amount: number; until: number }>>;
  stop: Stop | null;
  strikes: number;
  events: { at: number; text: string }[];
  /** Last login Reddit accepted, and the deployment it was for, so the public setup page needn't log in again. */
  /** The owner's own names for the allowances. */
  names: Partial<Record<Lane, string>>;
  /** Callers the owner has confirmed: the name they send -> the name to show. */
  callers: Record<string, string>;
  /** Requests allowed in each of Reddit's 10-minute windows, to compare with Reddit's own count. */
  windows: Record<string, number>;
  windowsSince: number;
  /** Requests Reddit counted in a window that nobody asked permission for. */
  hidden: Record<string, number>;
  /** Owner's choice: show search words on the usage page. */
  saveWords: boolean;
  loginOk: { at: number; deploy: string } | null;
}

export const emptyState = (limits: Limits = DEFAULT_LIMITS): GuardState => ({
  limits: structuredClone(limits), starts: [], nextSlot: 0, hours: {}, days: {}, lastSent: {}, jobs: {}, extra: {}, stop: null, strikes: 0, events: [], loginOk: null, saveWords: false, names: {}, callers: {}, windows: {}, windowsSince: 0, hidden: {},
});

export type RefusalCode = "blocked" | "login_rejected" | "paused" | "daily_limit" | "busy";
export type Decision =
  | { ok: true; waitMs: number; probe: boolean; remaining: number; limit: number }
  | { ok: false; code: RefusalCode; message: string; retryAt: number | null };
export type Outcome = "ok" | "blocked" | "login_rejected" | "rate_limited" | "forbidden" | "error";

export const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const OVERRIDE = "The owner can override this on the Upthread usage page.";

/** Requests counted in the last 24 hours. Whole hours, rounded up, so the true figure is never higher. */
export function used(s: GuardState, lane: Lane, now: number): number {
  const from = Math.floor(now / HOUR) - 24;
  return Object.entries(s.hours).reduce((n, [h, c]) => (Number(h) >= from ? n + (c[lane] ?? 0) : n), 0);
}
export function dailyLimit(s: GuardState, lane: Lane, now: number): number {
  const x = s.extra[lane];
  return s.limits.daily[lane] + (x && x.until > now ? x.amount : 0);
}

function countDay(s: GuardState, app: string, field: keyof DayCount, now: number) {
  const day = (s.days[new Date(now).toISOString().slice(0, 10)] ??= {});
  const c = (day[app] ??= { sent: 0, refused: 0, failed: 0 });
  c[field] += 1;
}
export function note(s: GuardState, now: number, text: string) {
  s.events = [{ at: now, text }, ...s.events].slice(0, 20);
}
function prune(s: GuardState, now: number) {
  const from = Math.floor(now / HOUR) - 24;
  for (const h of Object.keys(s.hours)) if (Number(h) < from) delete s.hours[h];
  for (const [j, at] of Object.entries(s.jobs)) if (at < now - JOB_MS) delete s.jobs[j];
  for (const d of Object.keys(s.days).sort().slice(0, -30)) delete s.days[d];
  const windowNow = Math.floor(now / WINDOW);
  for (const w of Object.keys(s.windows)) if (Number(w) < windowNow - 2) delete s.windows[w];
  for (const w of Object.keys(s.hidden)) if (Number(w) < windowNow - 30 * 144) delete s.hidden[w];
  s.starts = s.starts.filter((t) => t > now - MINUTE);
}

export function stopMessage(stop: Stop): { code: RefusalCode; message: string } {
  const next = stop.until === null ? "It stays stopped until the owner resumes it." : `One test request is allowed after ${when(stop.until)}.`;
  const tell = "Don't retry. Tell the user that Reddit was not checked and why, then continue with other sources.";
  if (stop.kind === "manual") return { code: "paused", message: `NOT SENT: the owner paused all Reddit requests on ${when(stop.since)}. ${next} ${tell}` };
  if (stop.kind === "login") return { code: "login_rejected", message: `NOT SENT: Reddit rejected the app's login on ${when(stop.since)}, so all Reddit requests are stopped. ${next} ${tell} ${OVERRIDE}` };
  return { code: "blocked", message: `NOT SENT: Reddit blocked this app on ${when(stop.since)}, so all Reddit requests are stopped to avoid making it worse. ${next} ${tell} ${OVERRIDE}` };
}

/** Asks for permission to send one request. Mutates `s`; a refusal uses no allowance. */
export function ask(s: GuardState, now: number, lane: Lane, app: string, login = false, o: { job?: string; need?: number } = {}): Decision {
  prune(s, now);
  const refuse = (code: RefusalCode, message: string, retryAt: number | null): Decision => {
    countDay(s, app, "refused", now);
    return { ok: false, code, message, retryAt };
  };

  let probe = false;
  if (s.stop) {
    const testing = s.stop.probeAt !== null && now - s.stop.probeAt < PROBE_MS;
    if (s.stop.until === null || now < s.stop.until || testing) {
      const m = stopMessage(s.stop);
      return refuse(m.code, m.message, s.stop.until);
    }
    // Logging in kept working during a real block, so a login never counts as the test.
    probe = !login;
  }

  const limit = dailyLimit(s, lane, now);
  const count = used(s, lane, now);
  const jobKey = o.job ? `${app}:${o.job}` : null;
  const running = jobKey ? jobKey in s.jobs : now - (s.lastSent[lane] ?? -Infinity) < QUIET_MS;
  if (jobKey && !running && o.need && count < limit && count + o.need > limit) {
    return refuse("daily_limit",
      `NOT STARTED: this job needs about ${o.need} Reddit requests and only ${limit - count} of ${limit} are left in the current 24 hours, ` +
      `so it was stopped before it began rather than partway through. Run it later or with less. ${OVERRIDE}`, null);
  }
  const ceiling = Math.floor(limit * (1 + FINISH_SHARE));
  if (count >= limit && !(running && count < ceiling)) {
    const first = Math.min(...Object.entries(s.hours).filter(([, c]) => c[lane]).map(([h]) => Number(h)));
    const retryAt = Number.isFinite(first) ? (first + 25) * HOUR : null;
    return refuse("daily_limit",
      `NOT SENT: the daily Reddit limit for ${lane} is used up (${count} of ${limit} in 24 hours)` +
      (running ? `, including the extra allowed for finishing work already under way. ` : `, so new work can't start. `) +
      (retryAt ? `Some of it frees up after ${when(retryAt)}. ` : "") +
      `Don't retry now. Answer from what you already have and tell the user what Reddit couldn't cover. ${OVERRIDE}`, retryAt);
  }

  const gap = MINUTE / s.limits.perMinute;
  const last = s.starts.length ? s.starts[s.starts.length - 1] : -Infinity;
  const oldest = s.starts.length >= s.limits.perMinute ? s.starts[s.starts.length - s.limits.perMinute] + MINUTE : -Infinity;
  const slot = Math.max(s.nextSlot, now);
  const start = Math.max(now, slot - (Math.min(BURST, s.limits.perMinute) - 1) * gap, last + MIN_GAP_MS, oldest);
  if (start - now > MAX_WAIT_MS) {
    const secs = Math.ceil((start - now) / 1000);
    return refuse("busy", `NOT SENT: too many Reddit requests are waiting, across all projects. Try again in about ${secs} seconds, one call at a time rather than in parallel.`, start);
  }
  s.nextSlot = slot + gap;
  s.starts.push(start);
  const hour = (s.hours[String(Math.floor(start / HOUR))] ??= {});
  hour[lane] = (hour[lane] ?? 0) + 1;
  countDay(s, app, "sent", now);
  if (!login) {
    s.windowsSince ||= now;
    const w = String(Math.floor(start / WINDOW));
    s.windows[w] = (s.windows[w] ?? 0) + 1;
  }
  s.lastSent[lane] = start;
  if (jobKey) s.jobs[jobKey] = start;
  if (probe) s.stop!.probeAt = start;
  return { ok: true, waitMs: Math.ceil(start - now), probe, remaining: limit - count - 1, limit };
}

export function trip(s: GuardState, now: number, kind: StopKind, app: string) {
  const since = s.stop && s.stop.kind === kind ? s.stop.since : now;
  if (s.stop?.kind === "manual" && kind !== "manual") return; // a person's pause is never replaced by a timed one
  if (kind === "login") s.loginOk = null;
  s.stop = { kind, since, until: kind === "manual" ? null : now + STOP_MS, app, probeAt: null };
  note(s, now, kind === "manual" ? "Paused by hand" : `${kind === "blocked" ? "Reddit blocked a request" : "Reddit rejected the login"} (from ${app}). Everything stopped.`);
}

/** Records what Reddit answered. */
export function report(s: GuardState, now: number, app: string, outcome: Outcome, o: { probe?: boolean; resetSeconds?: number } = {}) {
  if (outcome !== "ok") countDay(s, app, "failed", now);
  if (outcome === "blocked") return trip(s, now, "blocked", app);
  if (outcome === "login_rejected") return trip(s, now, "login", app);
  if (outcome === "forbidden") {
    s.strikes += 1;
    if (s.strikes >= STRIKES) { s.strikes = 0; trip(s, now, "blocked", app); }
    return;
  }
  if (outcome === "rate_limited") {
    const secs = Math.min(Math.max(o.resetSeconds ?? 60, 1), 900);
    // Push the queue back so that no project sends before Reddit's own reset.
    s.nextSlot = Math.max(s.nextSlot, now + secs * 1000 + (BURST - 1) * (MINUTE / s.limits.perMinute));
    note(s, now, `Reddit asked us to slow down (from ${app}). Waiting ${Math.round(secs)}s.`);
    return;
  }
  if (outcome === "ok") {
    s.strikes = 0;
    if (o.probe && s.stop && s.stop.kind !== "manual") { s.stop = null; note(s, now, "Test request worked. Running again."); }
  }
}

/** How many requests Reddit counted in its current window beyond the ones we allowed, if enough to matter. */
export function unreported(s: GuardState, now: number, usedCount: number, resetSeconds: number): { window: string; count: number } | null {
  const window = String(Math.round((now + resetSeconds * 1000) / WINDOW) - 1);
  // A window that began before we started counting can't be judged.
  if (!(window in s.windows) || Number(window) * WINDOW < s.windowsSince) return null;
  const count = Math.floor(usedCount) - s.windows[window];
  return count >= HIDDEN_MIN && count > (s.hidden[window] ?? 0) ? { window, count } : null;
}
export function hiddenSince(s: GuardState, from: number): { at: number; count: number }[] {
  return Object.entries(s.hidden).map(([w, count]) => ({ at: Number(w) * WINDOW, count })).filter((h) => h.at + WINDOW > from).sort((a, b) => b.at - a.at);
}
export function setCaller(s: GuardState, from: string, name: string): boolean {
  if (!from || from.length > 40 || Object.keys(s.callers).length >= 300) return false;
  s.callers = { ...s.callers, [from]: name.trim().slice(0, 40) || from };
  return true;
}

export function resume(s: GuardState, now: number) {
  s.stop = null;
  s.strikes = 0;
  note(s, now, "Resumed by hand");
}
export function addExtra(s: GuardState, now: number, lane: Lane, amount: number) {
  const x = s.extra[lane];
  s.extra[lane] = { amount: (x && x.until > now ? x.amount : 0) + amount, until: now + 24 * HOUR };
  note(s, now, `Added ${amount} extra requests for ${lane}, for 24 hours`);
}
export function setNames(s: GuardState, names: Partial<Record<Lane, string>>) {
  s.names = Object.fromEntries(Object.entries(names).map(([l, n]) => [l, n.trim().slice(0, 40)]).filter(([, n]) => n));
}
export function setSaveWords(s: GuardState, now: number, on: boolean) {
  s.saveWords = on;
  note(s, now, on ? "Started saving search words" : "Stopped saving search words and deleted the saved ones");
}
export function setLimits(s: GuardState, now: number, limits: Limits) {
  s.limits = limits;
  note(s, now, `Limits changed: ${limits.perMinute} a minute; ${LANES.map((l) => `${l} ${limits.daily[l]}`).join(", ")} per 24 hours`);
}
