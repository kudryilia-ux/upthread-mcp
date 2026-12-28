import { isAuthorizedSecret, notFound } from "@/lib/gate";
import { getGuard } from "@/lib/guard";
import { emptyState } from "@/lib/guard/state";
import { applyAction, usagePage } from "@/lib/guard/usage-page";

type Context = { params: Promise<{ secret: string }> };
export const dynamic = "force-dynamic";

const page = (html: string, status = 200) => new Response(html, {
  status,
  headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex", "x-frame-options": "DENY" },
});
const allowed = async ({ params }: Context) => isAuthorizedSecret((await params).secret, process.env.MCP_PATH_SECRET);
const DOWN = "The shared counter's database didn't answer, so nothing below is current and nothing was changed. Reddit requests are refused until it's back.";

/** The call list is extra: if it can't be read, still show the limits and buttons. */
const view = async (req: Request, error = "") => {
  const { store } = getGuard();
  const [s, calls] = await Promise.all([store.read(), store.readActivity().catch(() => null)]);
  const q = new URL(req.url).searchParams;
  return usagePage(s, Date.now(), store.shared, error, { calls, from: q.get("from"), day: q.get("day"), period: q.get("period"), problems: q.get("problems") === "1", done: q.get("done") });
};

export async function GET(req: Request, ctx: Context): Promise<Response> {
  if (!(await allowed(ctx))) return notFound();
  const { store } = getGuard();
  try {
    return page(await view(req));
  } catch {
    return page(usagePage(emptyState(), Date.now(), store.shared, DOWN), 503);
  }
}

export async function POST(req: Request, ctx: Context): Promise<Response> {
  if (!(await allowed(ctx))) return notFound();
  const { store } = getGuard();
  const form = await req.formData().catch(() => new FormData());
  try {
    const ok = await store.update((s) => applyAction(s, Date.now(), form));
    if (!ok) return page(await view(req, "That change wasn't valid, so nothing was saved."), 400);
    if (form.get("action") === "words" && form.get("on") !== "1") await store.forgetWords();
  } catch {
    return page(usagePage(emptyState(), Date.now(), store.shared, DOWN), 503);
  }
  const action = String(form.get("action"));
  const done = action === "words" ? (form.get("on") === "1" ? "words-on" : "words-off") : encodeURIComponent(action);
  // Back to the same address without spelling it out; a reload then can't repeat the button press.
  return new Response(null, { status: 303, headers: { location: `?done=${done}`, "cache-control": "no-store" } });
}
const hidden = () => notFound();
export { hidden as DELETE, hidden as OPTIONS, hidden as PATCH, hidden as PUT };
