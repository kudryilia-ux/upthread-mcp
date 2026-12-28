import { RequestRefusedError } from "../reddit/errors";
import * as st from "./state";
import { GuardStoreError, MemoryStore, UpstashStore, type GuardStore } from "./store";

const UNAVAILABLE =
  "NOT SENT: the shared Reddit limit can't be checked right now, so no Reddit request was made. " +
  "Try once more in a minute. If it keeps failing, tell the user that Reddit was not checked and the owner should look at the database connection.";

/** The one gate in front of Reddit. Refuses when it can't check, so an outage can't cause a flood. */
export class Guard {
  /** From this copy's latest permission, for the note shown to Claude. */
  lastBudget: { remaining: number; limit: number } | null = null;
  constructor(readonly store: GuardStore, private readonly now: () => number = Date.now) {}

  private async safely<T>(run: () => Promise<T>): Promise<T | null> {
    try {
      return await run();
    } catch (e) {
      if (e instanceof GuardStoreError) return null;
      throw e;
    }
  }

  async ask(lane: st.Lane, app: string, login = false, o: { job?: string; need?: number } = {}): Promise<st.Decision | { ok: false; code: "unavailable"; message: string; retryAt: null }> {
    const d = await this.safely(() => this.store.update((s) => st.ask(s, this.now(), lane, app, login, o)));
    if (!d) return { ok: false, code: "unavailable", message: UNAVAILABLE, retryAt: null };
    if (d.ok && lane === "upthread") this.lastBudget = { remaining: d.remaining, limit: d.limit };
    return d;
  }

  /** After waiting for a turn: has everything been stopped in the meantime? */
  async checkStillOpen(probe: boolean): Promise<void> {
    const s = await this.safely(() => this.store.read());
    if (!s) throw new RequestRefusedError("unavailable", UNAVAILABLE);
    if (s.stop && !probe) {
      const m = st.stopMessage(s.stop);
      throw new RequestRefusedError(m.code, m.message);
    }
  }

  async report(app: string, outcome: st.Outcome, o: { probe?: boolean; resetSeconds?: number; used?: number } = {}): Promise<boolean> {
    // An ordinary success changes nothing unless it was the test request or ends a run of refusals.
    const done = await this.safely(async () => {
      // Separate copies each see only their own requests, so without a shared database there's nothing to compare.
      const compare = (s: st.GuardState) => (!this.store.shared || o.used === undefined || o.resetSeconds === undefined ? null : st.unreported(s, this.now(), o.used, o.resetSeconds));
      if (outcome === "ok" && !o.probe) {
        const s = await this.store.read();
        if (s.strikes === 0 && !compare(s)) return true;
      }
      await this.store.update((s) => {
        st.report(s, this.now(), app, outcome, o);
        const extra = compare(s);
        if (extra) s.hidden[extra.window] = extra.count;
      });
      return true;
    });
    if (!done) console.error(`[upthread] guard=report_failed outcome=${outcome}`);
    return done === true;
  }
}

let guard: Guard | null = null;

/** Database settings, under either name Vercel's Upstash integration uses. */
export function storeFromEnv(env: Record<string, string | undefined>): GuardStore {
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  if (url && token) return new UpstashStore({ url, token, initial: () => st.emptyState() });
  return new MemoryStore(st.emptyState());
}
export const getGuard = (): Guard => (guard ??= new Guard(storeFromEnv(process.env)));
