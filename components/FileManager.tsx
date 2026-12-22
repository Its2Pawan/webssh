'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SessionInput } from '../lib/types';

/**
 * FileManager — remote file browser/editor for a web-SSH session.
 *
 * Backend contract (POST /api/files, JSON body { session, action, path, ... }):
 *  - list     { path }                              -> { entries: Entry[] }
 *             entry.type: "directory" | "file" | "symlink" | "other"
 *  - read     { path }                              -> { content: string }
 *                                                       (contentBase64 also accepted)
 *  - write    { path, content }                     -> { ok: true }
 *  - upload   { path, contentBase64 }               -> { ok: true }
 *  - download { path }                              -> { contentBase64, filename }
 *  - mkdir    { path }                              -> { ok: true }
 *  - rename   { path, newPath, newName }            -> { ok: true }
 *  - delete   { path }                              -> { ok: true }
 *  - zip      { paths: string[], archiveName, path } -> { ok: true, path }
 *  - chmod    { path, mode: "755" }                 -> { ok: true }
 * Errors: non-2xx and/or { error: string }.
 */

type EntryType = 'dir' | 'file' | 'link' | 'other';

interface Entry {
  name: string;
  type: EntryType;
  size?: number;
  modified?: string | number;
  permissions?: string;
}

interface Props {
  session: SessionInput;
}

type SortKey = 'name' | 'size' | 'modified';
type SortDir = 'asc' | 'desc';

/** API sends "directory"|"file"|"symlink"|"other"; UI uses dir/file/link/other. */
function normalizeEntry(raw: any): Entry {
  const t = String(raw?.type ?? '').toLowerCase();
  const type: EntryType =
    t === 'directory' || t === 'dir' || t === 'folder' ? 'dir'
    : t === 'symlink' || t === 'link' ? 'link'
    : t === 'file' ? 'file'
    : 'other';
  const size = typeof raw?.size === 'number' ? raw.size
    : raw?.size != null && !Number.isNaN(Number(raw.size)) ? Number(raw.size) : undefined;
  const permissions = raw?.permissions != null ? String(raw.permissions)
    : raw?.mode != null ? String(raw.mode) : undefined;
  return { name: String(raw?.name ?? ''), type, size, modified: raw?.modified, permissions };
}

function joinPath(dir: string, name: string): string {
  if (!dir || dir === '/') return `/${name}`;
  return `${dir.replace(/\/+$/, '')}/${name}`;
}

function parentPath(p: string): string {
  const clean = p.replace(/\/+$/, '');
  if (!clean || clean === '/') return '/';
  const idx = clean.lastIndexOf('/');
  return idx <= 0 ? '/' : clean.slice(0, idx);
}

