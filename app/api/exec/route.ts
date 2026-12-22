/**
 * POST /api/exec  { session, command, cwd }
 *   -> { ok, stdout, stderr, code, cwd }
 *
 * Stateless command execution: one fresh SSH connection per request, the
 * session comes from the request body and is dropped afterwards. The
 * working directory is preserved across requests by cd-ing into `cwd`
 * first and reading $PWD back through a unique marker line after the
 * command, so `cd /var/log` in one request sticks for the next.
 *
 * Note: this is not an interactive PTY. Commands that need a TTY or stdin
 * (vim, top, sudo password prompts) will not work; use non-interactive
 * forms instead (e.g. `sudo -n ...` with passwordless sudo, `systemctl
 * --no-pager status ...`).
 */
import { randomBytes } from "crypto";
import {
  ApiError,
  LIMITS,
  checkRateLimit,
  closeSsh,
  connectSsh,
  cwdExpression,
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
    checkRateLimit(req, "exec", 120);
    const body = await parseJsonBody(req);
    const session = validateSession(body.session);

    const command = typeof body.command === "string" ? body.command : "";
    if (!command.trim()) throw new ApiError(400, "Enter a command.");
    if (command.length > LIMITS.commandChars || command.includes("\0")) {
      throw new ApiError(400, "Command is too long.");
    }
    const cwd =
      typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : "~";
    if (cwd.length > LIMITS.pathChars || cwd.includes("\0") || cwd.includes("\n")) {
      throw new ApiError(400, "Invalid working directory.");
    }

    // Unique marker so command output can never be mistaken for the cwd.
    const marker = `__WEBSSH_CWD_${randomBytes(8).toString("hex")}__`;
    const wrapped = [
      `cd -- ${cwdExpression(cwd)} 2>/dev/null || cd -- "$HOME"`,
      `{ ${command}\n}`,
      `__webssh_code=$?`,
      `printf '\\n${marker}:%s\\n' "$PWD"`,
      `exit $__webssh_code`,
    ].join("\n");

    const conn = await connectSsh(session);
    client = conn.client;
    const result = await execCommand(client, wrapped);

    // Peel the marker line off stdout; the rest is the command's output.
    let stdout = result.stdout;
    let nextCwd = cwd;
    const markerRe = new RegExp(`\\n${marker}:([^\\n]*)\\n?$`);
    const match = stdout.match(markerRe);
    if (match) {
      nextCwd = match[1].trim() || cwd;
      // The regex consumes exactly the separator newline our printf added,
      // so the command's own trailing newline (if any) is preserved.
      stdout = stdout.slice(0, match.index);
    }
    // If the command called `exit` itself the marker never prints and the
    // previous cwd is kept — the shell is gone either way.

    return Response.json({
      ok: true,
      stdout,
      stderr: result.stderr,
      code: result.code,
      cwd: nextCwd,
    });
  } catch (err) {
    return errorResponse(err);
  } finally {
    if (client) closeSsh(client);
  }
}
