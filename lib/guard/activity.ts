import { AsyncLocalStorage } from "node:async_hooks";
import type { GuardStore } from "./store";

// Who made each call and how many Reddit requests it took, for the private usage page.
// Search words only if the owner turns that on. Never thread IDs, addresses, keys or Reddit content.

export interface RequestRecord { kind: "login" | "search" | "thread" | "link"; sent: boolean; result: string }
export interface Activity {
  at: number;
  /** A label from the connector address (?from=…), the calling app's own name, or a script's name. */
  from: string;
  /** How it reached us: Claude or another assistant, a script asking permission, or our own setup page. */
  /** The assistant app, when `from` is a project inside it. */
  app?: string;
  via?: "connector" | "script" | "setup";
  what: string;
  outcome: string;
  ms: number;
  requests: RequestRecord[];
  job?: string;
  /** Kept only while the owner has "save search words" on. */
  words?: string;
}
export const ACTIVITY_KEPT = 1000;

export interface Caller { from: string; app?: string }
const caller = new AsyncLocalStorage<Caller>();
const current = new AsyncLocalStorage<Activity>();

const clean = (v: unknown) => (typeof v === "string" ? v.replace(/[^\w .:/()-]/g, "").trim().slice(0, 40) : "");

/** Best available name for whoever is calling the connector. */
export async function callerName(req: Request): Promise<string> {
  const label = clean(new URL(req.url).searchParams.get("from"));
  if (label) return label;
  const body = (await req.clone().json().catch(() => null)) as { params?: { _meta?: Record<string, { name?: unknown } | undefined> } } | null;
  // Claude Code tags its calls; a Claude chat doesn't.
  if (Object.keys(body?.params?._meta ?? {}).some((k) => k.startsWith("claudecode/"))) return "Claude Code";
  const app = clean(body?.params?._meta?.["io.modelcontextprotocol/clientInfo"]?.name);
  const agent = clean(req.headers.get("user-agent")?.split(/[/ ]/)[0]);
  if (app && agent && app.toLowerCase() !== agent.toLowerCase()) return clean(`${app} (${agent})`);
  return app || agent || "Unknown";
}
export const withCaller = <T>(who: Caller, run: () => T): T => caller.run(who, run);

/** An extra argument a Claude Code hook can add to say which project is asking. Never passed on to the tools. */
const PROJECT = "upthread_project";
/** Works out who is calling, and returns the request without the project argument. */
export async function identify(req: Request): Promise<{ who: Caller; req: Request }> {
  const name = await callerName(req);
  const text = req.method === "POST" ? await req.clone().text().catch(() => "") : "";
  if (!text.includes(PROJECT)) return { who: { from: name }, req };
  try {
    const body = JSON.parse(text) as { params?: { arguments?: Record<string, unknown> } };
    const args = body.params?.arguments;
    if (!args || !(PROJECT in args)) return { who: { from: name }, req };
    const project = clean(args[PROJECT]);
    delete args[PROJECT];
    const headers = new Headers(req.headers);
    headers.delete("content-length");
    return {
      who: project ? { from: project, app: name } : { from: name },
      req: new Request(req.url, { method: "POST", headers, body: JSON.stringify(body), signal: req.signal }),
    };
  } catch {
    return { who: { from: name }, req };
  }
}

export async function saveActivity(store: GuardStore, a: Activity): Promise<void> {
  // Only a record for people to read: losing one must never fail a call.
  if (a.words !== undefined) {
    const on = await store.read().then((s) => s.saveWords, () => false);
    if (on) a.words = a.words.slice(0, 120);
    else delete a.words;
  }
  await store.addActivity(a).catch(() => console.error("[upthread] activity=not_saved"));
}

/** Runs one call and records it afterwards. A call that never tried to contact Reddit isn't recorded. */
export async function track<T>(getStore: () => GuardStore, what: string, run: () => Promise<T>, { from, via = "connector", words }: { from?: string; via?: Activity["via"]; words?: string } = {}): Promise<T> {
  const who = from ? { from } : caller.getStore() ?? { from: "Unknown" };
  const a: Activity = { ...(words === undefined ? {} : { words }), at: Date.now(), ...who, via, what, outcome: "ok", ms: 0, requests: [] };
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
