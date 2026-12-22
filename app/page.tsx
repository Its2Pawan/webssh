"use client";

/**
 * WebSSH — connect form + console shell (worker 2/5, minions Astra/Bhairav/
 * Chitra/Dev/Ekta). SessionInput comes from lib/types.
 * The session lives ONLY in sessionStorage (never localStorage/cookies)
 * and Disconnect wipes it.
 */

import { FormEvent, useEffect, useState } from "react";
import TerminalPanel from "../components/TerminalPanel";
import FileManager from "../components/FileManager";
import type { SessionInput } from "../lib/types";

interface SessionMeta {
  fingerprint?: string;
  whoami?: string;
  hostname?: string;
  home?: string;
}

interface StoredSession {
  session: SessionInput;
  meta: SessionMeta;
}

const STORAGE_KEY = "webssh.session";

type AuthMethod = "password" | "key";
type Tab = "terminal" | "files";

function readStored(): StoredSession | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredSession;
    if (!parsed?.session?.host || !parsed?.session?.username) return null;
    return parsed;
  } catch {
    return null;
  }
}

export default function Home() {
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [username, setUsername] = useState("root");
  const [auth, setAuth] = useState<AuthMethod>("password");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [privateKey, setPrivateKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [showPassphrase, setShowPassphrase] = useState(false);

  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [insecure, setInsecure] = useState(false);

  const [active, setActive] = useState<StoredSession | null>(null);
  const [tab, setTab] = useState<Tab>("terminal");

  // Restore an in-tab session (sessionStorage dies with the tab).
  useEffect(() => {
    const stored = readStored();
    if (stored) setActive(stored);
    const { protocol, hostname } = window.location;
    setInsecure(
      protocol !== "https:" &&
        hostname !== "localhost" &&
        hostname !== "127.0.0.1",
    );
  }, []);

  async function onConnect(e: FormEvent) {
    e.preventDefault();
    setError(null);

    const cleanHost = host.trim();
    const cleanUser = username.trim();
    const portNum = Number.parseInt(port, 10);

    if (!cleanHost) return setError("Enter your server's host or IP address.");
    if (!cleanUser) return setError("Enter the SSH username.");
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)
      return setError("Port must be a number between 1 and 65535 (SSH is usually 22).");
    if (auth === "password" && !password)
      return setError("Enter the password, or switch to Private key.");
    if (auth === "key" && !privateKey.trim())
      return setError("Paste your private key, or switch to Password.");

    const session: SessionInput = {
      host: cleanHost,
      port: portNum,
      username: cleanUser,
      ...(auth === "password"
        ? { password }
        : {
            privateKey: privateKey.trim(),
            ...(passphrase ? { passphrase } : {}),
          }),
    };

    setConnecting(true);
    try {
      const res = await fetch("/api/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session }),
      });
      const data = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;

      if (!res.ok || data?.ok === false) {
        const msg =
          (typeof data?.error === "string" && data.error) ||
          (typeof data?.message === "string" && data.message) ||
          `Connection failed (HTTP ${res.status}). Check host, port and credentials, then try again.`;
        setError(msg);
        return;
      }

      const meta: SessionMeta = {
        fingerprint:
          (typeof data?.fingerprint === "string" && data.fingerprint) ||
          (typeof data?.hostFingerprint === "string" &&
            data.hostFingerprint) ||
          undefined,
        whoami:
          (typeof data?.whoami === "string" && data.whoami) ||
          (typeof data?.user === "string" && data.user) ||
          undefined,
        hostname:
          (typeof data?.hostname === "string" && data.hostname) ||
          (typeof data?.hostName === "string" && data.hostName) ||
          undefined,
        home:
          (typeof data?.home === "string" && data.home) || undefined,
      };

      const stored: StoredSession = { session, meta };
      try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
      } catch {
        /* storage unavailable — session still works for this page view */
      }
      setActive(stored);
      setTab("terminal");
      // Don't keep secrets sitting in form state once connected.
      setPassword("");
      setPrivateKey("");
      setPassphrase("");
    } catch {
      setError(
        "Could not reach the WebSSH server. Check your connection and try again.",
      );
    } finally {
      setConnecting(false);
    }
  }

  function onDisconnect() {
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
    setActive(null);
    setTab("terminal");
    setError(null);
    setPassword("");
    setPrivateKey("");
    setPassphrase("");
  }

  const who = active?.meta.whoami || active?.session.username;
  const where =
    active?.meta.hostname ||
    (active ? `${active.session.host}:${active.session.port}` : "");

  return (
    <div className="ws-shell">
      <main className={`ws-main${active ? " ws-main--console" : ""}`}>
        <header className="ws-topbar">
          <div className="ws-brand">
            <span className="ws-brand__mark">
              <span className="ws-prompt">~/</span>webssh
            </span>
            <span className="ws-brand__tag">browser ssh console</span>
          </div>
          <span
            className={`ws-status${active ? " ws-status--live" : ""}`}
            role="status"
          >
            <span className="ws-status__dot" aria-hidden="true" />
            {active ? (
              <span className="ws-status__target">
                connected · {who}@{where}
              </span>
            ) : (
              "not connected"
            )}
          </span>
        </header>

        {insecure && (
          <div className="ws-alert" role="alert" style={{ marginBottom: 18 }}>
            <strong>Not HTTPS</strong>
            This page is not served over HTTPS, so your credentials would travel
            unencrypted. Do not connect from here — open WebSSH over HTTPS
            first.
          </div>
        )}

        {!active ? (
          <>
            <div className="ws-intro">
              <h1>
                Your VPS, <span className="ws-hl">one tab away.</span>
              </h1>
              <p>
                Full terminal and file manager for your own server, straight
                from the browser. No client to install, nothing to configure
                on the server beyond SSH itself.
              </p>
            </div>

            <div className="ws-connect">
              <section className="ws-card" aria-labelledby="connect-title">
                <div className="ws-card__head">
                  <h2 className="ws-card__title" id="connect-title">
                    New connection
                  </h2>
                </div>

                <form className="ws-form" onSubmit={onConnect} noValidate>
                  <div className="ws-row">
                    <div className="ws-field">
                      <label className="ws-label" htmlFor="ws-host">
                        Host / IP
                      </label>
                      <input
                        id="ws-host"
                        className="ws-input"
                        type="text"
                        inputMode="url"
                        autoComplete="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        placeholder="203.0.113.10 or vps.example.com"
                        value={host}
                        onChange={(e) => setHost(e.target.value)}
                        required
                      />
                    </div>
                    <div className="ws-field">
                      <label className="ws-label" htmlFor="ws-port">
                        Port
                      </label>
                      <input
                        id="ws-port"
                        className="ws-input"
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={65535}
                        value={port}
                        onChange={(e) => setPort(e.target.value)}
                        required
                      />
                    </div>
                  </div>

                  <div className="ws-field">
                    <label className="ws-label" htmlFor="ws-username">
                      Username
                    </label>
                    <input
                      id="ws-username"
                      className="ws-input"
                      type="text"
                      autoComplete="username"
                      autoCapitalize="off"
                      spellCheck={false}
                      placeholder="root"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      required
                    />
                  </div>

                  <div
                    className="ws-segmented"
                    role="group"
                    aria-label="Authentication method"
                  >
                    <button
                      type="button"
                      aria-pressed={auth === "password"}
                      onClick={() => setAuth("password")}
                    >
                      Password
                    </button>
                    <button
                      type="button"
                      aria-pressed={auth === "key"}
                      onClick={() => setAuth("key")}
                    >
                      Private key
                    </button>
                  </div>

                  {auth === "password" ? (
                    <div className="ws-field">
                      <label className="ws-label" htmlFor="ws-password">
                        Password
                      </label>
                      <div className="ws-input-wrap">
                        <input
                          id="ws-password"
                          className="ws-input"
                          type={showPassword ? "text" : "password"}
                          autoComplete="current-password"
                          placeholder="Server password"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                        />
                        <button
                          type="button"
                          className="ws-show-btn"
                          onClick={() => setShowPassword((v) => !v)}
                          aria-label={
                            showPassword ? "Hide password" : "Show password"
                          }
                        >
                          {showPassword ? "hide" : "show"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="ws-field">
                        <label className="ws-label" htmlFor="ws-key">
                          Private key
                          <span className="ws-label__hint">
                            PEM / OpenSSH format
                          </span>
                        </label>
                        <textarea
                          id="ws-key"
                          className="ws-textarea"
                          autoComplete="off"
                          autoCapitalize="off"
                          spellCheck={false}
                          placeholder={
                            "-----BEGIN OPENSSH PRIVATE KEY-----\n…\n-----END OPENSSH PRIVATE KEY-----"
                          }
                          value={privateKey}
                          onChange={(e) => setPrivateKey(e.target.value)}
                        />
                      </div>
                      <div className="ws-field">
                        <label className="ws-label" htmlFor="ws-passphrase">
                          Key passphrase
                          <span className="ws-label__hint">
                            optional — only if the key has one
                          </span>
                        </label>
                        <div className="ws-input-wrap">
                          <input
                            id="ws-passphrase"
                            className="ws-input"
                            type={showPassphrase ? "text" : "password"}
                            autoComplete="off"
                            placeholder="Passphrase"
                            value={passphrase}
                            onChange={(e) => setPassphrase(e.target.value)}
                          />
                          <button
                            type="button"
                            className="ws-show-btn"
                            onClick={() => setShowPassphrase((v) => !v)}
                            aria-label={
                              showPassphrase
                                ? "Hide passphrase"
                                : "Show passphrase"
                            }
                          >
                            {showPassphrase ? "hide" : "show"}
                          </button>
                        </div>
                      </div>
                    </>
                  )}

                  {error && (
                    <div className="ws-alert ws-alert--error" role="alert">
                      <strong>Connection failed</strong>
                      {error}
                    </div>
                  )}

                  <button
                    type="submit"
                    className="ws-btn ws-btn--primary"
                    disabled={connecting}
                  >
                    {connecting ? (
                      <>
                        <span className="ws-spinner" aria-hidden="true" />
                        Connecting…
                      </>
                    ) : (
                      "Connect →"
                    )}
                  </button>
                </form>
              </section>

              <aside className="ws-notes" aria-label="Security notes">
                <div className="ws-note">
                  <h2>How your credentials are handled</h2>
                  <ul>
                    <li>
                      Your password / key is <strong>not stored on the
                      server</strong> — it is used only to open the SSH
                      connection for your requests.
                    </li>
                    <li>
                      In this browser it lives only in{" "}
                      <code>sessionStorage</code>, which is wiped when you
                      close the tab or press Disconnect. Never in cookies or
                      long-term storage.
                    </li>
                    <li>
                      After connecting, check the host fingerprint shown above
                      the terminal against your server&apos;s real fingerprint
                      before trusting the session.
                    </li>
                  </ul>
                </div>
                <div className="ws-note">
                  <h2>Before you connect</h2>
                  <ul>
                    <li>
                      Use this <strong>only for your own VPS</strong> or a
                      server you are authorised to administer.
                    </li>
                    <li>
                      Only ever use WebSSH over <strong>HTTPS</strong> — on
                      plain HTTP anyone on the network could read your
                      credentials.
                    </li>
                    <li>
                      A private key is safer than a password. Prefer key auth
                      where you can.
                    </li>
                  </ul>
                </div>
              </aside>
            </div>
          </>
        ) : (
          <>
            <section className="ws-sessionbar" aria-label="Session">
              <div className="ws-sessionbar__id">
                <span className="ws-sessionbar__who">
                  {who}
                  <span className="ws-at">@</span>
                  {where}
                  {active.meta.hostname && (
                    <span className="ws-at">
                      {" "}
                      ({active.session.host}:{active.session.port})
                    </span>
                  )}
                </span>
                {active.meta.fingerprint ? (
                  <span className="ws-sessionbar__fp">
                    <span className="ws-fp-label">host fingerprint</span>{" "}
                    {active.meta.fingerprint}
                  </span>
                ) : (
                  <span className="ws-sessionbar__fp">
                    host fingerprint not reported by server
                  </span>
                )}
              </div>
              <button
                type="button"
                className="ws-btn ws-btn--ghost"
                onClick={onDisconnect}
              >
                Disconnect
              </button>
            </section>

            <div className="ws-tabs" role="tablist" aria-label="Console">
              <button
                type="button"
                role="tab"
                id="ws-tab-terminal"
                aria-selected={tab === "terminal"}
                aria-controls="ws-panel-terminal"
                className="ws-tab"
                onClick={() => setTab("terminal")}
              >
                Terminal
              </button>
              <button
                type="button"
                role="tab"
                id="ws-tab-files"
                aria-selected={tab === "files"}
                aria-controls="ws-panel-files"
                className="ws-tab"
                onClick={() => setTab("files")}
              >
                Files
              </button>
            </div>

            {tab === "terminal" ? (
              <div
                className="ws-panel"
                role="tabpanel"
                id="ws-panel-terminal"
                aria-labelledby="ws-tab-terminal"
              >
                <TerminalPanel session={active.session} home={active.meta.home} />
              </div>
            ) : (
              <div
                className="ws-panel"
                role="tabpanel"
                id="ws-panel-files"
                aria-labelledby="ws-tab-files"
              >
                <FileManager session={active.session} />
              </div>
            )}
          </>
        )}
      </main>

      <footer className="ws-footer">
        webssh · your server, your keys — nothing stored server-side
      </footer>
    </div>
  );
}
