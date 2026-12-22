# WebSSH

A small browser-based SSH console for **your own VPS**. Open the page, enter
your server details, and run commands from any browser — no SSH client to
install, nothing to set up on the server.

Built with Next.js 14.2, React 18, [ssh2](https://github.com/mscdex/ssh2),
and [xterm.js](https://xtermjs.org/) for the terminal surface. It deploys
cleanly on Vercel.

**Author:** Its2Pawan · **HQ:** [its2pawan.us.ci](https://its2pawan.us.ci) ·
**GitHub:** [github.com/Its2Pawan](https://github.com/Its2Pawan)

> Read the [honest limits](#honest-limits) before you deploy. This is a
> command console, not a full interactive terminal — and on serverless
> hosting it cannot be one. It is great for checking on a server, running
> quick commands, and small file transfers. It will not replace a real SSH
> client for heavy work.

## Features

- **Connect with password or private key** — host, port, username, and
  either a password or a pasted private key (with passphrase if your key
  has one).
- **Terminal-style console** — an xterm.js surface with command history,
  so output looks and scrolls like a real terminal. A toolbar above it
  lets you change the font size, go fullscreen, and the terminal resizes
  to fit the window (handy on a phone in landscape). It is still
  command-per-request underneath — no live PTY — so read the
  [honest limits](#honest-limits) for what that rules out.
- **External keys bar** — Esc, Tab, Ctrl, arrows and the other keys a
  phone keyboard doesn't have, in a row under the terminal that scrolls
  sideways and sticks to the bottom of small screens. Ctrl is sticky:
  tap it once, it stays lit, and the next key goes out as the combo.
  This makes typing commands on mobile far less painful, but it does
  not turn the console into an interactive session — there is still no
  PTY on the other end for a keypress to interrupt.
- **File manager** — browse the server over the same SSH connection
  (SFTP) without dropping to `ls`. Search within the current folder,
  sort by name, size or date, select several files at once for bulk
  actions, preview images inline, change permissions (chmod), and zip
  a selection up for download. Upload and download still run into the
  platform size caps described below, so this is for config files and
  scripts, not backups.
- **Host fingerprint check** — on connect, the server's SSH host key
  fingerprint is shown to you so you can confirm you are really talking to
  your machine and not something sitting in between.
- **No server-side credential storage** — there is no database, no account
  system, and no saved connections on the server. Ever. See the
  [security model](#security-model).
- **Locked-down headers** — strict CSP, framing denied, HSTS, no-referrer,
  and a restrictive Permissions-Policy on every route, pages and API alike.

## How it works

Vercel serverless functions cannot hold a long-lived interactive SSH
session open for you. So WebSSH works **command-per-request**:

1. You type a command in the browser.
2. The browser sends the command — plus your connection details — over
   HTTPS to this app's own API route.
3. The API route opens a fresh SSH connection to your VPS, runs that one
   command, collects the output, and closes the connection.
4. The output comes back and is printed in the terminal surface.

Every command is its own short-lived SSH session. That design is what
makes this deployable on serverless hosting at all, and it is also where
all the limits below come from.

## Deploy on Vercel

You need a Vercel account and this code in a Git repository (or use the
Vercel CLI from a local copy).

1. Push this project to GitHub (or GitLab/Bitbucket).
2. In Vercel, choose **Add New → Project** and import the repository.
3. Framework preset: **Next.js** (Vercel detects it automatically). Leave
   the build and install commands at their defaults — `vercel.json` in
   this repo already pins them.
4. **Environment variables: none.** This app needs no server secrets, no
   API keys, and no database. If a deploy guide for a fork of this project
   asks you to paste your VPS password into an environment variable, stop —
   that defeats the entire security model.
5. Click **Deploy**. When it finishes, open the production URL.
6. Optional but recommended: attach your own domain under
   **Project → Settings → Domains**. Vercel issues the HTTPS certificate
   automatically. Only ever use this console over HTTPS.
7. First connection: verify the host fingerprint the app shows against
   the fingerprint from your VPS provider's panel or a trusted SSH client
   before you trust the session (see below).

One thing to know about function duration: `vercel.json` requests a
60-second max duration for the API routes. Whether you actually get the
full 60 seconds depends on your Vercel plan — if your plan caps functions
lower, long commands will be cut off sooner. That is a platform limit, not
a bug in the app.

## Local development

Requirements: Node.js 18.17 or newer.

```bash
npm install
npm run dev
```

Then open <http://localhost:3000>.

Other scripts:

```bash
npm run build       # production build
npm run start       # run the production build locally
npm run typecheck   # TypeScript, no emit
npm run lint        # Next.js lint
```

A note on local use: `http://localhost` is fine for development because
the traffic never leaves your machine. Do not expose a plain-HTTP copy of
this app on a network — your credentials would travel unencrypted. If you
self-host it anywhere reachable, put it behind HTTPS first.

## Security model

This app handles the keys to your server, so the model is kept as small
and boring as possible:

- **Nothing is stored on the server.** No database, no cookies with
  credentials, no logs of your commands or passwords written by this app.
  Each API request carries what it needs, uses it to open one SSH
  connection, and forgets it when the request ends.
- **The live session lives only in your browser tab.** Connection details
  are kept in `sessionStorage`, which is scoped to the tab and wiped when
  the tab closes; disconnecting clears them immediately.
- **Saved profiles live on your device only.** If you tick "Save this
  profile on this device", the name, host, port and username go into this
  browser's `localStorage` so the form autofills next visit, and a saved
  profile reconnects in one click. The password is saved only if you also
  tick that box — and then it is plain text in `localStorage`, readable by
  anyone who can open this browser profile, so leave it off on shared
  devices and let your browser's password manager autofill instead (the
  form uses standard `username` / `current-password` autocomplete).
  Private keys are never saved. Delete a profile any time from the saved
  list on the connect screen.
- **HTTPS only.** Credentials travel from your browser to the API route
  inside the TLS connection, then from the API route to your VPS inside
  the SSH connection. There is no plain-text leg — as long as you only
  open the deployed site over HTTPS and never bypass a certificate
  warning.
- **Host fingerprint check.** SSH protects you from man-in-the-middle
  attacks only if you verify the host key. The app surfaces the server's
  fingerprint so you can compare it with a value you got through a trusted
  channel (your provider's console, or `ssh-keygen -lf` on the server
  itself). If it ever changes unexpectedly, stop and investigate before
  typing anything sensitive.
- **Your VPS only.** Only connect to servers you own or are explicitly
  authorised to administer. This is a tool for managing your own machines,
  not for poking at other people's.
- **Prefer key authentication.** A dedicated SSH key (ideally one you can
  revoke) beats a password. Even better: create a limited user on the VPS
  for browser sessions instead of logging in as root.
- **Mind who can reach your deployment.** Anyone who can open your
  WebSSH URL can *try* to connect to a server through it — they still need
  valid credentials for that server, but an open deployment is an
  invitation for credential-stuffing noise against your VPS's SSH port.
  Keep the URL private, or put the deployment behind Vercel's deployment
  protection / your own access control. Also make sure your VPS firewall
  and fail2ban-style protections are doing their job.
- **Shared computers:** close the tab when you are done. `sessionStorage`
  is wiped with the tab, but an open tab on a shared machine is an open
  session.

What this model does **not** protect against: a compromised browser or
device, a malicious fork of this code, or a deployment someone else
controls. Only enter your credentials into a deployment you built from
source you trust.

## Honest limits

These are real constraints of running SSH through serverless functions.
They are stated plainly so you can decide if this tool fits your job:

- **No interactive PTY.** There is no persistent terminal session.
  Full-screen programs — `vim`, `nano`, `top`, `htop`, `less`, `tmux`,
  `screen` — will not work. Neither will anything that waits for typed
  input mid-command, including interactive password prompts (for example,
  a `sudo` that asks for a password). Use non-interactive forms instead:
  `sed`/`tee` for edits, `ps aux` instead of `top`, `systemctl status
  --no-pager`, flags like `-y` where a tool would otherwise ask.
- **No persistent shell state.** Each command runs in a fresh SSH
  session, so `cd`, exported variables, aliases, and shell functions do
  not carry over to the next command. Chain what you need into one line:
  `cd /var/www && git pull && npm run build`.
- **60-second ceiling per command.** API routes are configured for a
  60-second max duration (your Vercel plan may allow less). A command
  still running when the limit hits gets cut off, and its output may be
  lost. Long builds, big `apt upgrade` runs, and slow backups belong in a
  real SSH session — or start them detached on the server
  (`nohup ... > /tmp/job.log 2>&1 &`) and poll the log with short
  commands.
- **Background processes are fragile.** When the request ends, the SSH
  connection closes. Anything you started that is still attached to that
  session can be killed with it. Detach properly (`nohup`, `setsid`, or a
  systemd unit) if a process must outlive the command.
- **Upload and download caps.** Files move through the serverless
  request/response body, which Vercel caps at roughly 4.5 MB — and
  base64 encoding inflates data by about a third on top of that. Treat
  transfers as "small config files and scripts only", keep files well
  under the cap, and use a real SFTP client for anything bigger. Large
  command output is truncated by the same ceiling.
- **Output arrives when the command finishes**, not as a live stream.
  A command that prints progress for 30 seconds shows you everything at
  the end (or nothing, if it times out).
- **One command at a time**, per request. There is no multiplexing, no
  port forwarding, no jump-host/bastion support, and no agent forwarding.
- **Your VPS must be reachable from Vercel.** The SSH port has to accept
  connections from the internet (Vercel's egress IPs are not a fixed
  allowlist you can pin). If your server only allows SSH from your home
  IP, this app cannot reach it — and you should think carefully before
  loosening that rule. Key-only auth plus fail2ban is the safer way to
  have a reachable SSH port.

If you need a true interactive terminal in the browser, you want a
long-running server process (a small VPS or container running something
like ttyd, Wetty, or a WebSocket-to-SSH bridge) — not a serverless
deployment. This project deliberately trades that power for zero-server
hosting and zero credential storage.

## Project layout

```text
package.json       Next 14.2 · React 18 · ssh2 · @xterm/xterm + addon-fit
tsconfig.json      Strict TypeScript, @/* path alias
next.config.mjs    Security headers + ssh2 kept external to the bundle
vercel.json        Framework preset + 60s API function duration
DESIGN.md          UI/UX design plan for the console
```

## License

Personal project by Its2Pawan. Use it for your own servers; if you fork
it, keep the security model intact and the limits honest.

---

Made by **Its2Pawan** — [its2pawan.us.ci](https://its2pawan.us.ci) ·
[github.com/Its2Pawan](https://github.com/Its2Pawan)
