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
 *   chmod    { path, mode }                     -> { ok, path, mode }
 *              mode is octal digits, as a string ("755", "4755") or a
 *              number of octal digits (755 means 0755, not decimal 755);
 *              000-777 plus optional special bits, capped at 7777.
 *              "/" is refused.
 *   zip      { path, paths[], archiveName }     -> { ok, path, size, format }
 *              path is the working directory; every entry in paths
 *              (absolute, "~"-relative, or relative to path; max 200)
 *              must resolve inside it. archiveName is a basename ending
 *              in .zip, created in path, never overwriting an existing
 *              file. Uses `zip -r`, falling back to python3 zipfile,
 *              then to a .tar.gz (format says which was produced).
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
  execCommand,
  formatPermissions,
  openSftp,
  parseJsonBody,
  remoteHome,
  resolveRemotePath,
  shellQuote,
  sftpChmod,
  sftpDeleteRecursive,
  sftpLstat,
  sftpMkdirp,
  sftpReaddir,
  sftpReadFile,
  sftpRename,
  sftpStat,
  sftpUnlink,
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
  "chmod",
  "zip",
] as const;

const MAX_ZIP_PATHS = 200;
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

/**
 * Parse a chmod mode given as octal digits: "755" / "4755" / 755 all mean
 * the permission bits 0755 / 4755. (A JSON number cannot carry a leading
 * zero, so a number is read as octal digits too, never as decimal bits.)
 * Rejects anything outside 000-7777, including 8/9 digits and negatives.
 */
function parseChmodMode(raw: unknown): number {
  const text =
    typeof raw === "string"
      ? raw.trim().replace(/^0o/i, "")
      : typeof raw === "number" && Number.isInteger(raw)
        ? String(raw)
        : "";
  if (!/^[0-7]{1,4}$/.test(text)) {
    throw new ApiError(
      400,
      'mode must be octal digits between 000 and 7777, e.g. "755".',
    );
  }
  const mode = parseInt(text, 8);
  if (mode > 0o7777) {
    throw new ApiError(400, 'mode must be octal digits between 000 and 7777, e.g. "755".');
  }
  return mode;
}

/** True when an exec result means the tool simply is not installed. */
function isMissingTool(result: { code: number; stderr: string }): boolean {
  return (
    result.code === 127 ||
    /command not found|not found|no such file or directory/i.test(result.stderr)
  );
}

function execFailure(tool: string, stderr: string): ApiError {
  const detail = stderr.trim().split("\n")[0]?.slice(0, 200);
  return new ApiError(
    502,
    detail ? `Could not create the archive with ${tool}: ${detail}` : `Could not create the archive with ${tool}.`,
  );
}

