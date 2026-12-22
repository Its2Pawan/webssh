/**
 * Server-only SSH helpers for WebSSH.
 *
 * Security model
 * --------------
 * - Stateless: credentials arrive in the POST body of each request, are used
 *   for exactly one SSH connection, and are then dropped. Nothing here stores,
 *   caches or logs a SessionInput (no console.* calls in this module at all).
 * - SSRF guard: localhost / loopback / link-local / cloud-metadata targets
 *   are refused, both as literal hosts and after DNS resolution. We connect
 *   to the validated IP address (SSH has no SNI/vhost concept), which also
 *   closes the DNS-rebinding TOCTOU gap between check and connect.
 * - Host keys: there is no server-side known_hosts store (that would be
 *   state), so the SHA-256 fingerprint of the presented host key is returned
 *   to the client on /api/connect for the user to verify (TOFU in the UI).
 * - Every operation is time- and size-capped so a hostile or broken remote
 *   cannot hang or OOM the route.
 */
import { createHash } from "crypto";
import { lookup } from "dns/promises";
import { isIP } from "net";
import { posix } from "path";
import { Client } from "ssh2";

export interface SessionInput {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export const LIMITS = {
  connectTimeoutMs: 15_000,
  execTimeoutMs: 30_000,
  outputBytes: 1024 * 1024, // 1 MB combined stdout+stderr
  fileReadBytes: 2 * 1024 * 1024, // 2 MB
  uploadBytes: 5 * 1024 * 1024, // 5 MB decoded
  downloadBytes: 10 * 1024 * 1024, // 10 MB decoded (base64 inflates ~33%)
  commandChars: 10_000,
  pathChars: 4_096,
  listEntries: 5_000,
  deleteEntries: 10_000,
  deleteDepth: 32,
} as const;

/** Error with an HTTP status that is safe to show to the client. */
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/* ------------------------------------------------------------------ */
/* Rate limiting (in-memory, per instance — best effort on serverless) */
/* ------------------------------------------------------------------ */

type RateStore = Map<string, number[]>;
const rateStore: RateStore =
  (globalThis as { __websshRate?: RateStore }).__websshRate ??
  ((globalThis as { __websshRate?: RateStore }).__websshRate = new Map());

function clientIp(req: Request): string {
  // Behind Vercel/most proxies x-forwarded-for's first hop is the client.
  // Without a trusted proxy this header is spoofable; the limit is a abuse
  // brake, not a security boundary.
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim() || "unknown";
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

export function checkRateLimit(
  req: Request,
  bucket: string,
  limit: number,
  windowMs = 60_000,
): void {
  const now = Date.now();
  const key = `${bucket}:${clientIp(req)}`;
  const hits = (rateStore.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    throw new ApiError(429, "Too many requests. Wait a minute and try again.");
  }
  hits.push(now);
  rateStore.set(key, hits);
  // Opportunistic cleanup so the map cannot grow without bound.
  if (rateStore.size > 10_000) {
    for (const [k, v] of rateStore) {
      if (v.every((t) => now - t >= windowMs)) rateStore.delete(k);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Request body + error responses                                      */
/* ------------------------------------------------------------------ */

export async function parseJsonBody(
  req: Request,
  maxBytes = 9 * 1024 * 1024, // 5 MB upload -> ~6.7 MB base64 + key/session
): Promise<Record<string, unknown>> {
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > maxBytes) throw new ApiError(413, "Request body too large.");
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new ApiError(400, "Request body must be valid JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

/** Map any thrown error to a safe JSON response. Never echoes credentials. */
export function errorResponse(err: unknown): Response {
  let status = 500;
  let message = "Something went wrong on the server.";
  if (err instanceof ApiError) {
    status = err.status;
    message = err.message;
  } else if (err && typeof err === "object") {
    const e = err as { level?: string; code?: string | number; message?: string };
    const msg = typeof e.message === "string" ? e.message : "";
    if (e.level === "client-authentication" || /authentication methods failed/i.test(msg)) {
      status = 401;
      message = "Authentication failed. Check the username, password or key.";
    } else if (e.code === 2 || /no such file/i.test(msg)) {
      status = 404;
      message = "No such file or directory on the remote host.";
    } else if (e.code === 3 || /permission denied/i.test(msg)) {
      status = 403;
      message = "Permission denied on the remote host.";
    } else if (e.code === "ECONNREFUSED") {
      status = 502;
      message = "Connection refused. Is SSH running on that host and port?";
    } else if (e.code === "ETIMEDOUT" || e.code === "ECONNRESET" || /timed out/i.test(msg)) {
      status = 504;
      message = "Connection to the SSH host timed out.";
    } else if (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN") {
      status = 400;
      message = "Could not resolve that hostname.";
    } else if (/cannot parse privatekey|invalid.*key|unsupported key/i.test(msg)) {
      status = 400;
      message = "Could not parse the private key. Paste an OpenSSH/PEM private key.";
    } else if (msg && msg.length <= 200 && !/password|privateKey|passphrase/i.test(msg)) {
      // ssh2/SFTP messages are operational (e.g. "Channel open failure");
      // they do not contain credentials. Still cap and screen them.
      status = 502;
      message = msg;
    }
  }
  return Response.json({ ok: false, error: message }, { status });
}

/* ------------------------------------------------------------------ */
/* Session validation + SSRF guard                                     */
/* ------------------------------------------------------------------ */

function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 127) return true; // loopback /8
    if (a === 0) return true; // "this host" /8
    if (a === 169 && b === 254) return true; // link-local incl. 169.254.169.254 metadata
    if (ip === "100.100.100.200") return true; // Alibaba Cloud metadata
    if (ip === "192.0.0.192") return true; // Oracle Cloud metadata (legacy)
    return false;
  }
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (/^fe[89ab]/.test(lower)) return true; // fe80::/10 link-local
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedIp(mapped[1]);
    const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isBlockedIp(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    return false;
  }
  return true; // not an IP at all -> refuse
}

function isBlockedHostname(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "metadata" ||
    h.startsWith("metadata.") || // metadata.google.internal etc.
    h === "instance-data" ||
    h.startsWith("instance-data.")
  );
}

export function validateSession(raw: unknown): SessionInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "Missing session. Connect first.");
  }
  const s = raw as Record<string, unknown>;

  const host = typeof s.host === "string" ? s.host.trim().replace(/^\[(.*)\]$/, "$1") : "";
  if (!host || host.length > 253 || /[\s/@\\]/.test(host)) {
    throw new ApiError(400, "Enter a valid hostname or IP address.");
  }
  if (!isIP(host) && !/^[A-Za-z0-9._-]+$/.test(host)) {
    throw new ApiError(400, "Enter a valid hostname or IP address.");
  }
  if (isBlockedHostname(host) || (isIP(host) !== 0 && isBlockedIp(host))) {
    throw new ApiError(403, "That host is not allowed.");
  }

  const port = s.port === undefined || s.port === null ? 22 : Number(s.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ApiError(400, "Port must be between 1 and 65535.");
  }

  const username = typeof s.username === "string" ? s.username.trim() : "";
  if (!username || username.length > 64 || !/^[A-Za-z0-9._@\\-]+$/.test(username)) {
    throw new ApiError(400, "Enter a valid username.");
  }

  const password = typeof s.password === "string" && s.password ? s.password : undefined;
  const privateKey =
    typeof s.privateKey === "string" && s.privateKey.trim() ? s.privateKey : undefined;
  const passphrase =
    typeof s.passphrase === "string" && s.passphrase ? s.passphrase : undefined;

  if (!password && !privateKey) {
    throw new ApiError(400, "Provide a password or a private key.");
  }
  if (password && password.length > 1024) throw new ApiError(400, "Password is too long.");
  if (passphrase && passphrase.length > 1024) {
    throw new ApiError(400, "Passphrase is too long.");
  }
  if (privateKey) {
    if (privateKey.length > 64 * 1024) throw new ApiError(400, "Private key is too large.");
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey)) {
      throw new ApiError(400, "Private key must be in OpenSSH or PEM format.");
    }
  }

  return { host, port, username, password, privateKey, passphrase };
}