function humanSize(bytes?: number): string {
  if (bytes === undefined || bytes === null || Number.isNaN(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

function modifiedTime(modified?: string | number): number {
  if (modified === undefined || modified === null || modified === '') return 0;
  const t = typeof modified === 'number'
    ? (modified < 1e12 ? modified * 1000 : modified)
    : new Date(modified).getTime();
  return Number.isNaN(t) ? 0 : t;
}

function formatModified(modified?: string | number): string {
  if (modified === undefined || modified === null || modified === '') return '—';
  const d = new Date(modifiedTime(modified));
  if (Number.isNaN(d.getTime()) || d.getTime() === 0) return String(modified);
  return d.toLocaleString();
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
};

function imageMime(name: string): string | null {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return IMAGE_MIME[ext] ?? null;
}

/** Best-effort octal from a permissions string like "755" or "rwxr-xr-x". */
function octalFromPermissions(perms?: string): string {
  if (!perms) return '';
  const trimmed = perms.trim();
  if (/^[0-7]{3,4}$/.test(trimmed)) return trimmed;
  const rwx = trimmed.replace(/^[-dlbcps]/, '');
  if (/^[rwx-]{9}$/.test(rwx)) {
    let out = '';
    for (let i = 0; i < 9; i += 3) {
      out += String((rwx[i] === 'r' ? 4 : 0) + (rwx[i + 1] === 'w' ? 2 : 0) + (rwx[i + 2] === 'x' ? 1 : 0));
    }
    return out;
  }
  return '';
}

const styles: Record<string, React.CSSProperties> = {
  root: {
    display: 'flex', flexDirection: 'column', gap: 10, height: '100%',
    minHeight: 320, padding: 12, boxSizing: 'border-box',
    background: '#0b0f14', color: '#e6edf3',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: 13,
  },
  toolbar: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' },
  btn: {
    background: '#161b22', color: '#e6edf3', border: '1px solid #30363d',
    borderRadius: 6, padding: '8px 12px', minHeight: 38, cursor: 'pointer', fontSize: 13,
    fontFamily: 'inherit',
  },
  btnPrimary: {
    background: '#1f6feb', color: '#fff', border: '1px solid #1f6feb',
    borderRadius: 6, padding: '8px 14px', minHeight: 38, cursor: 'pointer', fontSize: 13,
    fontFamily: 'inherit',
  },
  btnDanger: {
    background: '#b62324', color: '#fff', border: '1px solid #b62324',
    borderRadius: 6, padding: '8px 14px', minHeight: 38, cursor: 'pointer', fontSize: 13,
    fontFamily: 'inherit',
  },
  btnSmall: {
    background: 'transparent', color: '#58a6ff', border: 'none',
    padding: '8px 8px', minHeight: 38, cursor: 'pointer', fontSize: 12,
    fontFamily: 'inherit', whiteSpace: 'nowrap',
  },
  input: {
    background: '#0d1117', color: '#e6edf3', border: '1px solid #30363d',
    borderRadius: 6, padding: '8px 10px', minHeight: 38, boxSizing: 'border-box',
    fontSize: 13, minWidth: 0, fontFamily: 'inherit',
  },
  select: {
    background: '#161b22', color: '#e6edf3', border: '1px solid #30363d',
    borderRadius: 6, padding: '8px 8px', minHeight: 38, fontSize: 13, fontFamily: 'inherit',
  },
  crumbs: { display: 'flex', flexWrap: 'wrap', gap: 2, alignItems: 'center' },
  crumb: {
    background: 'transparent', color: '#58a6ff', border: 'none',
    padding: '8px 6px', minHeight: 38, cursor: 'pointer', fontSize: 13, fontFamily: 'inherit',
  },
  error: {
    background: '#3d1417', border: '1px solid #b62324', color: '#ffb4ae',
    borderRadius: 6, padding: '8px 10px', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
  },
  notice: {
    background: '#0f2d1a', border: '1px solid #238636', color: '#aff5b4',
    borderRadius: 6, padding: '8px 10px', wordBreak: 'break-word',
  },
  bulkBar: {
    display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center',
    background: '#161b22', border: '1px solid #30363d', borderRadius: 8, padding: '6px 10px',
  },
  tableWrap: { flex: 1, overflow: 'auto', border: '1px solid #21262d', borderRadius: 8 },
  table: { width: '100%', borderCollapse: 'collapse' },
  th: {
    textAlign: 'left', padding: '4px 10px', color: '#8b949e', fontWeight: 600,
    borderBottom: '1px solid #21262d', position: 'sticky', top: 0, background: '#0d1117',
    whiteSpace: 'nowrap',
  },
  thBtn: {
    background: 'transparent', border: 'none', color: '#8b949e', fontWeight: 600,
    padding: '8px 2px', minHeight: 38, cursor: 'pointer', fontSize: 13, fontFamily: 'inherit',
    whiteSpace: 'nowrap',
  },
  td: { padding: '4px 10px', borderBottom: '1px solid #161b22', verticalAlign: 'middle' },
  nameBtn: {
    background: 'transparent', border: 'none', color: '#e6edf3', cursor: 'pointer',
    padding: '8px 2px', minHeight: 38, fontSize: 13, fontFamily: 'inherit',
    textAlign: 'left', wordBreak: 'break-all',
  },
  checkbox: { width: 20, height: 20, cursor: 'pointer', accentColor: '#1f6feb', margin: 0 },
  checkLabel: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    padding: 8, minWidth: 38, minHeight: 38, boxSizing: 'border-box', cursor: 'pointer',
  },
  muted: { color: '#8b949e' },
  overlay: {
    position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.65)', zIndex: 50,
    display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
    boxSizing: 'border-box',
  },
  modal: {
    background: '#0d1117', border: '1px solid #30363d', borderRadius: 10,
    width: 'min(920px, 100%)', maxHeight: '92vh', display: 'flex',
    flexDirection: 'column', gap: 10, padding: 14, boxSizing: 'border-box',
    color: '#e6edf3', overflow: 'auto',
  },
  editor: {
    flex: 1, minHeight: 320, width: '100%', boxSizing: 'border-box',
    background: '#010409', color: '#e6edf3', border: '1px solid #30363d',
    borderRadius: 6, padding: 10, fontFamily: 'inherit', fontSize: 13,
    lineHeight: 1.5, resize: 'vertical', whiteSpace: 'pre',
  },
};

export default function FileManager({ session }: Props) {
  const [cwd, setCwd] = useState('/');
  const [pathInput, setPathInput] = useState('/');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ entry: Entry; value: string } | null>(null);
  const [deleting, setDeleting] = useState<Entry | null>(null);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [zipping, setZipping] = useState<{ names: string[]; archiveName: string } | null>(null);
  const [chmodding, setChmodding] = useState<{ names: string[]; mode: string } | null>(null);
  const [preview, setPreview] = useState<{ name: string; url: string } | null>(null);

  const [editor, setEditor] = useState<{ path: string; content: string; dirty: boolean } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const previewUrlRef = useRef<string | null>(null);

  const api = useCallback(
    async (action: string, payload: Record<string, unknown> = {}): Promise<any> => {
      const res = await fetch('/api/files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session, action, ...payload }),
      });
      let data: any = null;
      const text = await res.text();
      if (text) {
        try { data = JSON.parse(text); } catch { data = { error: text }; }
      }
      if (!res.ok || data?.error) {
        throw new Error(data?.error || `Request failed (${res.status})`);
      }
      return data ?? {};
    },
    [session],
  );

  const load = useCallback(
    async (path: string) => {
      setLoading(true);
      setError(null);
      try {
        const data = await api('list', { path });
        const rawList: any[] = Array.isArray(data) ? data : (data.entries ?? data.files ?? []);
        setEntries(rawList.map(normalizeEntry).filter((e) => e.name));
        setCwd(path);
        setPathInput(path);
        setSelected(new Set());
        setSearch('');
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    load('/');
    // Only on mount / session change; load() identity follows session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  // Revoke preview blob URL on unmount.
  useEffect(() => () => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
  }, []);

  const run = async (label: string, fn: () => Promise<void>, success?: string) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (success) setNotice(success);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : [...entries];
    const dirMul = sortDir === 'asc' ? 1 : -1;
    filtered.sort((a, b) => {
      const rank = (e: Entry) => (e.type === 'dir' ? 0 : e.type === 'link' ? 1 : 2);
      const byType = rank(a) - rank(b);
      if (byType !== 0) return byType;
      let cmp = 0;
      if (sortKey === 'name') cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      else if (sortKey === 'size') cmp = (a.size ?? -1) - (b.size ?? -1);
      else cmp = modifiedTime(a.modified) - modifiedTime(b.modified);
      return cmp * dirMul || a.name.localeCompare(b.name);
    });
    return filtered;
  }, [entries, search, sortKey, sortDir]);

  const selectedVisible = visible.filter((e) => selected.has(e.name));
  const allVisibleSelected = visible.length > 0 && selectedVisible.length === visible.length;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = selectedVisible.length > 0 && !allVisibleSelected;
    }
  }, [selectedVisible.length, allVisibleSelected]);

  const toggleSelect = (name: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(name); else next.delete(name);
      return next;
    });
  };

  const toggleSelectAll = (checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      visible.forEach((e) => { if (checked) next.add(e.name); else next.delete(e.name); });
      return next;
    });
  };

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(key); setSortDir('asc'); }
  };

  const sortArrow = (key: SortKey) => (sortKey === key ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '');

  const openEntry = (entry: Entry) => {
    const full = joinPath(cwd, entry.name);
    if (entry.type === 'dir') {
      load(full);
    } else if (entry.type === 'file' && imageMime(entry.name)) {
      previewImage(entry);
    } else {
      // Files (and links, which may point to files) open in the editor;
      // if the target is actually a directory the API error is shown.
      run(`Opening ${entry.name}…`, async () => {
        const data = await api('read', { path: full });
        let content = '';
        if (data.encoding === 'base64' && typeof data.content === 'string') {
          content = new TextDecoder().decode(base64ToBytes(data.content));
        } else if (typeof data.content === 'string') content = data.content;
        else if (typeof data.contentBase64 === 'string') {
          content = new TextDecoder().decode(base64ToBytes(data.contentBase64));
        }
        setEditor({ path: full, content, dirty: false });
      });
    }
  };

  const saveEditor = () => {
    if (!editor) return;
    run('Saving…', async () => {
      await api('write', { path: editor.path, content: editor.content });
      setEditor({ ...editor, dirty: false });
      await load(cwd);
    }, `Saved ${editor.path}`);
  };

  const fetchBytes = async (entry: Entry): Promise<{ bytes: Uint8Array; filename: string }> => {
    const data = await api('download', { path: joinPath(cwd, entry.name) });
    const b64 = data.contentBase64 ?? data.base64;
    if (typeof b64 !== 'string') throw new Error('Server did not return file content.');
    return { bytes: base64ToBytes(b64), filename: data.filename || entry.name };
  };

  const download = (entry: Entry) => {
    run(`Downloading ${entry.name}…`, async () => {
      const { bytes, filename } = await fetchBytes(entry);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, `Downloaded ${entry.name}`);
  };

  const previewImage = (entry: Entry) => {
    const mime = imageMime(entry.name);
    if (!mime) return;
    run(`Loading preview ${entry.name}…`, async () => {
      const { bytes } = await fetchBytes(entry);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mime });
      const url = URL.createObjectURL(blob);
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = url;
      setPreview({ name: entry.name, url });
    });
  };

  const closePreview = () => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = null;
    setPreview(null);
  };

  const onUploadFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const selectedFiles = Array.from(files);
    run(`Uploading ${selectedFiles.length} file(s)…`, async () => {
      for (const file of selectedFiles) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await api('upload', {
          path: joinPath(cwd, file.name),
          contentBase64: bytesToBase64(bytes),
        });
      }
      await load(cwd);
    }, `Uploaded ${selectedFiles.map((f) => f.name).join(', ')}`);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const submitMkdir = () => {
    const name = (newFolder ?? '').trim();
    if (!name) return;
    if (name.includes('/')) {
      setError('Folder name must not contain "/".');
      return;
    }
    run('Creating folder…', async () => {
      await api('mkdir', { path: joinPath(cwd, name) });
      setNewFolder(null);
      await load(cwd);
    }, `Created folder ${name}`);
  };

  const submitRename = () => {
    if (!renaming) return;
    const newName = renaming.value.trim();
    if (!newName || newName === renaming.entry.name) {
      setRenaming(null);
      return;
    }
    if (newName.includes('/')) {
      setError('New name must not contain "/".');
      return;
    }
    const oldPath = joinPath(cwd, renaming.entry.name);
    const newPath = joinPath(cwd, newName);
    run('Renaming…', async () => {
      await api('rename', { path: oldPath, newPath, newName });
      setRenaming(null);
      await load(cwd);
    }, `Renamed to ${newName}`);
  };

  const submitDelete = () => {
    if (!deleting) return;
    const target = deleting;
    run('Deleting…', async () => {
      await api('delete', { path: joinPath(cwd, target.name) });
      setDeleting(null);
      await load(cwd);
    }, `Deleted ${target.name}`);
  };

  /** Loop an action over names, collecting per-item failures instead of stopping. */
  const runBulk = async (
    label: string,
    names: string[],
    action: (name: string) => Promise<unknown>,
    doneVerb: string,
  ) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    const failures: string[] = [];
    let okCount = 0;
    for (const name of names) {
      try {
        await action(name);
        okCount += 1;
      } catch (e) {
        failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    setBusy(null);
    await load(cwd);
    if (okCount > 0) setNotice(`${doneVerb} ${okCount} of ${names.length} item(s).`);
    if (failures.length > 0) setError(`Failed:\n${failures.join('\n')}`);
  };

  const submitBulkDelete = () => {
    const names = [...selected];
    setBulkDeleting(false);
    if (names.length === 0) return;
    runBulk(`Deleting ${names.length} item(s)…`, names,
      (name) => api('delete', { path: joinPath(cwd, name) }), 'Deleted');
  };

  const openZip = (names: string[]) => {
    if (names.length === 0) return;
    const base = names.length === 1
      ? names[0].replace(/\.[^.]+$/, '') || names[0]
      : (cwd === '/' ? 'archive' : cwd.split('/').filter(Boolean).pop() || 'archive');
    setZipping({ names, archiveName: `${base}.zip` });
  };

  const submitZip = () => {
    if (!zipping) return;
    let archiveName = zipping.archiveName.trim();
    if (!archiveName || archiveName.includes('/')) {
      setError('Archive name must be a plain file name (no "/").');
      return;
    }
    if (!/\.zip$/i.test(archiveName)) archiveName = `${archiveName}.zip`;
    const { names } = zipping;
    run(`Zipping ${names.length} item(s)…`, async () => {
      const data = await api('zip', {
        paths: names.map((n) => joinPath(cwd, n)),
        archiveName,
        path: cwd,
      });
      setZipping(null);
      setSelected(new Set());
      await load(cwd);
      setNotice(`Created ${typeof data?.path === 'string' ? data.path : joinPath(cwd, archiveName)}`);
    });
  };

  const openChmod = (names: string[]) => {
    if (names.length === 0) return;
    const first = entries.find((e) => e.name === names[0]);
    setChmodding({ names, mode: octalFromPermissions(first?.permissions) || '755' });
  };

  const submitChmod = () => {
    if (!chmodding) return;
    const mode = chmodding.mode.trim();
    if (!/^[0-7]{3,4}$/.test(mode)) {
      setError('Mode must be octal, e.g. 755, 644 or 0755 (digits 0-7 only).');
      return;
    }
    const { names } = chmodding;
    setChmodding(null);
    runBulk(`chmod ${mode} on ${names.length} item(s)…`, names,
      (name) => api('chmod', { path: joinPath(cwd, name), mode }), `chmod ${mode} applied to`);
  };

  const crumbs = cwd === '/' ? [] : cwd.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  const disabled = loading || busy !== null;

  const sortHeader = (key: SortKey, label: string) => (
    <th
      style={styles.th}
      aria-sort={sortKey === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : undefined}
    >
      <button
        type="button"
        style={{ ...styles.thBtn, color: sortKey === key ? '#58a6ff' : '#8b949e' }}
        onClick={() => toggleSort(key)}
        title={`Sort by ${label.toLowerCase()} (click again to reverse)`}
      >
        {label}{sortArrow(key)}
      </button>
    </th>
  );

  return (
    <div style={styles.root}>
      {/* Breadcrumb */}
      <div style={styles.crumbs} aria-label="Breadcrumb">
        <button type="button" style={styles.crumb} disabled={disabled} onClick={() => load('/')}>
          /
        </button>
        {crumbs.map((part, i) => {
          const target = `/${crumbs.slice(0, i + 1).join('/')}`;
          return (
            <span key={target} style={{ display: 'inline-flex', alignItems: 'center' }}>
              <span style={styles.muted}>/</span>
              <button
                type="button"
                style={styles.crumb}
                disabled={disabled}
                onClick={() => load(target)}
              >
                {part}
              </button>
            </span>
          );
        })}
      </div>

      {/* Toolbar */}
      <div style={styles.toolbar}>
        <button
          type="button"
          style={styles.btn}
          disabled={disabled || cwd === '/'}
          onClick={() => load(parentPath(cwd))}
          title="Go to parent directory"
        >
          ↑ Up
        </button>
        <button
          type="button"
          style={styles.btn}
          disabled={disabled}
          onClick={() => load(cwd)}
          title="Refresh listing"
        >
          ↻ Refresh
        </button>
        <form
          style={{ display: 'flex', gap: 6, flex: 1, minWidth: 180 }}
          onSubmit={(e) => {
            e.preventDefault();
            const target = pathInput.trim() || '/';
            load(target.startsWith('/') ? target : joinPath(cwd, target));
          }}
        >
          <input
            style={{ ...styles.input, flex: 1 }}
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder="/path/to/directory"
            aria-label="Path"
            spellCheck={false}
          />
          <button type="submit" style={styles.btn} disabled={disabled}>
            Go
          </button>
        </form>
        <button
          type="button"
          style={styles.btn}
          disabled={disabled}
          onClick={() => setNewFolder('')}
        >
          + New folder
        </button>
        <button
          type="button"
          style={styles.btn}
          disabled={disabled}
          onClick={() => fileInputRef.current?.click()}
        >
          ⬆ Upload
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => onUploadFiles(e.target.files)}
        />
      </div>

      {/* Search + sort */}
      <div style={styles.toolbar}>
        <input
          style={{ ...styles.input, flex: 1, minWidth: 160 }}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="🔎 Filter by name…"
          aria-label="Filter files by name"
          spellCheck={false}
        />
        {search && (
          <button type="button" style={styles.btn} onClick={() => setSearch('')} aria-label="Clear filter">
            ✕
          </button>
        )}
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span style={styles.muted}>Sort</span>
          <select
            style={styles.select}
            value={`${sortKey}:${sortDir}`}
            aria-label="Sort order"
            onChange={(e) => {
              const [k, d] = e.target.value.split(':');
              setSortKey(k as SortKey);
              setSortDir(d as SortDir);
            }}
          >
            <option value="name:asc">Name ↑</option>
            <option value="name:desc">Name ↓</option>
            <option value="size:asc">Size ↑</option>
            <option value="size:desc">Size ↓</option>
            <option value="modified:asc">Modified ↑</option>
            <option value="modified:desc">Modified ↓</option>
          </select>
        </label>
      </div>

      {/* Bulk actions */}
      {selected.size > 0 && (
        <div style={styles.bulkBar} aria-live="polite">
          <strong>{selected.size} selected</strong>
          <button type="button" style={styles.btn} disabled={disabled} onClick={() => openZip([...selected])}>
            🗜 Zip
          </button>
          <button type="button" style={styles.btn} disabled={disabled} onClick={() => openChmod([...selected])}>
            chmod
          </button>
          <button
            type="button"
            style={styles.btnDanger}
            disabled={disabled}
            onClick={() => setBulkDeleting(true)}
          >
            Delete
          </button>
          <button type="button" style={styles.btn} disabled={disabled} onClick={() => setSelected(new Set())}>
            Clear
          </button>
        </div>
      )}

      {/* Inline new-folder prompt */}
      {newFolder !== null && (
        <form
          style={styles.toolbar}
          onSubmit={(e) => {
            e.preventDefault();
            submitMkdir();
          }}
        >
          <span style={styles.muted}>New folder in {cwd}:</span>
          <input
            style={{ ...styles.input, flex: 1, minWidth: 140 }}
            value={newFolder}
            autoFocus
            onChange={(e) => setNewFolder(e.target.value)}
            placeholder="folder-name"
            aria-label="New folder name"
            spellCheck={false}
          />
          <button type="submit" style={styles.btnPrimary} disabled={disabled || !newFolder.trim()}>
            Create
          </button>
          <button type="button" style={styles.btn} disabled={disabled} onClick={() => setNewFolder(null)}>
            Cancel
          </button>
        </form>
      )}

      {error && (
        <div style={styles.error} role="alert">
          {error}
          <button
            type="button"
            style={{ ...styles.btnSmall, color: '#ffb4ae', float: 'right' }}
            onClick={() => setError(null)}
          >
            ✕
          </button>
        </div>
      )}
      {notice && !error && <div style={styles.notice}>{notice}</div>}
      {(loading || busy) && (
        <div style={styles.muted} aria-live="polite">
          {busy ?? 'Loading…'}
        </div>
      )}

      {/* Listing */}
      <div style={styles.tableWrap}>
        <table style={styles.table}>
          <thead>
            <tr>
              <th style={{ ...styles.th, width: 38, padding: '4px 2px' }}>
                <label style={styles.checkLabel} title="Select all shown">
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    style={styles.checkbox}
                    checked={allVisibleSelected}
                    disabled={disabled || visible.length === 0}
                    onChange={(e) => toggleSelectAll(e.target.checked)}
                    aria-label="Select all shown items"
                  />
                </label>
              </th>
              {sortHeader('name', 'Name')}
              {sortHeader('size', 'Size')}
              {sortHeader('modified', 'Modified')}
              <th style={styles.th}>Permissions</th>
              <th style={styles.th}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((entry) => (
              <tr
                key={`${entry.type}:${entry.name}`}
                style={selected.has(entry.name) ? { background: '#12233d' } : undefined}
              >
                <td style={{ ...styles.td, padding: '4px 2px' }}>
                  <label style={styles.checkLabel}>
                    <input
                      type="checkbox"
                      style={styles.checkbox}
                      checked={selected.has(entry.name)}
                      disabled={disabled}
                      onChange={(e) => toggleSelect(entry.name, e.target.checked)}
                      aria-label={`Select ${entry.name}`}
                    />
                  </label>
                </td>
                <td style={styles.td}>
                  {renaming?.entry.name === entry.name ? (
                    <form
                      style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}
                      onSubmit={(e) => {
                        e.preventDefault();
                        submitRename();
                      }}
                    >
                      <input
                        style={{ ...styles.input, flex: 1, minWidth: 120 }}
                        value={renaming.value}
                        autoFocus
                        onChange={(e) => setRenaming({ entry, value: e.target.value })}
                        aria-label={`Rename ${entry.name}`}
                        spellCheck={false}
                      />
                      <button type="submit" style={styles.btnPrimary} disabled={disabled}>
                        Rename
                      </button>
                      <button
                        type="button"
                        style={styles.btn}
                        disabled={disabled}
                        onClick={() => setRenaming(null)}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      style={styles.nameBtn}
                      disabled={disabled}
                      onClick={() => openEntry(entry)}
                      title={
                        entry.type === 'dir' ? `Open ${entry.name}`
                        : imageMime(entry.name) ? `Preview ${entry.name}`
                        : `Edit ${entry.name}`
                      }
                    >
                      {entry.type === 'dir' ? '📁 '
                        : entry.type === 'link' ? '🔗 '
                        : imageMime(entry.name) ? '🖼 '
                        : entry.type === 'other' ? '❔ ' : '📄 '}
                      {entry.name}
                      {entry.type === 'dir' ? '/' : ''}
                    </button>
                  )}
                </td>
                <td style={{ ...styles.td, ...styles.muted, whiteSpace: 'nowrap' }}>
                  {entry.type === 'dir' ? '—' : humanSize(entry.size)}
                </td>
                <td style={{ ...styles.td, ...styles.muted, whiteSpace: 'nowrap' }}>
                  {formatModified(entry.modified)}
                </td>
                <td style={{ ...styles.td, ...styles.muted, whiteSpace: 'nowrap' }}>
                  {entry.permissions ?? '—'}
                </td>
                <td style={{ ...styles.td, whiteSpace: 'nowrap' }}>
                  {entry.type !== 'dir' && (
                    <>
                      {imageMime(entry.name) && (
                        <button
                          type="button"
                          style={styles.btnSmall}
                          disabled={disabled}
                          onClick={() => previewImage(entry)}
                        >
                          Preview
                        </button>
                      )}
                      <button
                        type="button"
                        style={styles.btnSmall}
                        disabled={disabled}
                        onClick={() => run(`Opening ${entry.name}…`, async () => {
                          const data = await api('read', { path: joinPath(cwd, entry.name) });
                          let content = '';
                          if (data.encoding === 'base64' && typeof data.content === 'string') {
                            content = new TextDecoder().decode(base64ToBytes(data.content));
                          } else if (typeof data.content === 'string') content = data.content;
                          else if (typeof data.contentBase64 === 'string') {
                            content = new TextDecoder().decode(base64ToBytes(data.contentBase64));
                          }
                          setEditor({ path: joinPath(cwd, entry.name), content, dirty: false });
                        })}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        style={styles.btnSmall}
                        disabled={disabled}
                        onClick={() => download(entry)}
                      >
                        Download
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    style={styles.btnSmall}
                    disabled={disabled}
                    onClick={() => openZip([entry.name])}
                  >
                    Zip
                  </button>
                  <button
                    type="button"
                    style={styles.btnSmall}
                    disabled={disabled}
                    onClick={() => openChmod([entry.name])}
                  >
                    chmod
                  </button>
                  <button
                    type="button"
                    style={styles.btnSmall}
                    disabled={disabled}
                    onClick={() => setRenaming({ entry, value: entry.name })}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    style={{ ...styles.btnSmall, color: '#ff7b72' }}
                    disabled={disabled}
                    onClick={() => setDeleting(entry)}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
            {!loading && visible.length === 0 && (
              <tr>
                <td style={{ ...styles.td, ...styles.muted }} colSpan={6}>
                  {error ? 'Could not list this directory.'
                    : entries.length > 0 ? `No items match “${search.trim()}”.`
                    : 'This directory is empty.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div style={styles.muted}>
        {search.trim()
          ? `${visible.length} of ${entries.length} items shown`
          : `${entries.length} item${entries.length === 1 ? '' : 's'}`}
        {selected.size > 0 ? ` • ${selected.size} selected` : ''} in {cwd}
      </div>

      {/* Single delete confirmation */}
      {deleting && (
        <div style={styles.overlay} role="dialog" aria-modal="true" aria-label="Confirm delete">
          <div style={{ ...styles.modal, width: 'min(440px, 100%)' }}>
            <strong>Delete {deleting.type === 'dir' ? 'folder' : 'file'}?</strong>
            <div style={{ wordBreak: 'break-all' }}>
              {joinPath(cwd, deleting.name)}
              {deleting.type === 'dir' ? ' and everything inside it' : ''} will be permanently
              deleted from the remote host.
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button type="button" style={styles.btn} disabled={disabled} onClick={() => setDeleting(null)}>
                Cancel
              </button>
              <button type="button" style={styles.btnDanger} disabled={disabled} onClick={submitDelete}>
                {busy ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk delete confirmation */}
      {bulkDeleting && (
        <div style={styles.overlay} role="dialog" aria-modal="true" aria-label="Confirm bulk delete">
          <div style={{ ...styles.modal, width: 'min(480px, 100%)' }}>
            <strong>Delete {selected.size} item(s)?</strong>
            <div style={{ maxHeight: 220, overflow: 'auto', wordBreak: 'break-all' }}>
              {[...selected].map((name) => (
                <div key={name}>{joinPath(cwd, name)}</div>
              ))}
            </div>
            <div>Folders are deleted with everything inside them. This cannot be undone.</div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button type="button" style={styles.btn} disabled={disabled} onClick={() => setBulkDeleting(false)}>
                Cancel
              </button>
              <button type="button" style={styles.btnDanger} disabled={disabled} onClick={submitBulkDelete}>
                Delete {selected.size} item(s)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Zip prompt (single + bulk) */}
      {zipping && (
        <div style={styles.overlay} role="dialog" aria-modal="true" aria-label="Create zip archive">
          <form
            style={{ ...styles.modal, width: 'min(480px, 100%)' }}
            onSubmit={(e) => { e.preventDefault(); submitZip(); }}
          >
            <strong>Zip {zipping.names.length} item(s) in {cwd}</strong>
            <div style={{ maxHeight: 160, overflow: 'auto', wordBreak: 'break-all' }}>
              {zipping.names.map((name) => <div key={name}>{name}</div>)}
            </div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={styles.muted}>Archive name</span>
              <input
                style={styles.input}
                value={zipping.archiveName}
                autoFocus
                onChange={(e) => setZipping({ ...zipping, archiveName: e.target.value })}
                placeholder="archive.zip"
                aria-label="Archive name"
                spellCheck={false}
              />
            </label>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button type="button" style={styles.btn} disabled={disabled} onClick={() => setZipping(null)}>
                Cancel
              </button>
              <button type="submit" style={styles.btnPrimary} disabled={disabled || !zipping.archiveName.trim()}>
                {busy ? 'Zipping…' : 'Create zip'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* chmod prompt (single + bulk) */}
      {chmodding && (
        <div style={styles.overlay} role="dialog" aria-modal="true" aria-label="Change permissions">
          <form
            style={{ ...styles.modal, width: 'min(480px, 100%)' }}
            onSubmit={(e) => { e.preventDefault(); submitChmod(); }}
          >
            <strong>chmod {chmodding.names.length} item(s)</strong>
            <div style={{ maxHeight: 160, overflow: 'auto', wordBreak: 'break-all' }}>
              {chmodding.names.map((name) => <div key={name}>{joinPath(cwd, name)}</div>)}
            </div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={styles.muted}>Octal mode (e.g. 755 = rwxr-xr-x, 644 = rw-r--r--)</span>
              <input
                style={styles.input}
                value={chmodding.mode}
                autoFocus
                inputMode="numeric"
                pattern="[0-7]{3,4}"
                maxLength={4}
                onChange={(e) => setChmodding({ ...chmodding, mode: e.target.value.replace(/[^0-7]/g, '') })}
                placeholder="755"
                aria-label="Octal mode"
                spellCheck={false}
              />
            </label>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {['755', '644', '700', '600', '777'].map((m) => (
                <button
                  key={m}
                  type="button"
                  style={{ ...styles.btn, ...(chmodding.mode === m ? { borderColor: '#58a6ff', color: '#58a6ff' } : {}) }}
                  disabled={disabled}
                  onClick={() => setChmodding({ ...chmodding, mode: m })}
                >
                  {m}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button type="button" style={styles.btn} disabled={disabled} onClick={() => setChmodding(null)}>
                Cancel
              </button>
              <button
                type="submit"
                style={styles.btnPrimary}
                disabled={disabled || !/^[0-7]{3,4}$/.test(chmodding.mode)}
              >
                Apply chmod
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Image preview */}
      {preview && (
        <div
          style={styles.overlay}
          role="dialog"
          aria-modal="true"
          aria-label={`Preview ${preview.name}`}
          onClick={closePreview}
        >
          <div style={{ ...styles.modal, width: 'min(960px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <strong style={{ flex: 1, minWidth: 0, wordBreak: 'break-all' }}>🖼 {preview.name}</strong>
              <a
                href={preview.url}
                download={preview.name}
                style={{ ...styles.btn, textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}
              >
                Download
              </a>
              <button type="button" style={styles.btn} onClick={closePreview}>
                Close
              </button>
            </div>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={preview.url}
              alt={preview.name}
              style={{
                maxWidth: '100%', maxHeight: '76vh', objectFit: 'contain',
                alignSelf: 'center', borderRadius: 6,
                background: 'repeating-conic-gradient(#161b22 0% 25%, #0d1117 0% 50%) 0 0 / 20px 20px',
              }}
            />
          </div>
        </div>
      )}

      {/* Editor modal */}
      {editor && (
        <div style={styles.overlay} role="dialog" aria-modal="true" aria-label={`Edit ${editor.path}`}>
          <div style={styles.modal}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <strong style={{ flex: 1, minWidth: 0, wordBreak: 'break-all' }}>
                {editor.path}
                {editor.dirty ? ' •' : ''}
              </strong>
              <button type="button" style={styles.btnPrimary} disabled={disabled} onClick={saveEditor}>
                {busy === 'Saving…' ? 'Saving…' : 'Save'}
              </button>
              <button
                type="button"
                style={styles.btn}
                disabled={disabled}
                onClick={() => {
                  if (editor.dirty && !window.confirm('Discard unsaved changes?')) return;
                  setEditor(null);
                }}
              >
                Close
              </button>
            </div>
            <textarea
              style={styles.editor}
              value={editor.content}
              onChange={(e) => setEditor({ ...editor, content: e.target.value, dirty: true })}
              spellCheck={false}
              aria-label="File content"
            />
            <div style={styles.muted}>
              {editor.content.length} characters
              {editor.dirty ? ' — unsaved changes' : ' — saved'}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
