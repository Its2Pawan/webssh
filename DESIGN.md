# WebSSH — Design Plan

Design plan for the WebSSH console UI. This document describes what the
interface should look like and how it should behave; implementation lives
in the app code. The product is a command-per-request SSH console for the
owner's own VPS (see `README.md` for the security model and limits) — the
design must never pretend it is a full interactive terminal.

## Design principles

1. **Honest terminal.** It looks like a terminal because output is
   terminal output, but every affordance admits the model: one command at
   a time, fresh session per command, 60-second ceiling. No fake blinking
   "connected" session that is not really held open.
2. **Security is visible.** Fingerprint verification, where credentials
   live, and how to wipe them are part of the interface, not fine print.
   A user should be able to answer "where is my password right now?" from
   the screen alone.
3. **Fast to the first command.** One screen: connect form, then console.
   No landing page, no marketing hero, no account wall. Returning users
   in the same tab land straight back in their session.
4. **Dark, quiet, focused.** A near-black workspace with one accent
   colour. The terminal output is the loudest thing on screen; chrome
   stays out of the way.
5. **Works on a phone at 2 a.m.** The realistic use case is "server is
   down, I only have my phone". Layout, tap targets, and the command
   input are designed mobile-first, then widened for desktop.

## Layout

### Desktop (≥ 1024px)

```text
┌──────────────────────────────────────────────────────────────┐
│ Top bar:  WebSSH            host chip · fingerprint · ⏻      │
├───────────────┬──────────────────────────────────────────────┤
│ Connect panel │ Terminal surface (xterm.js, fit addon)       │
│ (collapsible  │                                              │
│  after        │  $ uptime                                    │
│  connect)     │   04:12:33 up 21 days, load average: …       │
│               │                                              │
│ Quick actions │                                              │
├───────────────┴──────────────────────────────────────────────┤
│ Command input  [ type a command…            ] [ Run ]        │
│ Status strip: Ready · last command 1.2s · session: this tab  │
└──────────────────────────────────────────────────────────────┘
```

- **Top bar** — wordmark left; right side shows the connected host chip
  (`user@host:port`), a fingerprint button, and a Disconnect button that
  is always reachable. Before connecting, the right side shows only a
  "Not connected" state.
- **Connect panel** — left column on desktop, full-width card on mobile.
  Collapses to a slim summary after a successful connect so the terminal
  gets the space; expanding it again never loses terminal scrollback.
- **Terminal surface** — fills all remaining space. xterm.js with the fit
  addon, re-fit on resize/orientation change, scrollback kept for the
  whole tab session.
- **Command input** — pinned below the terminal, always visible, never
  scrolled away. This is a real input field (not typing into xterm),
  because there is no live PTY to type into — pretending otherwise would
  be dishonest design. Enter runs the command; ↑/↓ walk history.
- **Status strip** — one quiet line: connection state, last command
  duration, and the reminder that credentials live in this tab only.

### Mobile (< 768px)

- Single column: top bar, connect card (or host summary), terminal,
  command input pinned above the on-screen keyboard.
- Minimum 44px tap targets; command input font-size ≥ 16px so iOS does
  not auto-zoom on focus.
- Quick-action chips scroll horizontally instead of wrapping into a wall.
- Terminal font shrinks gracefully; long lines wrap rather than forcing
  horizontal scroll.

## Colour and type

| Token            | Value     | Use                                          |
| ---------------- | --------- | -------------------------------------------- |
| `--bg`           | `#0a0a0b` | Page background                              |
| `--surface`      | `#121214` | Panels, cards, input                         |
| `--surface-2`    | `#1a1a1e` | Raised elements, chips, hover                |
| `--border`       | `#26262c` | Hairlines, panel edges                       |
| `--text`         | `#e8e8ea` | Primary text                                 |
| `--muted`        | `#9a9aa3` | Labels, hints, status strip                  |
| `--accent`       | `#38bdf8` | Focus rings, primary button, links, prompt   |
| `--ok`           | `#34d399` | Connected / success                          |
| `--warn`         | `#fbbf24` | Fingerprint caution, timeouts                |
| `--error`        | `#f87171` | Errors, disconnect, destructive actions      |

- One accent only (sky). Status colours appear only for status.
- UI font: system sans stack — no webfont download, faster first paint,
  one less third-party request on a page that handles credentials.
- Terminal/mono font: `ui-monospace, "SF Mono", "Cascadia Code", Menlo,
  Consolas, monospace` at 13–14px desktop, 12–13px mobile, line-height
  1.45. xterm theme maps to the tokens above: background `--bg`-family,
  foreground `--text`, cursor `--accent`, selection a translucent accent.
- Radius: 10px cards, 8px inputs/buttons, 999px chips. Borders are 1px
  `--border`; shadows are minimal — depth comes from surface steps, not
  drop shadows.

## Screens and states

### 1. Connect (initial)

- Fields: Host, Port (default 22), Username.
- Auth method toggle: **Password** / **Private key**. Key mode shows a
  monospace textarea for the PEM text plus an optional passphrase field.
  Switching methods clears the other method's secret from the form.
