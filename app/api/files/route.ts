/**
 * POST /api/files  { session, action, path, ... }
 *
 * SFTP file manager over one short-lived SSH connection per request.
 * The session comes from the request body and is never stored or logged.
 * Paths may be absolute, "~"-relative, or relative to the login home dir.
 *
 * Actions:
 *   list     { path? }                          -> { ok, path, entries[] }
 *              entries: { name, type, size, modified, permissions }
 *   read     { path }                           -> { ok, path, content,
 *              encoding: "utf8"|"base64", size, modified }   (max 2 MB)
 *   write    { path, content, encoding? }       -> { ok, path, size }
 *              encoding "utf8" (default) or "base64"          (max 2 MB)
 *   mkdir    { path }                           -> { ok, path } (parents too)
 *   delete   { path }                           -> { ok, path, removed }
 *              recursive for directories; symlinks are unlinked, never
 *              followed; "/" and the home directory itself are refused
 *   rename   { path, newPath }                  -> { ok, path }
 *              (destination/to accepted as aliases for newPath;
 *               refuses to overwrite an existing destination)
 *   upload   { path, filename?, contentBase64 } -> { ok, path, size }
 *              with filename, path is the target directory; without it,
 *              path is the target file.                        (max 5 MB)
 *   download { path }                           -> { ok, path, filename,
 *              base64, size }                                 (max 10 MB)
 */
import { posix } from "path";
import {
  ApiError,
  LIMITS,
  checkRateLimit,
  closeSsh,
  connectSsh,
  entryType,
  errorResponse,
  formatPermissions,
  openSftp,
  parseJsonBody,
  remoteHome,
  resolveRemotePath,
  sftpDeleteRecursive,
  sftpLstat,
  sftpMkdirp,
  sftpReaddir,
  sftpReadFile,
  sftpRename,
  sftpStat,
  sftpWriteFile,
  validateSession,
  type Sftp,
} from "@/lib/ssh";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const ACTIONS = [
  "list",
  "read",
  "write",
  "mkdir",
  "delete",
  "rename",
  "upload",
  "download",
] as const;
type Action = (typeof ACTIONS)[number];

