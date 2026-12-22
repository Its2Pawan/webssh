/**
 * Shared types for the WebSSH client.
 *
 * SessionInput is what the user enters in the connect form and what is sent
 * to the server (POST /api/exec) with every command. It carries credentials,
 * so it must only ever travel over HTTPS and must never be logged or stored
 * server-side. On the device, only a user-saved profile may persist (see
 * SavedProfile in app/page.tsx); private keys are never saved.
 */
export interface SessionInput {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

/**
 * Non-secret information about an established connection, safe to display
 * in the UI (status bar, terminal prompt, session list).
 */
export interface ConnectInfo {
  host: string;
  port: number;
  username: string;
  /** Remote home directory, e.g. "/home/ubuntu". Used as the initial cwd. */
  home?: string;
  /** Current remote working directory, if known. */
  cwd?: string;
  /** Remote login shell, e.g. "/bin/bash", if the server reports it. */
  shell?: string;
  /** Remote OS / banner string, if the server reports it. */
  os?: string;
  /** ISO timestamp of when the connection was established. */
  connectedAt?: string;
}

/** Body of POST /api/exec. */
export interface ExecRequest {
  session: SessionInput;
  command: string;
  cwd: string;
}

/** Response of POST /api/exec. `cwd` is the working directory after the command. */
export interface ExecResponse {
  stdout: string;
  stderr: string;
  code: number;
  cwd: string;
}