async function handle(
  sftp: Sftp,
  client: Parameters<typeof execCommand>[0],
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

    case "chmod": {
      const path = resolveRemotePath(body.path, home);
      if (path === "/") {
        throw new ApiError(400, "Refusing to chmod the root directory.");
      }
      const mode = parseChmodMode(body.mode);
      await sftpLstat(sftp, path); // 404s cleanly if the target is gone
      await sftpChmod(sftp, path, mode);
      return { ok: true, path, mode: mode.toString(8).padStart(3, "0") };
    }

    case "zip": {
      const cwd = resolveRemotePath(body.path ?? "~", home);
      const cwdStats = await sftpStat(sftp, cwd);
      if (entryType(cwdStats.mode) !== "directory") {
        throw new ApiError(400, "path must be a directory to zip from.");
      }

      if (!Array.isArray(body.paths) || body.paths.length === 0) {
        throw new ApiError(400, "Select at least one file or folder to zip.");
      }
      if (body.paths.length > MAX_ZIP_PATHS) {
        throw new ApiError(400, `Too many entries to zip (max ${MAX_ZIP_PATHS}).`);
      }

      // Every entry must resolve strictly inside cwd; the archive stores
      // paths relative to cwd (the basename for direct children).
      const prefix = cwd === "/" ? "/" : `${cwd}/`;
      const relativeEntries: string[] = [];
      const seen = new Set<string>();
      for (const raw of body.paths) {
        if (typeof raw !== "string" || !raw.trim() || raw.includes("\0") || raw.length > LIMITS.pathChars) {
          throw new ApiError(400, "paths must be non-empty path strings.");
        }
        const trimmed = raw.trim();
        const resolved =
          trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("/")
            ? resolveRemotePath(trimmed, home, "paths")
            : posix.normalize(posix.join(cwd, trimmed));
        if (resolved === cwd || !resolved.startsWith(prefix)) {
          throw new ApiError(400, "Every entry to zip must be inside the current folder.");
        }
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        await sftpLstat(sftp, resolved); // 404s cleanly if an entry is gone
        relativeEntries.push(resolved.slice(prefix.length));
      }

      const archiveName =
        typeof body.archiveName === "string" ? body.archiveName.trim() : "";
      if (
        !archiveName ||
        archiveName.length > 255 ||
        /[/\\\0-\x1f\x7f]/.test(archiveName) ||
        !/\.zip$/i.test(archiveName) ||
        archiveName.length <= ".zip".length
      ) {
        throw new ApiError(400, 'archiveName must be a plain filename ending in .zip.');
      }
      const archivePath = posix.join(cwd, archiveName);
      if (await sftpLstat(sftp, archivePath).catch(() => null)) {
        throw new ApiError(409, "A file with that archive name already exists.");
      }

      const removePartial = async (target: string): Promise<void> => {
        await sftpUnlink(sftp, target).catch(() => null);
      };
      const finish = async (target: string, format: string) => {
        const stats = await sftpStat(sftp, target).catch(() => null);
        if (!stats) throw new ApiError(502, "The archive was not created on the remote host.");
        return { ok: true, path: target, size: stats.size ?? 0, format };
      };
      // "./" prefixes keep names starting with "-" from being read as
      // tool options; shellQuote on every argument stops shell injection.
      const cd = `cd -- ${shellQuote(cwd)} && `;

      const zipResult = await execCommand(
        client,
        `${cd}zip -r -q ${shellQuote(`./${archiveName}`)} ${relativeEntries
          .map((entry) => shellQuote(`./${entry}`))
          .join(" ")}`,
      );
      if (zipResult.code === 0) return finish(archivePath, "zip");
      await removePartial(archivePath);
      if (!isMissingTool(zipResult)) {
        throw execFailure("zip", zipResult.stderr || zipResult.stdout);
      }

      const pythonScript = [
        "import os,sys,zipfile",
        "os.chdir(sys.argv[1])",
        'with zipfile.ZipFile(sys.argv[2],"x",zipfile.ZIP_DEFLATED) as z:',
        " for entry in sys.argv[3:]:",
        "  if os.path.islink(entry) or os.path.isfile(entry):",
        "   z.write(entry,entry)",
        "  elif os.path.isdir(entry):",
        "   for root,dirs,files in os.walk(entry):",
        "    dirs[:]=[d for d in dirs if not os.path.islink(os.path.join(root,d))]",
        '    if not dirs and not files: z.writestr(root.rstrip("/")+"/","")',
        "    for name in files:",
        "     full=os.path.join(root,name); z.write(full,full)",
        '  else: raise SystemExit("missing: "+entry)',
      ].join("\n");
      const pythonResult = await execCommand(
        client,
        `python3 -c ${shellQuote(pythonScript)} ${shellQuote(cwd)} ${shellQuote(
          `./${archiveName}`,
        )} ${relativeEntries.map((entry) => shellQuote(entry)).join(" ")}`,
      );
      if (pythonResult.code === 0) return finish(archivePath, "zip");
      await removePartial(archivePath);
      if (!isMissingTool(pythonResult) && !/no module named/i.test(pythonResult.stderr)) {
        throw execFailure("python3", pythonResult.stderr || pythonResult.stdout);
      }

      const tarName = `${archiveName.slice(0, -".zip".length)}.tar.gz`;
      const tarPath = posix.join(cwd, tarName);
      if (await sftpLstat(sftp, tarPath).catch(() => null)) {
        throw new ApiError(
          409,
          `zip and python3 are unavailable, and the fallback ${tarName} already exists.`,
        );
      }
      const tarResult = await execCommand(
        client,
        `${cd}tar -czf ${shellQuote(`./${tarName}`)} -- ${relativeEntries
          .map((entry) => shellQuote(entry))
          .join(" ")}`,
      );
      if (tarResult.code === 0) return finish(tarPath, "tar.gz");
      await removePartial(tarPath);
      if (isMissingTool(tarResult)) {
        throw new ApiError(
          502,
          "Could not create the archive: none of zip, python3, or tar is available on the remote host.",
        );
      }
      throw execFailure("tar", tarResult.stderr || tarResult.stdout);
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
      handle(sftp, client, home, action, body),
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