/**
 * Resolve the host and return validated IP addresses to connect to.
 * Refuses if ANY resolved address is blocked (mixed answers are a classic
 * rebinding trick). Private RFC1918 addresses are intentionally allowed:
 * SSHing into your own LAN/VPC host is a legitimate use; only loopback,
 * link-local and cloud-metadata targets are SSRF bait here.
 */
async function resolveAllowedAddresses(host: string): Promise<string[]> {
  if (isIP(host)) return [host];
  let records: { address: string }[];
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new ApiError(400, "Could not resolve that hostname.");
  }
  if (!records.length) throw new ApiError(400, "Could not resolve that hostname.");
  for (const r of records) {
    if (isBlockedIp(r.address)) throw new ApiError(403, "That host is not allowed.");
  }
  return [...new Set(records.map((r) => r.address))].slice(0, 4);
}

/* ------------------------------------------------------------------ */
/* SSH connection                                                      */
/* ------------------------------------------------------------------ */

export interface SshConnection {
  client: Client;
  /** OpenSSH-style host key fingerprint: "SHA256:<base64, no padding>". */
  fingerprint: string;
}

function connectOnce(session: SessionInput, address: string): Promise<SshConnection> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let fingerprint = "";
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        client.end();
      } catch {
        /* already closed */
      }
      reject(err);
    };

    client.on("ready", () => {
      if (settled) return;
      settled = true;
      resolve({ client, fingerprint });
    });
    client.on("error", fail);
    client.on("timeout", () =>
      fail(Object.assign(new Error("Connection timed out"), { code: "ETIMEDOUT" })),
    );
    if (session.password) {
      // Many VPS images only offer keyboard-interactive password auth.
      client.on(
        "keyboard-interactive",
        (_name, _instructions, _lang, prompts, finish) => {
          finish(prompts.map(() => session.password as string));
        },
      );
    }

    client.connect({
      host: address, // validated IP, see resolveAllowedAddresses
      port: session.port,
      username: session.username,
      password: session.password,
      privateKey: session.privateKey,
      passphrase: session.passphrase,
      tryKeyboard: Boolean(session.password),
      readyTimeout: LIMITS.connectTimeoutMs,
      hostVerifier: (key: Buffer) => {
        fingerprint =
          "SHA256:" +
          createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
        return true; // fingerprint is surfaced to the user for verification
      },
    });
  });
}