function decodeBase64(raw: unknown, capBytes: number, field: string): Buffer {
  if (typeof raw !== "string" || !raw) {
    throw new ApiError(400, `Missing ${field}.`);
  }
  const cleaned = raw.replace(/\s/g, "");
  // Reject oversize payloads before allocating the decoded buffer.
  if (cleaned.length > Math.ceil(capBytes / 3) * 4 + 4) {
    throw new ApiError(413, `File is too large (max ${Math.round(capBytes / 1024 / 1024)} MB).`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    throw new ApiError(400, `${field} must be valid base64.`);
  }
  const buf = Buffer.from(cleaned, "base64");
  if (buf.length > capBytes) {
    throw new ApiError(413, `File is too large (max ${Math.round(capBytes / 1024 / 1024)} MB).`);
  }
  return buf;
}

async function assertNotDirectory(sftp: Sftp, path: string): Promise<void> {
  const stats = await sftpStat(sftp, path).catch(() => null);
  if (stats && entryType(stats.mode) === "directory") {
    throw new ApiError(400, "That path is a directory.");
  }
}

async function handle(
  sftp: Sftp,
  home: string,
  action: Action,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  switch (action) {
    case "list": {
      const path = resolveRemotePath(body.path ?? "~", home);
      const raw = await sftpReaddir(sftp, path);
      const entries = raw
        .filter((e) => e.filename !== "." && e.filename !== "..")
        .slice(0, LIMITS.listEntries)
        .map((e) => ({
          name: e.filename as string,
          type: entryType(e.attrs.mode),
          size: typeof e.attrs.size === "number" ? e.attrs.size : 0,
          modified: new Date((e.attrs.mtime ?? 0) * 1000).toISOString(),
          permissions: formatPermissions(e.attrs.mode),
        }))
        .sort((a, b) =>
          a.type === b.type
            ? a.name.localeCompare(b.name)
            : a.type === "directory"
              ? -1
              : b.type === "directory"
                ? 1
                : a.name.localeCompare(b.name),
        );
      return { ok: true, path, entries, truncated: raw.length > LIMITS.listEntries };
    }

    case "read": {
      const path = resolveRemotePath(body.path, home);
      const stats = await sftpStat(sftp, path);
      if (entryType(stats.mode) === "directory") {
        throw new ApiError(400, "That path is a directory. Use list instead.");
      }
      if (stats.size > LIMITS.fileReadBytes) {
        throw new ApiError(413, "File is too large to open (max 2 MB). Download it instead.");
      }
      const data = await sftpReadFile(sftp, path);
      if (data.length > LIMITS.fileReadBytes) {
        throw new ApiError(413, "File is too large to open (max 2 MB). Download it instead.");
      }
      const isBinary = data.subarray(0, 8192).includes(0);
      return {
        ok: true,
        path,
        content: isBinary ? data.toString("base64") : data.toString("utf8"),
        encoding: isBinary ? "base64" : "utf8",
        size: data.length,
        modified: new Date((stats.mtime ?? 0) * 1000).toISOString(),
      };
    }

    case "write": {
      const path = resolveRemotePath(body.path, home);
      if (typeof body.content !== "string") {
        throw new ApiError(400, "Missing content to write.");
      }
      const data =
        body.encoding === "base64"
          ? decodeBase64(body.content, LIMITS.fileReadBytes, "content")
          : Buffer.from(body.content, "utf8");
      if (data.length > LIMITS.fileReadBytes) {
        throw new ApiError(413, "Content is too large (max 2 MB).");
      }
      await assertNotDirectory(sftp, path);
      await sftpWriteFile(sftp, path, data);
      return { ok: true, path, size: data.length };
    }

    case "mkdir": {
      const path = resolveRemotePath(body.path, home);
      if (path === "/") throw new ApiError(400, "That directory already exists.");
      await sftpMkdirp(sftp, path);
      return { ok: true, path };
    }

    case "delete": {
      const path = resolveRemotePath(body.path, home);
      const removed = await sftpDeleteRecursive(sftp, path, home);
      return { ok: true, path, removed };
    }

    case "rename": {
      const path = resolveRemotePath(body.path, home);
      const destRaw = body.newPath ?? body.destination ?? body.to;
      const newPath = resolveRemotePath(destRaw, home, "newPath");
      if (path === "/" || path === home) {
        throw new ApiError(400, "Refusing to rename the root or home directory.");
      }
      if (path === newPath) throw new ApiError(400, "Source and destination are the same.");
      await sftpLstat(sftp, path); // 404s cleanly if the source is gone
      const existing = await sftpLstat(sftp, newPath).catch(() => null);
      if (existing) {
        throw new ApiError(409, "Something already exists at the destination.");
      }
      await sftpRename(sftp, path, newPath);
      return { ok: true, path: newPath };
    }

    case "upload": {
      const data = decodeBase64(
        body.contentBase64 ?? body.base64 ?? body.data,
        LIMITS.uploadBytes,
        "contentBase64",
      );
      let path = resolveRemotePath(body.path ?? "~", home);
      if (typeof body.filename === "string" && body.filename.trim()) {
        // Basename only: a filename must never escape the target directory.
        const name = posix.basename(body.filename.trim().replace(/\\/g, "/"));
        if (!name || name === "." || name === "..") {
          throw new ApiError(400, "Enter a valid filename.");
        }
        path = posix.join(path, name);
      }
      await assertNotDirectory(sftp, path);
      await sftpWriteFile(sftp, path, data);
      return { ok: true, path, size: data.length };
    }

    case "download": {
      const path = resolveRemotePath(body.path, home);
      const stats = await sftpStat(sftp, path);
      if (entryType(stats.mode) === "directory") {
        throw new ApiError(400, "That path is a directory.");
      }
      if (stats.size > LIMITS.downloadBytes) {
        throw new ApiError(413, "File is too large to download here (max 10 MB).");
      }
      const data = await sftpReadFile(sftp, path);
      if (data.length > LIMITS.downloadBytes) {
        throw new ApiError(413, "File is too large to download here (max 10 MB).");
      }
      return {
        ok: true,
        path,
        filename: posix.basename(path) || "download",
        base64: data.toString("base64"),
        size: data.length,
      };
    }
  }
}

export async function POST(req: Request): Promise<Response> {
  let client: Awaited<ReturnType<typeof connectSsh>>["client"] | undefined;
  try {
    checkRateLimit(req, "files", 120);
    const body = await parseJsonBody(req);
    const session = validateSession(body.session);
    const action = body.action as Action;
    if (!ACTIONS.includes(action)) {
      throw new ApiError(400, `action must be one of: ${ACTIONS.join(", ")}.`);
    }

    const conn = await connectSsh(session);
    client = conn.client;
    const sftp = await openSftp(client);
    const home = await remoteHome(sftp);

    // Hard ceiling under maxDuration so a stuck SFTP server cannot pin
    // the route; closing the client in `finally` tears the channel down.
    const result = await Promise.race([
      handle(sftp, home, action, body),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new ApiError(504, "The file operation timed out.")),
          45_000,
        ).unref?.(),
      ),
    ]);
    return Response.json(result);
  } catch (err) {
    return errorResponse(err);
  } finally {
    if (client) closeSsh(client);
  }
}
