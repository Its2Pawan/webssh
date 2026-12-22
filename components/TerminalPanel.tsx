'use client';

import { useEffect, useRef, useState } from 'react';
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import type { ExecResponse, SessionInput } from '../lib/types';

interface TerminalPanelProps {
  session: SessionInput;
  /** Remote home directory; used as the initial working directory. */
  home?: string;
}

const HELP_TEXT = [
  'Line-based shell: type a command and press Enter.',
  'Keys: Up/Down history, Ctrl+C cancel line, Ctrl+L clear,',
  '      Ctrl+A/E start/end of line, Ctrl+U/K/W delete text,',
  '      Tab complete command/file, Esc clear line, PgUp/PgDn scroll.',
  'Built-ins: help, clear. Everything else runs on the server.',
  'Note: interactive apps (vim, top, nano, less, REPLs) are not',
  'supported in this terminal — use non-interactive commands instead.',
].join('\r\n');

const FONT_SIZE_KEY = 'webssh.termFontSize';
const HEIGHT_KEY = 'webssh.termHeight';
const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 24;
const DEFAULT_FONT_SIZE = 14;
const MIN_HEIGHT = 240;
const MAX_HEIGHT = 1600;

const clampFontSize = (value: number) =>
  Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(value)));
const clampHeight = (value: number) =>
  Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(value)));