export async function connectSsh(session: SessionInput): Promise<SshConnection> {
  const addresses = await resolveAllowedAddresses(session.host);
  let lastError: unknown;
  for (const address of addresses) {
    try {
      return await connectOnce(session, address);
    } catch (err) {
      lastError = err;
      // Never retry other addresses after an auth failure (lockout risk).
      if ((err as { level?: string })?.level === "client-authentication") throw err;
    }
  }
  throw lastError;
}

export function closeSsh(client: Client): void {
  try {
    client.end();
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* Command execution                                                   */
/* ------------------------------------------------------------------ */

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  truncated: boolean;
  timedOut: boolean;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Shell expression for a cwd that may be "~" or "~/sub/dir". */
export function cwdExpression(cwd: string): string {
  if (cwd === "~") return '"$HOME"';
  if (cwd.startsWith("~/")) return `"$HOME"/${shellQuote(cwd.slice(2))}`;
  return shellQuote(cwd);
}

export function execCommand(
  client: Client,
  command: string,
  timeoutMs: number = LIMITS.execTimeoutMs,
  capBytes: number = LIMITS.outputBytes,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    client.exec(command, { pty: false }, (err, stream) => {
      if (err) return reject(err);
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let total = 0;
      let truncated = false;
      let timedOut = false;
      let code: number | null = null;
      let done = false;

      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        let stderr = Buffer.concat(errChunks).toString("utf8");
        if (truncated) stderr += "\n[output truncated at 1 MB]";
        if (timedOut) stderr += `\n[command timed out after ${Math.round(timeoutMs / 1000)}s]`;
        resolve({
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr,
          code: timedOut ? 124 : code ?? -1,
          truncated,
          timedOut,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          stream.close();
        } catch {
          /* ignore */
        }
        // Give 'close' a moment; finish regardless so the route cannot hang.
        setTimeout(finish, 250).unref?.();
      }, timeoutMs);
      timer.unref?.();

      const onData = (chunks: Buffer[]) => (data: Buffer) => {
        if (truncated) return;
        total += data.length;
        if (total > capBytes) {
          const keep = data.length - (total - capBytes);
          if (keep > 0) chunks.push(data.subarray(0, keep));
          truncated = true;
          try {
            stream.close();
          } catch {
            /* ignore */
          }
          setTimeout(finish, 250).unref?.();
          return;
        }
        chunks.push(data);
      };

      stream.on("data", onData(outChunks));
      stream.stderr.on("data", onData(errChunks));
      stream.on("exit", (exitCode: number | null) => {
        code = typeof exitCode === "number" ? exitCode : null;
      });
      stream.on("close", finish);
      stream.on("error", finish);
    });
  });
}

/* ------------------------------------------------------------------ */
/* SFTP helpers                                                        */
/* ------------------------------------------------------------------ */

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Sftp = any;
export type RemoteStats = any;

export function openSftp(client: Client): Promise<Sftp> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
  });
}

function sftpCall<T>(fn: (cb: (err: Error | undefined, result: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    fn((err, result) => (err ? reject(err) : resolve(result)));
  });
}

export const sftpStat = (sftp: Sftp, path: string): Promise<RemoteStats> =>
  sftpCall((cb) => sftp.stat(path, cb));
export const sftpLstat = (sftp: Sftp, path: string): Promise<RemoteStats> =>
  sftpCall((cb) => sftp.lstat(path, cb));
export const sftpReaddir = (sftp: Sftp, path: string): Promise<any[]> =>
  sftpCall((cb) => sftp.readdir(path, cb));