- Password and passphrase fields have show/hide toggles; secrets are
  never echoed into the terminal or status strip.
- Primary button: **Connect & verify**. Helper text under the form, in
  plain language: "Your credentials stay in this browser tab
  (sessionStorage) and are sent over HTTPS only when you run a command.
  Nothing is stored on the server."
- Validation is inline and specific: empty host, non-numeric port,
  missing key text. Errors name the field, not just "invalid input".
- A short "own VPS only" line with a link to the README security model.

### 2. Fingerprint verification (first connect)

- After the first successful handshake, show the host key fingerprint
  (SHA256, grouped for readability) in a modal or inline panel before
  the first command runs.
- Copy explains what to compare it against (provider console /
  `ssh-keygen -lf` on the server) and what a mismatch means.
- Actions: **Fingerprint matches — continue** / **Disconnect**. No
  "don't ask again" checkbox that silently persists trust beyond the
  tab; within the tab, re-verification is skipped only while the
  fingerprint is unchanged. A changed fingerprint mid-session is a hard
  stop with a warning state, not a toast.

### 3. Console (connected)

- Prompt line echoes each command as `user@host:~$ command` in accent +
  muted, output below in terminal foreground, stderr visually distinct
  (error-tinted) but still selectable/copyable text.
- While a command runs: input disables, Run becomes a spinner with an
  elapsed timer (`Running… 3s / 60s max`), and the status strip says
  what is happening. The 60-second ceiling is shown *before* it bites.
- Exit code chip after each command (`exit 0` muted-green, non-zero
  error-tinted) with duration. Silence is ambiguous; the chip removes
  the ambiguity.
- Timeout state: clear message that the command was cut off at the
  platform limit, output may be incomplete, and a hint to detach long
  jobs (`nohup … &`) and poll logs.
- Quick actions (chips): `uptime`, `df -h`, `free -h`, `docker ps`,
  `systemctl --failed`, `journalctl -n 50 --no-pager`. Chips fill the
  input for review rather than running blindly — the user always sees
  the exact command before it executes. No chip for destructive actions.
- History: ↑/↓ in the input, plus a clear-history affordance. History
  lives in tab memory only, same as credentials.

### 4. File transfer

- Upload: file picker + target path field, with the size cap stated up
  front ("small files only — keep well under ~4 MB") and the chosen
  file's size shown before sending. Oversize files are refused in the
  UI with the reason, not after a failed request.
- Download: path field, progress state, then a normal browser download.
  Errors (missing file, permission denied, too large) say which.
- Transfer panel is secondary: a tab or collapsible section beside the
  console, never covering the command input.

### 5. Disconnect / session end

- Disconnect wipes `sessionStorage`, clears the form secrets, and
  returns to the connect state with a one-line confirmation:
  "Disconnected. Credentials removed from this tab."
- Closing the tab ends everything by construction; the UI says so in
  the connect helper text rather than relying on users knowing how
  `sessionStorage` works.
- Connection failures (unreachable host, auth rejected, handshake
  error) are distinct states with distinct copy and a next step each —
  never a single generic "something went wrong".

## Interaction details

- **Keyboard:** Enter runs, ↑/↓ history, `Ctrl+L` clears the terminal
  surface (scrollback only — it must not imply a new session), `Esc`
  closes modals. Focus returns to the command input after every command
  completes.
- **Copy:** terminal selection copies as plain text; a copy button on
  the fingerprint and on error blocks. No "copy" gimmicks on output the
  user can already select.
- **No fake progress.** Spinners show elapsed time, not invented
  percentages. Upload shows real bytes where the platform reports them,
  otherwise an indeterminate state labelled as such.
- **Reduced motion:** respect `prefers-reduced-motion` — no animated
  transitions beyond opacity, no blinking cursor animation beyond the
  terminal's own.
- **Accessibility:** visible focus rings in `--accent`, labels on every
  field (not placeholder-only), `aria-live="polite"` on the status strip
  for command completion, colour never the only signal (exit chips and
  status dots carry text), contrast ≥ 4.5:1 for body text on surfaces.

## What the design must never do

- Imply a persistent interactive session, live streaming, or PTY support.
- Offer "remember me" / saved servers backed by `localStorage` or a
  server database — that breaks the security model in `README.md`.
- Hide the fingerprint step, auto-accept a changed fingerprint, or bury
  credential-handling copy in a tooltip.
- Ship demo data, fake hosts, sample output, or placeholder buttons.
  Every visible control works, or is labelled unavailable with a reason.
- Load third-party fonts, analytics, or trackers on a page where users
  type server credentials. Same-origin assets only, matching the CSP in
  `next.config.mjs`.

## Open questions for implementation

- Exact upload cap to enforce in the UI (platform body limit minus
  base64 overhead) — pick a conservative number and state it in both
  the UI and README.
- Whether quick-action chips are fixed or user-editable within the tab
  (tab-only storage if editable; never persisted).
- Terminal scrollback size vs. mobile memory — start at 5,000 lines and
  tune from real use.

---

Design plan by Its2Pawan — [its2pawan.us.ci](https://its2pawan.us.ci) ·
[github.com/Its2Pawan](https://github.com/Its2Pawan)
