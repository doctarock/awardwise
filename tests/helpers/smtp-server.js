/**
 * In-process SMTP server for tests (no network beyond 127.0.0.1).
 * Supports EHLO, STARTTLS, implicit TLS, AUTH PLAIN, MAIL, RCPT, DATA, QUIT,
 * and scripted refusals. Records every accepted message.
 */
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';

const TLS_DIR = new URL('../fixtures/tls/', import.meta.url);
export const TEST_CERT = readFileSync(new URL('localhost.crt', TLS_DIR));
const TEST_KEY = readFileSync(new URL('localhost.key', TLS_DIR));

/**
 * @param {{ starttls?: boolean, implicit?: boolean, auth?: { user: string, password: string },
 *           refuse?: Record<string, number>, silentAt?: string }} [options]
 *   refuse: command → reply code to send instead of success (e.g. { RCPT: 550 })
 *   silentAt: a command after which the server stops replying (timeouts)
 */
export async function startSmtpServer(options = {}) {
  const messages = [];
  const transcripts = [];
  const sockets = new Set();
  const secureContext = tls.createSecureContext({ cert: TEST_CERT, key: TEST_KEY });

  function session(rawSocket, alreadySecure) {
    let socket = rawSocket;
    let secure = alreadySecure;
    let authed = false;
    let envelope = { from: null, to: [] };
    let inData = false;
    let data = '';
    let buffer = '';
    const transcript = [];
    transcripts.push(transcript);
    sockets.add(rawSocket);
    rawSocket.on('close', () => sockets.delete(rawSocket));
    rawSocket.on('error', () => {});
    const send = (line) => socket.write(`${line}\r\n`);
    const refusal = (cmd) => options.refuse?.[cmd];

    function onLine(line) {
      if (inData) {
        if (line === '.') {
          inData = false;
          const code = refusal('MESSAGE');
          if (code) return send(`${code} refused`);
          messages.push({ ...envelope, data: data.replace(/^\.\./gm, '.'), secure, authed });
          envelope = { from: null, to: [] };
          data = '';
          return send('250 2.0.0 Ok: queued as TEST');
        }
        data += `${line}\r\n`;
        return;
      }
      transcript.push(line.startsWith('AUTH') ? 'AUTH ***' : line);
      const cmd = line.split(/[\s:]/)[0].toUpperCase();
      if (options.silentAt === cmd) return;
      const code = refusal(cmd);
      if (code) return send(`${code} refused`);
      switch (cmd) {
        case 'EHLO': {
          const caps = ['250-localhost'];
          if (options.starttls && !secure) caps.push('250-STARTTLS');
          if (options.auth && secure) caps.push('250-AUTH PLAIN');
          caps.push('250 8BITMIME');
          return socket.write(caps.map((c) => `${c}\r\n`).join(''));
        }
        case 'STARTTLS': {
          if (!options.starttls || secure) return send('454 not available');
          send('220 Ready to start TLS');
          socket.removeAllListeners('data');
          const upgraded = new tls.TLSSocket(socket, { isServer: true, secureContext });
          upgraded.on('error', () => {});
          upgraded.on('data', onData);
          socket = upgraded;
          secure = true;
          return undefined;
        }
        case 'AUTH': {
          const encoded = line.split(/\s+/)[2] ?? '';
          const [, user, password] = Buffer.from(encoded, 'base64').toString('utf8').split('\u0000');
          if (options.auth && user === options.auth.user && password === options.auth.password) {
            authed = true;
            return send('235 2.7.0 Authentication successful');
          }
          return send('535 5.7.8 Authentication failed');
        }
        case 'MAIL':
          if (options.auth && !authed) return send('530 5.7.0 Authentication required');
          envelope.from = /<([^>]*)>/.exec(line)?.[1] ?? null;
          return send('250 2.1.0 Ok');
        case 'RCPT':
          envelope.to.push(/<([^>]*)>/.exec(line)?.[1] ?? null);
          return send('250 2.1.5 Ok');
        case 'DATA':
          inData = true;
          return send('354 End data with <CR><LF>.<CR><LF>');
        case 'QUIT':
          send('221 2.0.0 Bye');
          return socket.end();
        default:
          return send('502 5.5.2 Command not recognised');
      }
    }

    function onData(chunk) {
      buffer += chunk.toString('utf8');
      let i;
      while ((i = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        onLine(line);
      }
    }

    socket.on('data', onData);
    send('220 localhost ESMTP test');
  }

  const server = options.implicit
    ? tls.createServer({ cert: TEST_CERT, key: TEST_KEY }, (s) => session(s, true))
    : net.createServer((s) => session(s, false));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    messages,
    transcripts,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}
