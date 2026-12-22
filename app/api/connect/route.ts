/**
 * POST /api/connect  { session }
 *   -> { ok, fingerprint, whoami, hostname, uname, home }
 *
 * Verifies the credentials with one short-lived SSH connection and reports
 * basic host facts plus the host key fingerprint for the user to check.
 * The session itself is never stored or logged server-side.
 */
import {
  checkRateLimit,
  closeSsh,
  connectSsh,
  errorResponse,
  execCommand,
  parseJsonBody,
  validateSession,
} from "@/lib/ssh";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  let client: Awaited<ReturnType<typeof connectSsh>>["client"] | undefined;
  try {
    checkRateLimit(req, "connect", 20);
    const body = await parseJsonBody(req);
    const session = validateSession(body.session);

    const conn = await connectSsh(session);
    client = conn.client;

    // One round-trip for all facts. Values are single-line by nature;
    // anything unexpected just yields empty strings, never a failure —
    // a successful auth is the point of this route.
    const probe = await execCommand(
      client,
      `printf '%s\\n%s\\n%s\\n%s\\n' "$(whoami 2>/dev/null)" "$(hostname 2>/dev/null)" "$(uname -a 2>/dev/null)" "$HOME"`,
      10_000,
      64 * 1024,
    ).catch(() => null);
    const [whoami = "", hostname = "", uname = "", home = ""] = (
      probe?.stdout ?? ""
    ).split("\n");

    return Response.json({
      ok: true,
      fingerprint: conn.fingerprint,
      whoami: whoami.trim() || session.username,
      hostname: hostname.trim(),
      uname: uname.trim(),
      home: home.trim() || "~",
    });
  } catch (err) {
    return errorResponse(err);
  } finally {
    if (client) closeSsh(client);
  }
}
