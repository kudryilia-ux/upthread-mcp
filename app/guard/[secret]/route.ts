import { isAuthorizedSecret, notFound } from "@/lib/gate";
import { getGuard } from "@/lib/guard";
import { handleScriptRequest } from "@/lib/guard/script-api";

type Context = { params: Promise<{ secret: string }> };

/** Its own password, so a script that may ask permission can't use the connector or the usage page. */
export async function POST(req: Request, { params }: Context): Promise<Response> {
  const own = process.env.GUARD_SECRET;
  if (!own || own === process.env.MCP_PATH_SECRET || !isAuthorizedSecret((await params).secret, own)) return notFound();
  return handleScriptRequest(req, getGuard());
}
const hidden = () => notFound();
export { hidden as DELETE, hidden as GET, hidden as HEAD, hidden as OPTIONS, hidden as PATCH, hidden as PUT };
