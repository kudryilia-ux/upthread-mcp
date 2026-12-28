import { ACTIVITY_KEPT, type Activity } from "./activity";
import type { GuardState } from "./state";

/** Applies a change to the shared state as one step: concurrent callers never see or overwrite half a change. */
export interface GuardStore {
  readonly shared: boolean;
  read(): Promise<GuardState>;
  update<T>(change: (s: GuardState) => T): Promise<T>;
  addActivity(a: Activity): Promise<void>;
  /** Newest first. */
  readActivity(): Promise<Activity[]>;
  forgetWords(): Promise<void>;
}

export class GuardStoreError extends Error {
  override name = "GuardStoreError";
}

/** One server copy only. Used in tests, local development, and installs without a database. */
export class MemoryStore implements GuardStore {
  readonly shared = false;
  private activity: Activity[] = [];
  constructor(private state: GuardState) {}
  async read() {
    return structuredClone(this.state);
  }
  async update<T>(change: (s: GuardState) => T): Promise<T> {
    return change(this.state);
  }
  async addActivity(a: Activity) {
    this.activity = [a, ...this.activity].slice(0, ACTIVITY_KEPT);
  }
  async readActivity() {
    return structuredClone(this.activity);
  }
  async forgetWords() {
    this.activity.forEach((a) => delete a.words);
  }
}

const KEY = "upthread:guard:v1";
const ACTIVITY_KEY = "upthread:activity:v1";
const PUSH = "redis.call('LPUSH',KEYS[1],ARGV[1]) redis.call('LTRIM',KEYS[1],0,ARGV[2]) return 1";
const REPLACE = "redis.call('DEL',KEYS[1]) redis.call('RPUSH',KEYS[1],unpack(ARGV)) return 1";
const SWAP = "local c=redis.call('GET',KEYS[1]) or '' if c==ARGV[1] then redis.call('SET',KEYS[1],ARGV[2]) return 1 end return 0";
const TRIES = 40;

/** Upstash Redis over its REST API. Compare-and-swap keeps every server copy on the same count. */
export class UpstashStore implements GuardStore {
  readonly shared = true;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly o: { url: string; token: string; initial: () => GuardState; fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> },
  ) {}

  private async command(args: (string | number)[]): Promise<unknown> {
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(this.o.url, {
        method: "POST",
        headers: { authorization: `Bearer ${this.o.token}`, "content-type": "application/json" },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(5000),
        cache: "no-store",
      });
      const body = (await res.json()) as { result?: unknown; error?: string };
      if (!res.ok || body.error) throw new Error("command failed");
      return body.result;
    } catch {
      throw new GuardStoreError("the shared counter's database didn't answer");
    }
  }

  private parse(raw: string): GuardState {
    if (!raw) return this.o.initial();
    try {
      const base = this.o.initial();
      const saved = JSON.parse(raw) as GuardState;
      // Saved limits may predate an allowance that exists now; use its default.
      return { ...base, ...saved, limits: { ...base.limits, ...saved.limits, daily: { ...base.limits.daily, ...saved.limits?.daily } } };
    } catch {
      throw new GuardStoreError("the shared counter's data is unreadable");
    }
  }

  async read() {
    return this.parse(((await this.command(["GET", KEY])) as string | null) ?? "");
  }

  async addActivity(a: Activity) {
    await this.command(["EVAL", PUSH, 1, ACTIVITY_KEY, JSON.stringify(a), ACTIVITY_KEPT - 1]);
  }
  async readActivity() {
    const rows = (await this.command(["LRANGE", ACTIVITY_KEY, 0, ACTIVITY_KEPT - 1])) as string[] | null;
    return (Array.isArray(rows) ? rows : []).flatMap((r) => {
      try {
        return [JSON.parse(r) as Activity];
      } catch {
        return [];
      }
    });
  }

  async forgetWords() {
    const rows = await this.readActivity();
    if (!rows.some((a) => a.words !== undefined)) return;
    rows.forEach((a) => delete a.words);
    await this.command(["EVAL", REPLACE, 1, ACTIVITY_KEY, ...rows.map((a) => JSON.stringify(a))]);
  }

  /** Updates from this copy run one at a time, so only other copies can collide. */
  update<T>(change: (s: GuardState) => T): Promise<T> {
    const run = this.queue.then(() => this.swap(change));
    this.queue = run.catch(() => {});
    return run;
  }

  private async swap<T>(change: (s: GuardState) => T): Promise<T> {
    for (let i = 0; i < TRIES; i++) {
      const raw = ((await this.command(["GET", KEY])) as string | null) ?? "";
      const state = this.parse(raw);
      const result = change(state);
      if ((await this.command(["EVAL", SWAP, 1, KEY, raw, JSON.stringify(state)])) === 1) return result;
      await (this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(5 + Math.random() * 40);
    }
    throw new GuardStoreError("the shared counter is too busy");
  }
}
