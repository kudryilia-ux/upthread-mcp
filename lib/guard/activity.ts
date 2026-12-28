import { AsyncLocalStorage } from "node:async_hooks";
import type { GuardStore } from "./store";

// Who made each call and how many Reddit requests it took, for the private usage page.
// Never search words, thread IDs, addresses, keys or Reddit content.

export interface RequestRecord { kind: "login" | "search" | "thread" | "link"; sent: boolean; result: string }
export interface Activity {
  at: number;
  /** A label from the connector address (?from=…), the calling app's own name, or a script's name. */
  from: string;
  what: string;
  outcome: string;
  ms: number;
  requests: RequestRecord[];
  job?: string;
}
export const ACTIVITY_KEPT = 500;

const caller = new AsyncLocalStorage<string>();
const current = new AsyncLocalStorage<Activity>();

const clean = (v: unknown) => (typeof v === "string" ? v.replace(/[^\w .:/()-]/g, "").trim().slice(0, 40) : "");

/** Best available name for whoever is calling the connector. */
export async function callerName(req: Request): Promise<string> {
  const label = clean(new URL(req.url).searchParams.get("from"));
  if (label) return label;
  const body = (await req.clone().json().catch(() => null)) as { params?: { _meta?: Record<string, { name?: unknown } | undefined> } } | null;
  const app = clean(body?.params?._meta?.["io.modelcontextprotocol/clientInfo"]?.name);
  const agent = clean(req.headers.get("user-agent")?.split(/[/ ]/)[0]);
  if (app && agent && app.toLowerCase() !== agent.toLowerCase()) return clean(`${app} (${agent})`);
  return app || agent || "Unknown";
}
export const withCaller = <T>(name: string, run: () => T): T => caller.run(name, run);

export async function saveActivity(store: GuardStore, a: Activity): Promise<void> {
  // Only a record for people to read: losing one must never fail a call.
  await store.addActivity(a).catch(() => console.error("[upthread] activity=not_saved"));
}

/** Runs one call and records it afterwards. A call that never tried to contact Reddit isn't recorded. */
export async function track<T>(getStore: () => GuardStore, what: string, run: () => Promise<T>, from = caller.getStore() ?? "Unknown"): Promise<T> {
  const a: Activity = { at: Date.now(), from, what, outcome: "ok", ms: 0, requests: [] };
  try {
    return await current.run(a, run);
  } catch (e) {
    a.outcome = "error";
    throw e;
  } finally {
    a.ms = Date.now() - a.at;
    if (a.requests.length) await saveActivity(getStore(), a);
  }
}
export function setOutcome(outcome: string) {
  const a = current.getStore();
  if (a) a.outcome = outcome;
}
/** Adds one Reddit request to the current call; the caller fills in how it went. */
export function addRequest(kind: RequestRecord["kind"]): RequestRecord {
  const r: RequestRecord = { kind, sent: false, result: "" };
  current.getStore()?.requests.push(r);
  return r;
}