export const sftpReadFile = (sftp: Sftp, path: string): Promise<Buffer> =>
  sftpCall((cb) => sftp.readFile(path, cb));
export const sftpWriteFile = (sftp: Sftp, path: string, data: Buffer): Promise<void> =>
  sftpCall((cb) => sftp.writeFile(path, data, cb));
export const sftpMkdir = (sftp: Sftp, path: string): Promise<void> =>
  sftpCall((cb) => sftp.mkdir(path, cb));
export const sftpRmdir = (sftp: Sftp, path: string): Promise<void> =>
  sftpCall((cb) => sftp.rmdir(path, cb));
export const sftpUnlink = (sftp: Sftp, path: string): Promise<void> =>
  sftpCall((cb) => sftp.unlink(path, cb));
export const sftpRename = (sftp: Sftp, from: string, to: string): Promise<void> =>
  sftpCall((cb) => sftp.rename(from, to, cb));
/** mode is the numeric permission bits (e.g. 0o755), already validated. */
export const sftpChmod = (sftp: Sftp, path: string, mode: number): Promise<void> =>
  sftpCall((cb) => sftp.chmod(path, mode, cb));
export const sftpRealpath = (sftp: Sftp, path: string): Promise<string> =>
  sftpCall((cb) => sftp.realpath(path, cb));

export async function remoteHome(sftp: Sftp): Promise<string> {
  try {
    const home = await sftpRealpath(sftp, ".");
    if (home && home.startsWith("/")) return home;
  } catch {
    /* fall through */
  }
  return "/";
}

/**
 * Turn a user-supplied path into an absolute remote path. "~" and relative
 * paths resolve against the login home directory. The authenticated user
 * owns this filesystem, so no chrooting is applied beyond that.
 */
export function resolveRemotePath(input: unknown, home: string, field = "path"): string {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw || raw.length > LIMITS.pathChars || raw.includes("\0")) {
    throw new ApiError(400, `Enter a valid ${field}.`);
  }
  let resolved: string;
  if (raw === "~") resolved = home;
  else if (raw.startsWith("~/")) resolved = posix.join(home, raw.slice(2));
  else if (raw.startsWith("/")) resolved = posix.normalize(raw);
  else resolved = posix.join(home, raw);
  return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
}

export function entryType(mode: number): "directory" | "file" | "symlink" | "other" {
  const kind = mode & 0o170000;
  if (kind === 0o040000) return "directory";
  if (kind === 0o100000) return "file";
  if (kind === 0o120000) return "symlink";
  return "other";
}

export function formatPermissions(mode: number): string {
  const typeChar =
    entryType(mode) === "directory"
      ? "d"
      : entryType(mode) === "symlink"
        ? "l"
        : entryType(mode) === "file"
          ? "-"
          : "?";
  const bits = "rwxrwxrwx";
  let out = typeChar;
  for (let i = 0; i < 9; i++) {
    out += mode & (1 << (8 - i)) ? bits[i] : "-";
  }
  return out;
}

export async function sftpMkdirp(sftp: Sftp, path: string): Promise<void> {
  const parts = path.split("/").filter(Boolean);
  let current = "";
  for (const part of parts) {
    current += `/${part}`;
    try {
      await sftpMkdir(sftp, current);
    } catch (err) {
      // Already there is fine, as long as it is a directory.
      const stats = await sftpStat(sftp, current).catch(() => null);
      if (!stats || entryType(stats.mode) !== "directory") throw err;
    }
  }
}

/**
 * Recursive delete over SFTP. Symlinks are unlinked, never followed.
 * Refuses the filesystem root and the login home directory itself.
 */
export async function sftpDeleteRecursive(
  sftp: Sftp,
  path: string,
  home: string,
): Promise<number> {
  if (path === "/" || path === home) {
    throw new ApiError(400, "Refusing to delete the root or home directory.");
  }
  let removed = 0;
  const walk = async (target: string, depth: number): Promise<void> => {
    if (depth > LIMITS.deleteDepth) {
      throw new ApiError(400, "Directory tree is too deep to delete safely.");
    }
    if (++removed > LIMITS.deleteEntries) {
      throw new ApiError(400, "Too many entries to delete in one request.");
    }
    const stats = await sftpLstat(sftp, target);
    if (entryType(stats.mode) !== "directory") {
      await sftpUnlink(sftp, target);
      return;
    }
    const entries = await sftpReaddir(sftp, target);
    for (const entry of entries) {
      if (entry.filename === "." || entry.filename === "..") continue;
      await walk(posix.join(target, entry.filename), depth + 1);
    }
    await sftpRmdir(sftp, target);
  };
  await walk(path, 0);
  return removed;
}