/** Normalize server output for xterm (bare \n would stair-step). */
function toTerminalText(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

/** Single-quote a value for safe embedding in a shell command string. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Backslash-escape shell-special characters in text inserted by completion. */
function escapeInserted(value: string): string {
  return value.replace(/([ \t'"\\$`!&;|<>*?()[\]{}#])/g, '\\$1');
}

function commonPrefix(values: string[]): string {
  if (values.length === 0) return '';
  let prefix = values[0];
  for (const value of values.slice(1)) {
    while (!value.startsWith(prefix)) {
      prefix = prefix.slice(0, -1);
      if (!prefix) return '';
    }
  }
  return prefix;
}

/**
 * Completion script run on the server through /api/exec. The typed prefix and
 * the command-position flag arrive as quoted argv ($1/$2), never interpolated
 * into the script, so a crafted prefix cannot inject shell syntax. Command
 * position without a slash completes command names (compgen under bash, PATH
 * scan under plain sh); anything else completes file names in the directory
 * part of the prefix, relative to the session cwd, with a trailing / for
 * directories. One candidate per line, capped at 50.
 */
const COMPLETION_SCRIPT = [
  'prefix=$1',
  'iscmd=$2',
  'if [ "$iscmd" = "1" ]; then',
  '  case "$prefix" in',
  '    */*) ;;',
  '    *)',
  '      if type compgen >/dev/null 2>&1; then',
  '        compgen -c -- "$prefix"',
  '      else',
  '        oldIFS=$IFS; IFS=:',
  '        for d in $PATH; do',
  '          [ -n "$d" ] || d=.',
  '          for p in "$d/$prefix"*; do',
  '            if [ -x "$p" ] && [ ! -d "$p" ]; then printf \'%s\\n\' "${p##*/}"; fi',
  '          done',
  '        done',
  '        IFS=$oldIFS',
  '      fi | sort -u | head -n 50',
  '      exit 0 ;;',
  '  esac',
  'fi',
  'case "$prefix" in',
  '  */*) dir=${prefix%/*}/; base=${prefix##*/} ;;',
  '  *) dir=./; base=$prefix ;;',
  'esac',
  'case "$dir" in',
  // ${dir#??} strips the leading ~/ (a literal ~ in the pattern would expand).
  '  "~/"*) listdir="$HOME/${dir#??}" ;;',
  '  *) listdir=$dir ;;',
  'esac',
  'for p in "$listdir$base"*; do',
  '  [ -e "$p" ] || [ -L "$p" ] || continue',
  '  name=${p##*/}',
  '  case "$name" in .|..) continue ;; esac',
  '  if [ -d "$p" ]; then printf \'%s/\\n\' "$name"; else printf \'%s\\n\' "$name"; fi',
  'done | head -n 50',
].join('\n');

/** Bridge from the React controls into the terminal effect closure. */
interface TerminalControls {
  /** Feed input through the exact same path as physical typing. */
  send: (data: string) => void;
  setFontSize: (size: number) => void;
  fit: () => void;
}

// Inline fallback styles: the ws-* classes are styled by the global CSS, but
// the toolbar / keys bar / resize handle must stay usable even without it.
const toolbarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  flexWrap: 'wrap',
  padding: '6px 8px',
  background: '#111111',
  color: '#e5e5e5',
  borderBottom: '1px solid #262626',
  fontSize: 13,
  userSelect: 'none',
};
const keysBarStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '6px 8px',
  background: '#111111',
  borderTop: '1px solid #262626',
  overflowX: 'auto',
  WebkitOverflowScrolling: 'touch',
  userSelect: 'none',
};
const keyBtnStyle: CSSProperties = {
  flexShrink: 0,
  minWidth: 40,
  minHeight: 38,
  padding: '6px 10px',
  borderRadius: 6,
  border: '1px solid #333333',
  background: '#1c1c1c',
  color: '#e5e5e5',
  fontSize: 13,
  lineHeight: 1.2,
  cursor: 'pointer',
  touchAction: 'manipulation',
};
const keyBtnActiveStyle: CSSProperties = {
  ...keyBtnStyle,
  background: '#22c55e',
  borderColor: '#22c55e',
  color: '#0a0a0a',
  fontWeight: 700,
};
const resizeHandleStyle: CSSProperties = {
  flexShrink: 0,
  height: 16,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  background: '#111111',
  color: '#737373',
  fontSize: 10,
  lineHeight: 1,
  cursor: 'ns-resize',
  touchAction: 'none',
  userSelect: 'none',
};

export default function TerminalPanel({ session, home }: TerminalPanelProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<TerminalControls | null>(null);
  // Key the effect on the session *values*, not object identity, so a parent
  // re-render with a fresh object does not tear down and recreate the terminal.
  const sessionKey = JSON.stringify(session);

  const [fontSize, setFontSize] = useState(DEFAULT_FONT_SIZE);
  const fontSizeRef = useRef(DEFAULT_FONT_SIZE);
  const [height, setHeight] = useState<number | null>(null);
  const [dims, setDims] = useState<{ cols: number; rows: number } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenSupported, setFullscreenSupported] = useState(true);
  const [ctrlSticky, setCtrlSticky] = useState(false);
  const ctrlStickyRef = useRef(false);

  const setCtrl = (value: boolean) => {
    ctrlStickyRef.current = value;
    setCtrlSticky(value);
  };

  // Restore persisted size settings. Runs after mount (localStorage is not
  // available during SSR); the terminal loads asynchronously, so the refs are
  // updated before it is created, and controls apply them if it already is.
  useEffect(() => {
    try {
      const savedFont = Number(window.localStorage.getItem(FONT_SIZE_KEY));
      if (Number.isFinite(savedFont) && savedFont > 0) {
        const size = clampFontSize(savedFont);
        fontSizeRef.current = size;
        setFontSize(size);
        controlsRef.current?.setFontSize(size);
      }
      const savedHeight = Number(window.localStorage.getItem(HEIGHT_KEY));
      if (Number.isFinite(savedHeight) && savedHeight > 0) {
        setHeight(clampHeight(savedHeight));
      }
    } catch {
      // storage unavailable (private mode etc.) — defaults still work
    }
    setFullscreenSupported(Boolean(document.fullscreenEnabled));
  }, []);

  // Keep the fullscreen label honest when the user exits with Esc / F11, and
  // refit once the wrapper has its new size.
  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
      requestAnimationFrame(() => controlsRef.current?.fit());
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const focusTerminal = () => {
    containerRef.current?.querySelector('textarea')?.focus();
  };

  const changeFontSize = (delta: number) => {
    const size = clampFontSize(fontSizeRef.current + delta);
    fontSizeRef.current = size;
    setFontSize(size);
    try {
      window.localStorage.setItem(FONT_SIZE_KEY, String(size));
    } catch {
      // ignore: size still applies for this session
    }
    controlsRef.current?.setFontSize(size);
    focusTerminal();
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await wrapperRef.current?.requestFullscreen();
      }
    } catch {
      // Browser refused (unsupported / no user gesture): state stays as the
      // fullscreenchange listener reports it, nothing fake is shown.
    }
    focusTerminal();
  };

  const persistHeight = (value: number) => {
    try {
      window.localStorage.setItem(HEIGHT_KEY, String(value));
    } catch {
      // ignore: height still applies for this session
    }
  };

  const onResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isFullscreen) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const startY = event.clientY;
    const startHeight = wrapperRef.current?.offsetHeight ?? height ?? MIN_HEIGHT;
    let latest = clampHeight(startHeight);
    handle.setPointerCapture(event.pointerId);

    const onMove = (moveEvent: PointerEvent) => {
      latest = clampHeight(startHeight + (moveEvent.clientY - startY));
      setHeight(latest);
    };
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      persistHeight(latest);
      controlsRef.current?.fit();
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  };

  const onResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isFullscreen) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const current = height ?? wrapperRef.current?.offsetHeight ?? MIN_HEIGHT;
    const next = clampHeight(current + (event.key === 'ArrowDown' ? 16 : -16));
    setHeight(next);
    persistHeight(next);
  };

  /** Send a keys-bar key through onData, exactly like a physical keypress. */
  const sendKey = (data: string) => {
    // A direct key (Ctrl+C, arrows, Enter...) consumes any pending sticky
    // Ctrl so it cannot leak into the next typed character.
    if (ctrlStickyRef.current) setCtrl(false);
    controlsRef.current?.send(data);
    focusTerminal();
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const currentSession = JSON.parse(sessionKey) as SessionInput;
    let disposed = false;
    let cleanup: (() => void) | undefined;

    (async () => {
      // Dynamic imports: xterm touches `window`, so it must never load during SSR.
      // @ts-ignore - CSS side-effect import has no type declarations.
      await import('@xterm/xterm/css/xterm.css');
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
      ]);
      if (disposed || !containerRef.current) return;

      const term = new Terminal({
        cursorBlink: true,
        convertEol: false,
        scrollback: 5000,
        fontSize: fontSizeRef.current,
        fontFamily:
          '"JetBrains Mono", "Cascadia Code", Menlo, Consolas, "Liberation Mono", monospace',
        theme: {
          background: '#0a0a0a',
          foreground: '#e5e5e5',
          cursor: '#22c55e',
          selectionBackground: '#374151',
        },
      });
      const fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(container);

      const reportDims = () => {
        setDims((prev) =>
          prev && prev.cols === term.cols && prev.rows === term.rows
            ? prev
            : { cols: term.cols, rows: term.rows },
        );
      };
      const doFit = () => {
        if (!disposed) {
          try {
            fitAddon.fit();
            reportDims();
          } catch {
            // container may be mid-teardown; ignore
          }
        }
      };
      doFit();
      term.focus();
      const resizeDisposable = term.onResize(reportDims);

      // --- shell state -----------------------------------------------------
      let cwd = home || '~';
      let line = '';
      let cursor = 0; // index into `line`
      const history: string[] = [];
      let historyIndex = -1; // -1 = editing a fresh line
      let savedLine = ''; // line stashed when browsing history
      let busy = false;
      let completing = false;
      let abortController: AbortController | null = null;

      const promptText = () =>
        `\x1b[32m${currentSession.username}@${currentSession.host}\x1b[0m:` +
        `\x1b[34m${cwd}\x1b[0m$ `;

      const writePrompt = () => term.write(promptText());

      /** Redraw the input line in place and restore the cursor position. */
      const redrawLine = () => {
        term.write(`\r\x1b[K${promptText()}${line}`);
        const back = line.length - cursor;
        if (back > 0) term.write(`\x1b[${back}D`);
      };

      const setLine = (value: string) => {
        line = value;
        cursor = value.length;
        redrawLine();
      };

      term.writeln(
        `\x1b[1mConnected to ${currentSession.username}@${currentSession.host}:${currentSession.port}\x1b[0m`,
      );
      term.writeln(HELP_TEXT);
      term.writeln('');
      writePrompt();

      // --- command execution ----------------------------------------------
      const runCommand = async (command: string) => {
        const trimmed = command.trim();
        if (!trimmed) {
          writePrompt();
          return;
        }
        if (history[history.length - 1] !== trimmed) history.push(trimmed);

        if (trimmed === 'clear') {
          term.clear();
          writePrompt();
          return;
        }
        if (trimmed === 'help') {
          term.writeln(HELP_TEXT);
          writePrompt();
          return;
        }

        busy = true;
        abortController = new AbortController();
        try {
          const res = await fetch('/api/exec', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session: currentSession, command, cwd }),
            signal: abortController.signal,
          });
          const data = (await res.json().catch(() => null)) as
            | (Partial<ExecResponse> & { error?: string })
            | null;
          if (disposed) return;

          if (!res.ok || !data) {
            const message =
              data?.error || data?.stderr || `Request failed (HTTP ${res.status})`;
            term.writeln(`\x1b[31m${toTerminalText(String(message).trimEnd())}\x1b[0m`);
          } else {
            if (data.stdout) term.write(toTerminalText(data.stdout));
            if (data.stderr) {
              term.write(`\x1b[31m${toTerminalText(data.stderr)}\x1b[0m`);
            }
            // Ensure the next prompt starts on its own line.
            const output = `${data.stdout ?? ''}${data.stderr ?? ''}`;
            if (output && !output.endsWith('\n')) term.write('\r\n');
            if (typeof data.cwd === 'string' && data.cwd) cwd = data.cwd;
          }
        } catch (err) {
          if (disposed) return;
          if (err instanceof DOMException && err.name === 'AbortError') {
            term.writeln('\x1b[33mCommand cancelled.\x1b[0m');
          } else {
            const message = err instanceof Error ? err.message : String(err);
            term.writeln(`\x1b[31mError: ${message}\x1b[0m`);
          }
        } finally {
          busy = false;
          abortController = null;
          if (!disposed) writePrompt();
        }
      };

      // --- input handling ---------------------------------------------------
      const handleEnter = () => {
        const command = line;
        line = '';
        cursor = 0;
        historyIndex = -1;
        savedLine = '';
        term.write('\r\n');
        void runCommand(command);
      };

      const handleCtrlC = () => {
        if (busy) {
          // No PTY on the server: aborting drops the result client-side.
          term.write('^C\r\n');
          abortController?.abort();
          return;
        }
        term.write('^C\r\n');
        line = '';
        cursor = 0;
        historyIndex = -1;
        savedLine = '';
        writePrompt();
      };

      const handleHistory = (direction: -1 | 1) => {
        if (history.length === 0) return;
        if (direction === -1) {
          if (historyIndex === -1) {
            savedLine = line;
            historyIndex = history.length - 1;
          } else if (historyIndex > 0) {
            historyIndex -= 1;
          } else {
            return;
          }
          setLine(history[historyIndex]);
        } else {
          if (historyIndex === -1) return;
          if (historyIndex < history.length - 1) {
            historyIndex += 1;
            setLine(history[historyIndex]);
          } else {
            historyIndex = -1;
            setLine(savedLine);
          }
        }
      };

      const insertText = (text: string) => {
        line = line.slice(0, cursor) + text + line.slice(cursor);
        cursor += text.length;
        redrawLine();
      };

      /**
       * Tab completion against the real server (see COMPLETION_SCRIPT).
       * Falls back to inserting two spaces whenever completion is not
       * applicable or finds nothing, so Tab always does something real.
       */
      const handleTab = async () => {
        const beforeCursor = line.slice(0, cursor);
        const wordMatch = beforeCursor.match(/[^\s;|&<>()]+$/);
        const prefix = wordMatch ? wordMatch[0] : '';
        const beforeWord = beforeCursor.slice(0, beforeCursor.length - prefix.length);
        const isCommandPosition = /(^\s*|[;|&(]\s*)$/.test(beforeWord);

        if (prefix === '~') {
          insertText('/');
          return;
        }
        if (
          completing ||
          (prefix === '' && isCommandPosition) ||
          prefix.startsWith('-') ||
          (prefix.startsWith('~') && !prefix.startsWith('~/')) ||
          /[*?[\]{}'"`$\\]/.test(prefix)
        ) {
          insertText('  ');
          return;
        }

        const snapshotLine = line;
        const snapshotCursor = cursor;
        const lastSlash = prefix.lastIndexOf('/');
        const base = lastSlash >= 0 ? prefix.slice(lastSlash + 1) : prefix;
        const target = isCommandPosition && lastSlash < 0 ? prefix : base;
        const command =
          `bash -c ${shQuote(COMPLETION_SCRIPT)} bash ${shQuote(prefix)} ` +
          `${isCommandPosition ? '1' : '0'} 2>/dev/null || ` +
          `sh -c ${shQuote(COMPLETION_SCRIPT)} sh ${shQuote(prefix)} ` +
          `${isCommandPosition ? '1' : '0'}`;

        completing = true;
        try {
          const res = await fetch('/api/exec', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ session: currentSession, command, cwd }),
          });
          const data = (await res.json().catch(() => null)) as
            | (Partial<ExecResponse> & { error?: string })
            | null;
          // Discard the result if the user kept typing (or ran the line)
          // while the completion request was in flight. cwd is deliberately
          // not adopted: completion must not move the shell.
          if (disposed || line !== snapshotLine || cursor !== snapshotCursor) return;

          const matches = (data?.stdout ?? '')
            .split('\n')
            .map((entry) => entry.trimEnd())
            .filter((entry) => entry && entry.startsWith(target));

          if (!res.ok || matches.length === 0) {
            insertText('  ');
          } else if (matches.length === 1) {
            const suffix = matches[0].slice(target.length);
            insertText(escapeInserted(suffix) + (matches[0].endsWith('/') ? '' : ' '));
          } else {
            const shared = commonPrefix(matches);
            if (shared.length > target.length) {
              insertText(escapeInserted(shared.slice(target.length)));
            } else {
              term.write(`\r\n${matches.join('  ')}\r\n`);
              redrawLine();
            }
          }
        } catch {
          if (!disposed && line === snapshotLine && cursor === snapshotCursor) {
            insertText('  ');
          }
        } finally {
          completing = false;
        }
      };

      const onData = (data: string) => {
        // Escape sequences (arrows, Home/End, Delete) arrive as one chunk.
        if (data.startsWith('\x1b[') || data.startsWith('\x1bO')) {
          // Scrolling the scrollback works even while a command runs.
          if (data === '\x1b[5~') {
            term.scrollPages(-1); // PgUp
            return;
          }
          if (data === '\x1b[6~') {
            term.scrollPages(1); // PgDn
            return;
          }
          if (busy) return;
          switch (data) {
            case '\x1b[A': // Up
              handleHistory(-1);
              break;
            case '\x1b[B': // Down
              handleHistory(1);
              break;
            case '\x1b[C': // Right
              if (cursor < line.length) {
                cursor += 1;
                term.write('\x1b[C');
              }
              break;
            case '\x1b[D': // Left
              if (cursor > 0) {
                cursor -= 1;
                term.write('\x1b[D');
              }
              break;
            case '\x1b[H':
            case '\x1bOH':
            case '\x1b[1~': // Home
              cursor = 0;
              redrawLine();
              break;
            case '\x1b[F':
            case '\x1bOF':
            case '\x1b[4~': // End
              cursor = line.length;
              redrawLine();
              break;
            case '\x1b[3~': // Delete
              if (cursor < line.length) {
                line = line.slice(0, cursor) + line.slice(cursor + 1);
                redrawLine();
              }
              break;
            default:
              break; // ignore other sequences (function keys etc.)
          }
          return;
        }

        // Regular input, possibly a paste: process char by char so embedded
        // newlines submit commands and control keys keep working.
        let prev = '';
        for (let ch of data) {
          if (ch === '\n' && prev === '\r') continue; // pasted CRLF = one Enter
          prev = ch;

          // Sticky Ctrl from the keys bar: the next typed character becomes
          // its control code (Ctrl then "c" => \x03), then it disengages.
          if (ctrlStickyRef.current && ch >= ' ' && ch !== '\x7f') {
            ctrlStickyRef.current = false;
            setCtrlSticky(false);
            if (ch === '?') {
              ch = '\x7f'; // Ctrl+? is DEL
            } else if (/[@A-Za-z[\\\]^_]/.test(ch)) {
              ch = String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 0x1f);
            }
            // Unmappable characters are inserted as typed.
          }

          if (ch === '\x03') {
            handleCtrlC(); // Ctrl+C works even while a command runs
            continue;
          }
          if (busy) continue; // ignore typing while a command runs

          switch (ch) {
            case '\r': // Enter
            case '\n': // pasted newline
              handleEnter();
              break;
            case '\x1b': // Esc — clear the current line
              line = '';
              cursor = 0;
              historyIndex = -1;
              savedLine = '';
              redrawLine();
              break;
            case '\x0c': // Ctrl+L
              term.clear();
              redrawLine();
              break;
            case '\x01': // Ctrl+A
              cursor = 0;
              redrawLine();
              break;
            case '\x05': // Ctrl+E
              cursor = line.length;
              redrawLine();
              break;
            case '\x15': // Ctrl+U — delete before cursor
              line = line.slice(cursor);
              cursor = 0;
              redrawLine();
              break;
            case '\x0b': // Ctrl+K — delete after cursor
              line = line.slice(0, cursor);
              redrawLine();
              break;
            case '\x17': // Ctrl+W — delete previous word
              {
                const before = line
                  .slice(0, cursor)
                  .replace(/\s+$/, '')
                  .replace(/\S+$/, '');
                line = before + line.slice(cursor);
                cursor = before.length;
                redrawLine();
              }
              break;
            case '\x7f': // Backspace
              if (cursor > 0) {
                line = line.slice(0, cursor - 1) + line.slice(cursor);
                cursor -= 1;
                redrawLine();
              }
              break;
            case '\t': // Tab — complete command/file name on the server
              void handleTab();
              break;
            default:
              if (ch >= ' ') insertText(ch);
              break;
          }
        }
      };

      const dataDisposable = term.onData(onData);

      controlsRef.current = {
        send: onData,
        setFontSize: (size: number) => {
          term.options.fontSize = size;
          doFit();
        },
        fit: doFit,
      };

      // --- resize -----------------------------------------------------------
      const resizeObserver = new ResizeObserver(doFit);
      resizeObserver.observe(container);
      window.addEventListener('resize', doFit);

      cleanup = () => {
        abortController?.abort();
        resizeObserver.disconnect();
        window.removeEventListener('resize', doFit);
        dataDisposable.dispose();
        resizeDisposable.dispose();
        if (controlsRef.current?.send === onData) controlsRef.current = null;
        term.dispose();
      };
    })().catch((err: unknown) => {
      // Terminal failed to load (e.g. chunk error): show it, don't crash the page.
      if (!disposed && containerRef.current) {
        const message = err instanceof Error ? err.message : String(err);
        containerRef.current.textContent = `Failed to load terminal: ${message}`;
      }
    });

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [sessionKey, home]);

  const keyButton = (
    label: string,
    ariaLabel: string,
    data: string,
    title?: string,
  ) => (
    <button
      key={label}
      type="button"
      className="ws-key-btn"
      style={keyBtnStyle}
      aria-label={ariaLabel}
      title={title ?? ariaLabel}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => sendKey(data)}
    >
      {label}
    </button>
  );

  return (
    <div
      ref={wrapperRef}
      className="flex h-full w-full flex-col overflow-hidden bg-[#0a0a0a]"
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: isFullscreen ? '100%' : height ? `${height}px` : '100%',
        minHeight: MIN_HEIGHT,
        background: '#0a0a0a',
        overflow: 'hidden',
      }}
    >
      <div className="ws-term-toolbar" style={toolbarStyle}>
        <span style={{ fontWeight: 600 }}>Terminal</span>
        <span
          style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
          role="group"
          aria-label="Terminal font size"
        >
          <button
            type="button"
            className="ws-key-btn"
            style={{ ...keyBtnStyle, minWidth: 34, minHeight: 32, padding: '4px 8px' }}
            aria-label="Decrease font size"
            title="Decrease font size"
            disabled={fontSize <= MIN_FONT_SIZE}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => changeFontSize(-1)}
          >
            A-
          </button>
          <span aria-live="polite" style={{ minWidth: 44, textAlign: 'center' }}>
            {fontSize}px
          </span>
          <button
            type="button"
            className="ws-key-btn"
            style={{ ...keyBtnStyle, minWidth: 34, minHeight: 32, padding: '4px 8px' }}
            aria-label="Increase font size"
            title="Increase font size"
            disabled={fontSize >= MAX_FONT_SIZE}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => changeFontSize(1)}
          >
            A+
          </button>
        </span>
        <span
          aria-live="polite"
          title="Terminal columns × rows"
          style={{ color: '#a3a3a3', fontVariantNumeric: 'tabular-nums' }}
        >
          {dims ? `${dims.cols}×${dims.rows}` : '—×—'}
        </span>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="ws-key-btn"
          style={{ ...keyBtnStyle, minHeight: 32, padding: '4px 10px' }}
          aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
          aria-pressed={isFullscreen}
          title={
            fullscreenSupported
              ? isFullscreen
                ? 'Exit fullscreen'
                : 'Enter fullscreen'
              : 'Fullscreen is not supported in this browser'
          }
          disabled={!fullscreenSupported}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void toggleFullscreen()}
        >
          {isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
        </button>
      </div>

      <div
        ref={containerRef}
        className="w-full flex-1 overflow-hidden bg-[#0a0a0a] p-2"
        style={{
          flex: '1 1 auto',
          minHeight: 0,
          width: '100%',
          overflow: 'hidden',
          background: '#0a0a0a',
          padding: 8,
          boxSizing: 'border-box',
        }}
        onClick={focusTerminal}
      />

      <div className="ws-keys-bar" style={keysBarStyle} aria-label="Terminal keys">
        {keyButton('Esc', 'Escape (clear line)', '\x1b')}
        {keyButton('Tab', 'Tab (complete command or file name)', '\t')}
        <button
          type="button"
          className="ws-key-btn"
          style={ctrlSticky ? keyBtnActiveStyle : keyBtnStyle}
          aria-label="Control (sticky: next typed character becomes Ctrl+key)"
          aria-pressed={ctrlSticky}
          title="Sticky Ctrl: tap, then type a letter (e.g. c for Ctrl+C)"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setCtrl(!ctrlStickyRef.current);
            focusTerminal();
          }}
        >
          Ctrl
        </button>
        {keyButton('←', 'Left arrow (move cursor)', '\x1b[D')}
        {keyButton('↑', 'Up arrow (previous command)', '\x1b[A')}
        {keyButton('↓', 'Down arrow (next command)', '\x1b[B')}
        {keyButton('→', 'Right arrow (move cursor)', '\x1b[C')}
        {keyButton('PgUp', 'Page up (scroll back)', '\x1b[5~')}
        {keyButton('PgDn', 'Page down (scroll forward)', '\x1b[6~')}
        {keyButton('Home', 'Home (start of line)', '\x1b[H')}
        {keyButton('End', 'End (end of line)', '\x1b[F')}
        {keyButton('Ctrl+C', 'Ctrl+C (cancel line or command)', '\x03')}
        {keyButton('Ctrl+L', 'Ctrl+L (clear terminal)', '\x0c')}
        {keyButton('Enter', 'Enter (run command)', '\r')}
      </div>

      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize terminal height"
        title={
          isFullscreen
            ? 'Exit fullscreen to resize'
            : 'Drag to resize terminal height (arrow keys work too)'
        }
        tabIndex={isFullscreen ? -1 : 0}
        style={{
          ...resizeHandleStyle,
          cursor: isFullscreen ? 'default' : 'ns-resize',
          opacity: isFullscreen ? 0.4 : 1,
        }}
        onPointerDown={onResizePointerDown}
        onKeyDown={onResizeKeyDown}
      >
        ⋯
      </div>
    </div>
  );
}
