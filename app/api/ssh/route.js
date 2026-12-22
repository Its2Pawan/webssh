import { NextResponse } from 'next/server';
import {
  validateCredentials,
  connectSsh,
  execCommand,
  openSftp,
  sftpCall,
  shellQuote,
  checkAccessToken,
} from '../../../lib/ssh';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_TEXT_BYTES = 1024 * 1024; // 1 MB editor limit
const MAX_FILE_BYTES = 4 * 1024 * 1024; // Vercel request body limit is ~4.5 MB

function json(data, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function cleanPath(value, fallback = '/') {
  const p = String(value || fallback).trim() || fallback;
  if (p.indexOf('\0') !== -1) throw new Error('Invalid path.');
  return p;
}

function joinPath(dir, name) {
  const base = dir.endsWith('/') ? dir.slice(0, -1) : dir;
  return base + '/' + name;
}

export async function POST(request) {
  let conn;
  try {
    const body = await request.json().catch(() => ({}));
    checkAccessToken(request, body);
    const action = String(body.action || '');
    const creds = validateCredentials(body);
    conn = await connectSsh(creds);

    if (action === 'test') {
      const r = await execCommand(conn, 'pwd; whoami; hostname; uname -srm');
      const lines = r.stdout.trim().split('\n');
      return json({
        ok: true,
        home: lines[0] || '/',
        user: lines[1] || creds.username,
        hostname: lines[2] || creds.host,
        system: lines[3] || '',
      });
    }

    if (action === 'exec') {
      const command = String(body.command || '').trim();
      if (!command) return json({ ok: true, output: '', cwd: cleanPath(body.cwd) });
      if (command.length > 8000) throw new Error('Command is too long.');
      const cwd = cleanPath(body.cwd);
      // Run inside the tracked directory, then report the new directory so
      // cd works even though each request is a fresh SSH connection.
      const wrapped =
        'cd ' + shellQuote(cwd) + ' 2>/dev/null || cd ~; ' +
        '{ ' + command + '\n} 2>&1; ' +
        'printf "\n__WEBSSH_CWD__%s" "$PWD"';
      const r = await execCommand(conn, wrapped);
      const marker = '__WEBSSH_CWD__';
      const idx = r.stdout.lastIndexOf(marker);
      let output = r.stdout;
      let newCwd = cwd;
      if (idx !== -1) {
        output = r.stdout.slice(0, idx).replace(/\n$/, '');
        newCwd = r.stdout.slice(idx + marker.length).trim() || cwd;
      }
      return json({ ok: true, output, cwd: newCwd, code: r.code });
    }

    const sftp = await openSftp(conn);

    if (action === 'list') {
      const path = cleanPath(body.path);
      const entries = await sftpCall(sftp, 'readdir', path);
      const files = entries
        .map((e) => ({
          name: e.filename,
          path: joinPath(path, e.filename),
          isDirectory: e.attrs.isDirectory(),
          size: e.attrs.size,
          modified: e.attrs.mtime ? e.attrs.mtime * 1000 : null,
          mode: e.attrs.mode,
        }))
        .sort((a, b) =>
          a.isDirectory === b.isDirectory
            ? a.name.localeCompare(b.name)
            : a.isDirectory ? -1 : 1
        );
      return json({ ok: true, path, files });
    }

    if (action === 'read') {
      const path = cleanPath(body.path);
      const stat = await sftpCall(sftp, 'stat', path);
      if (stat.isDirectory()) throw new Error('That is a directory, not a file.');
      if (stat.size > MAX_TEXT_BYTES) {
        throw new Error('File is larger than 1 MB. Download it instead of editing.');
      }
      const buf = await sftpCall(sftp, 'readFile', path);
      return json({ ok: true, path, content: buf.toString('utf8'), size: stat.size });
    }

    if (action === 'write') {
      const path = cleanPath(body.path);
      const content = String(body.content ?? '');
      if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) {
        throw new Error('Content is larger than 1 MB.');
      }
      await sftpCall(sftp, 'writeFile', path, Buffer.from(content, 'utf8'));
      return json({ ok: true, path });
    }

    if (action === 'mkdir') {
      const path = cleanPath(body.path);
      await sftpCall(sftp, 'mkdir', path);
      return json({ ok: true, path });
    }

    if (action === 'rename') {
      const from = cleanPath(body.from);
      const to = cleanPath(body.to);
      await sftpCall(sftp, 'rename', from, to);
      return json({ ok: true, from, to });
    }

    if (action === 'remove') {
      const path = cleanPath(body.path);
      if (path === '/' || path === '~') throw new Error('Refusing to delete the root directory.');
      // rm -rf handles non-empty directories, which plain SFTP rmdir cannot.
      const r = await execCommand(conn, 'rm -rf -- ' + shellQuote(path));
      if (r.code !== 0) throw new Error(r.stderr.trim() || 'Delete failed.');
      return json({ ok: true, path });
    }

    if (action === 'download') {
      const path = cleanPath(body.path);
      const stat = await sftpCall(sftp, 'stat', path);
      if (stat.isDirectory()) throw new Error('Download a file, not a directory.');
      if (stat.size > MAX_FILE_BYTES) throw new Error('File is larger than 4 MB.');
      const buf = await sftpCall(sftp, 'readFile', path);
      return json({
        ok: true,
        path,
        name: path.split('/').pop(),
        base64: buf.toString('base64'),
      });
    }

    if (action === 'upload') {
      const path = cleanPath(body.path);
      const buf = Buffer.from(String(body.base64 || ''), 'base64');
      if (buf.length > MAX_FILE_BYTES) throw new Error('File is larger than 4 MB.');
      await sftpCall(sftp, 'writeFile', path, buf);
      return json({ ok: true, path, size: buf.length });
    }

    return json({ ok: false, error: 'Unknown action: ' + action }, 400);
  } catch (err) {
    return json(
      { ok: false, error: String(err?.message || 'Something went wrong.') },
      err?.status || 400
    );
  } finally {
    try { conn?.end(); } catch {}
  }
}
