'use client';

import { useEffect, useRef } from 'react';
import type { ExecResponse, SessionInput } from '../lib/types';

interface TerminalPanelProps {
  session: SessionInput;
  /** Remote home directory; used as the initial working directory. */
  home?: string;
}

const HELP_TEXT = [
  'Line-based shell: type a command and press Enter.',
  'Keys: Up/Down history, Ctrl+C cancel line, Ctrl+L clear,',
  '      Ctrl+A/E start/end of line, Ctrl+U/K/W delete text.',
  'Built-ins: help, clear. Everything else runs on the server.',
  'Note: interactive apps (vim, top, nano, less, REPLs) are not',
  'supported in this terminal — use non-interactive commands instead.',
].join('\r\n');

/** Normalize server output for xterm (bare \n would stair-step). */
function toTerminalText(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

export default function TerminalPanel({ session, home }: TerminalPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Key the effect on the session *values*, not object identity, so a parent
  // re-render with a fresh object does not tear down and recreate the terminal.
  const sessionKey = JSON.stringify(session);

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
        fontSize: 14,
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
      fitAddon.fit();
      term.focus();

      // --- shell state -----------------------------------------------------
      let cwd = home || '~';
      let line = '';
      let cursor = 0; // index into `line`
      const history: string[] = [];
      let historyIndex = -1; // -1 = editing a fresh line
      let savedLine = ''; // line stashed when browsing history
      let busy = false;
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

      const onData = (data: string) => {
        // Escape sequences (arrows, Home/End, Delete) arrive as one chunk.
        if (data.startsWith('\x1b[') || data.startsWith('\x1bO')) {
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
        for (const ch of data) {
          if (ch === '\n' && prev === '\r') continue; // pasted CRLF = one Enter
          prev = ch;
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
            case '\t': // no completion in a line-based shell
              break;
            default:
              if (ch >= ' ') insertText(ch);
              break;
          }
        }
      };

      const dataDisposable = term.onData(onData);

      // --- resize -----------------------------------------------------------
      const doFit = () => {
        if (!disposed) {
          try {
            fitAddon.fit();
          } catch {
            // container may be mid-teardown; ignore
          }
        }
      };
      const resizeObserver = new ResizeObserver(doFit);
      resizeObserver.observe(container);
      window.addEventListener('resize', doFit);

      cleanup = () => {
        abortController?.abort();
        resizeObserver.disconnect();
        window.removeEventListener('resize', doFit);
        dataDisposable.dispose();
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

  return (
    <div
      ref={containerRef}
      className="h-full w-full overflow-hidden bg-[#0a0a0a] p-2"
      onClick={() => containerRef.current?.querySelector('textarea')?.focus()}
    />
  );
}
