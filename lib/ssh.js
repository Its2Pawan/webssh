import { Client } from 'ssh2';

/**
 * Shared SSH helpers for the API route and the WebSocket server.
 * Credentials are used for a single connection and never stored.
 */

export function validateCredentials(input) {
  const host = String(input?.host || '').trim();
  const username = String(input?.username || 'root').trim() || 'root';
  const port = Number(input?.port || 22);
  const password = input?.password ? String(input.password) : '';
  const privateKey = input?.privateKey ? String(input.privateKey) : '';
  const passphrase = input?.passphrase ? String(input.passphrase) : '';

  if (!host || host.length > 255 || /\s/.test(host)) {
    throw new Error('Enter a valid server IP address or hostname.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Port must be a number between 1 and 65535.');
  }
  if (!username || username.length > 64 || /\s/.test(username)) {
    throw new Error('Enter a valid username.');
  }
  if (!password && !privateKey) {
    throw new Error('Enter a password or paste a private key.');
  }
  if (privateKey && privateKey.indexOf('PRIVATE KEY') === -1) {
    throw new Error('That does not look like a private key (missing PRIVATE KEY header).');
  }
  return { host, port, username, password, privateKey, passphrase };
}

export function connectSsh(creds) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { conn.end(); } catch {}
      reject(friendlyError(err, creds));
    };
    conn.on('ready', () => {
      if (settled) return;
      settled = true;
      resolve(conn);
    });
    conn.on('error', fail);
    // Many servers (cloud VMs, some distros) only offer keyboard-interactive.
    conn.on('keyboard-interactive', (name, instructions, lang, prompts, finish) => {
      finish(prompts.map(() => creds.password || ''));
    });
    const config = {
      host: creds.host,
      port: creds.port,
      username: creds.username,
      readyTimeout: 15000,
      keepaliveInterval: 10000,
      tryKeyboard: true,
    };
    if (creds.privateKey) {
      config.privateKey = creds.privateKey;
      if (creds.passphrase) config.passphrase = creds.passphrase;
    } else {
      config.password = creds.password;
    }
    try {
      conn.connect(config);
    } catch (err) {
      fail(err);
    }
  });
}

function friendlyError(err, creds) {
  const msg = String(err?.message || err || 'SSH connection failed.');
  if (/authentication|auth/i.test(msg)) {
    return new Error('Authentication failed for ' + creds.username + '@' + creds.host + '. Check the password or private key.');
  }
  if (/ECONNREFUSED/i.test(msg)) {
    return new Error('Connection refused by ' + creds.host + ':' + creds.port + '. Is SSH running on that port?');
  }
  if (/ETIMEDOUT|timed out/i.test(msg)) {
    return new Error('Connection to ' + creds.host + ':' + creds.port + ' timed out. Check the IP and firewall.');
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) {
    return new Error('Could not resolve host "' + creds.host + '".');
  }
  return new Error(msg);
}

export function execCommand(conn, command, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Command timed out after ' + Math.round(timeoutMs / 1000) + 's.')), timeoutMs);
    conn.exec(command, (err, stream) => {
      if (err) { clearTimeout(timer); return reject(err); }
      let stdout = '';
      let stderr = '';
      stream.on('data', (d) => { stdout += d.toString('utf8'); });
      stream.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      stream.on('close', (code) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, code: code ?? 0 });
      });
    });
  });
}

export function openSftp(conn) {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
  });
}

export function sftpCall(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    sftp[method](...args, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

/** Quote a value for safe use inside a POSIX shell command. */
export function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

export function checkAccessToken(request, body) {
  const expected = process.env.WEBSSH_ACCESS_TOKEN;
  if (!expected) return;
  const given =
    request?.headers?.get?.('x-access-token') || body?.accessToken || '';
  if (given !== expected) {
    const err = new Error('Invalid or missing access token for this deployment.');
    err.status = 401;
    throw err;
  }
}
