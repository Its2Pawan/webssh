'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionInput } from '../lib/types';

/**
 * FileManager — remote file browser/editor for a web-SSH session.
 *
 * Backend contract (POST /api/files, JSON body { session, action, path, ... }):
 *  - list     { path }                              -> { entries: Entry[] }
 *  - read     { path }                              -> { content: string }
 *                                                       (contentBase64 also accepted)
 *  - write    { path, content }                     -> { ok: true }
 *  - upload   { path, contentBase64 }               -> { ok: true }
 *  - download { path }                              -> { contentBase64, filename }
 *  - mkdir    { path }                              -> { ok: true }
 *  - rename   { path, newPath, newName }            -> { ok: true }
 *  - delete   { path }                              -> { ok: true }
 * Errors: non-2xx and/or { error: string }.
 */

type EntryType = 'dir' | 'file' | 'link';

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

function formatModified(modified?: string | number): string {
  if (modified === undefined || modified === null || modified === '') return '—';
  const d = typeof modified === 'number'
    ? new Date(modified < 1e12 ? modified * 1000 : modified)
    : new Date(modified);
  if (Number.isNaN(d.getTime())) return String(modified);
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
    borderRadius: 6, padding: '5px 10px', cursor: 'pointer', fontSize: 13,
  },
  btnPrimary: {
    background: '#1f6feb', color: '#fff', border: '1px solid #1f6feb',
    borderRadius: 6, padding: '5px 12px', cursor: 'pointer', fontSize: 13,
  },
  btnDanger: {
    background: '#b62324', color: '#fff', border: '1px solid #b62324',
    borderRadius: 6, padding: '5px 12px', cursor: 'pointer', fontSize: 13,
  },
  btnSmall: {
    background: 'transparent', color: '#58a6ff', border: 'none',
    padding: '2px 6px', cursor: 'pointer', fontSize: 12,
  },
  input: {
    background: '#0d1117', color: '#e6edf3', border: '1px solid #30363d',
    borderRadius: 6, padding: '5px 8px', fontSize: 13, minWidth: 0,
    fontFamily: 'inherit',
  },
  crumbs: { display: 'flex', flexWrap: 'wrap', gap: 2, alignItems: 'center' },
  crumb: {
    background: 'transparent', color: '#58a6ff', border: 'none',
    padding: '2px 4px', cursor: 'pointer', fontSize: 13, fontFamily: 'inherit',
  },
  error: {
    background: '#3d1417', border: '1px solid #b62324', color: '#ffb4ae',
    borderRadius: 6, padding: '8px 10px', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
  },
  notice: {
    background: '#0f2d1a', border: '1px solid #238636', color: '#aff5b4',
    borderRadius: 6, padding: '8px 10px',
  },
  tableWrap: { flex: 1, overflow: 'auto', border: '1px solid #21262d', borderRadius: 8 },
  table: { width: '100%', borderCollapse: 'collapse' },
  th: {
    textAlign: 'left', padding: '7px 10px', color: '#8b949e', fontWeight: 600,
    borderBottom: '1px solid #21262d', position: 'sticky', top: 0, background: '#0d1117',
  },
  td: { padding: '6px 10px', borderBottom: '1px solid #161b22', verticalAlign: 'middle' },
  nameBtn: {
    background: 'transparent', border: 'none', color: '#e6edf3', cursor: 'pointer',
    padding: 0, fontSize: 13, fontFamily: 'inherit', textAlign: 'left', wordBreak: 'break-all',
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
    color: '#e6edf3',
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

  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ entry: Entry; value: string } | null>(null);
  const [deleting, setDeleting] = useState<Entry | null>(null);

  const [editor, setEditor] = useState<{ path: string; content: string; dirty: boolean } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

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
        const list: Entry[] = Array.isArray(data) ? data : (data.entries ?? data.files ?? []);
        const sorted = [...list].sort((a, b) => {
          const rank = (e: Entry) => (e.type === 'dir' ? 0 : e.type === 'link' ? 1 : 2);
          return rank(a) - rank(b) || a.name.localeCompare(b.name);
        });
        setEntries(sorted);
        setCwd(path);
        setPathInput(path);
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

  const openEntry = (entry: Entry) => {
    const full = joinPath(cwd, entry.name);
    if (entry.type === 'dir') {
      load(full);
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

  const download = (entry: Entry) => {
    const full = joinPath(cwd, entry.name);
    run(`Downloading ${entry.name}…`, async () => {
      const data = await api('download', { path: full });
      const b64 = data.contentBase64 ?? data.base64;
      if (typeof b64 !== 'string') {
        throw new Error('Server did not return file content.');
      }
      const bytes = base64ToBytes(b64);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = data.filename || entry.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, `Downloaded ${entry.name}`);
  };

  const onUploadFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const selected = Array.from(files);
    run(`Uploading ${selected.length} file(s)…`, async () => {
      for (const file of selected) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await api('upload', {
          path: joinPath(cwd, file.name),
          contentBase64: bytesToBase64(bytes),
        });
      }
      await load(cwd);
    }, `Uploaded ${selected.map((f) => f.name).join(', ')}`);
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

  const crumbs = cwd === '/' ? [] : cwd.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  const disabled = loading || busy !== null;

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
              <th style={styles.th}>Name</th>
              <th style={styles.th}>Size</th>
              <th style={styles.th}>Modified</th>
              <th style={styles.th}>Permissions</th>
              <th style={styles.th}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={`${entry.type}:${entry.name}`}>
                <td style={styles.td}>
                  {renaming?.entry.name === entry.name ? (
                    <form
                      style={{ display: 'flex', gap: 6 }}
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
                      title={entry.type === 'dir' ? `Open ${entry.name}` : `Edit ${entry.name}`}
                    >
                      {entry.type === 'dir' ? '📁 ' : entry.type === 'link' ? '🔗 ' : '📄 '}
                      {entry.name}
                      {entry.type === 'dir' ? '/' : ''}
                    </button>
                  )}
                </td>
                <td style={{ ...styles.td, ...styles.muted }}>
                  {entry.type === 'dir' ? '—' : humanSize(entry.size)}
                </td>
                <td style={{ ...styles.td, ...styles.muted }}>{formatModified(entry.modified)}</td>
                <td style={{ ...styles.td, ...styles.muted }}>{entry.permissions ?? '—'}</td>
                <td style={{ ...styles.td, whiteSpace: 'nowrap' }}>
                  {entry.type !== 'dir' && (
                    <>
                      <button
                        type="button"
                        style={styles.btnSmall}
                        disabled={disabled}
                        onClick={() => openEntry(entry)}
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
            {!loading && entries.length === 0 && (
              <tr>
                <td style={{ ...styles.td, ...styles.muted }} colSpan={5}>
                  {error ? 'Could not list this directory.' : 'This directory is empty.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div style={styles.muted}>
        {entries.length} item{entries.length === 1 ? '' : 's'} in {cwd}
      </div>

      {/* Delete confirmation */}
      {deleting && (
        <div style={styles.overlay} role="dialog" aria-modal="true" aria-label="Confirm delete">
          <div style={{ ...styles.modal, width: 'min(440px, 100%)' }}>
            <strong>Delete {deleting.type === 'dir' ? 'folder' : 'file'}?</strong>
            <div style={{ wordBreak: 'break-all' }}>
              {joinPath(cwd, deleting.name)}
              {deleting.type === 'dir' ? ' and everything inside it' : ''} will be permanently
              deleted from the remote host.
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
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
