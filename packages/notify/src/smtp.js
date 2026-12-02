/**
 * Minimal SMTP submission client (RFC 5321, RFC 3207 STARTTLS, RFC 4954
 * AUTH PLAIN) on node:net / node:tls. It sends one message per connection.
 *
 * Security:
 * - TLS is either implicit (port 465) or STARTTLS (port 587), with
 *   certificate verification. With STARTTLS, a server that does not offer
 *   it is refused, so a downgrade cannot strip encryption.
 * - Credentials are never sent over an unencrypted connection.
 * - Errors carry the SMTP reply code and the stage, never the server's reply
 *   text (which can echo addresses) or the credentials.
 */
import net from 'node:net';
import tls from 'node:tls';
import { dotStuff } from './message.js';

export class SmtpError extends Error {
  /** @param {string} message @param {{ code?: number, permanent?: boolean }} [info] */
  constructor(message, { code, permanent = false } = {}) {
    super(message);
    this.name = 'SmtpError';
    this.code = code;
    this.permanent = permanent;
  }
}

class ReplyReader {
  constructor() {
    this.buffer = '';
    this.lines = [];
    this.replies = [];
    this.waiters = [];
    this.failure = null;
  }

  attach(socket) {
    this.detach();
    this.socket = socket;
    this.onData = (chunk) => this.push(chunk);
    this.onError = (err) => this.fail(new SmtpError(`SMTP connection error (${err.code ?? err.name})`));
    this.onClose = () => this.fail(new SmtpError('SMTP connection closed unexpectedly'));
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  detach() {
    if (!this.socket) return;
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    this.socket = null;
  }

  push(chunk) {
    this.buffer += chunk.toString('latin1');
    if (this.buffer.length > 64 * 1024) return this.fail(new SmtpError('SMTP reply too long'));
    let i;
    while ((i = this.buffer.indexOf('\r\n')) >= 0) {
      const line = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 2);
      this.lines.push(line);
      if (!/^\d{3}-/.test(line)) {
        const code = Number(line.slice(0, 3));
        const reply = { code: Number.isInteger(code) ? code : 0, lines: this.lines.map((l) => l.slice(4)) };
        this.lines = [];
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(reply);
        else this.replies.push(reply);
      }
    }
  }

  fail(err) {
    if (this.failure) return;
    this.failure = err;
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  next(timeoutMs, stage) {
    if (this.replies.length) return Promise.resolve(this.replies.shift());
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.resolve !== done);
        reject(new SmtpError(`SMTP timed out waiting for the ${stage} reply`));
      }, timeoutMs);
      const done = (reply) => {
        clearTimeout(timer);
        resolve(reply);
      };
      this.waiters.push({ resolve: done, reject: (e) => { clearTimeout(timer); reject(e); } });
    });
  }
}

function connect(options, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = options.secure
      ? tls.connect({ host: options.host, port: options.port, servername: net.isIP(options.host) ? undefined : options.host, ...options.tlsOptions })
      : net.connect({ host: options.host, port: options.port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new SmtpError('SMTP connection timed out'));
    }, timeoutMs);
    socket.once(options.secure ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      socket.off('error', onError);
      resolve(socket);
    });
    const onError = (err) => {
      clearTimeout(timer);
      reject(new SmtpError(`SMTP connection failed (${err.code ?? err.name})`));
    };
    socket.once('error', onError);
  });
}

function upgrade(socket, options, timeoutMs) {
  socket.on('error', () => {}); // errors surface on the TLS socket that wraps it
  return new Promise((resolve, reject) => {
    const secure = tls.connect({
      socket,
      servername: net.isIP(options.host) ? undefined : options.host,
      ...options.tlsOptions,
    });
    const timer = setTimeout(() => {
      secure.destroy();
      reject(new SmtpError('SMTP TLS negotiation timed out'));
    }, timeoutMs);
    secure.once('secureConnect', () => {
      clearTimeout(timer);
      secure.off('error', onError);
      resolve(secure);
    });
    const onError = (err) => {
      clearTimeout(timer);
      reject(new SmtpError(`SMTP TLS negotiation failed (${err.code ?? err.name})`));
    };
    secure.once('error', onError);
  });
}

/**
 * Send one message.
 * @param {{ host: string, port: number, tls: 'starttls'|'implicit'|'none', user?: string, password?: string,
 *           timeoutMs?: number, clientName?: string, tlsOptions?: object }} options
 * @param {{ from: string, to: string, data: string }} envelope  data: the complete message with CRLF line endings
 * @returns {Promise<{ code: number }>}
 */
export async function sendSmtp(options, { from, to, data }) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const clientName = options.clientName ?? 'localhost';
  if (/[\r\n<>]/.test(from) || /[\r\n<>]/.test(to)) throw new SmtpError('Invalid envelope address', { permanent: true });
  if (options.user && options.tls === 'none') {
    throw new SmtpError('Refusing to send SMTP credentials over an unencrypted connection', { permanent: true });
  }

  const reader = new ReplyReader();
  let socket = await connect({ ...options, secure: options.tls === 'implicit' }, timeoutMs);
  reader.attach(socket);
  const write = (line) => socket.write(`${line}\r\n`);
  const expect = async (stage, ok) => {
    const reply = await reader.next(timeoutMs, stage);
    if (!ok.includes(reply.code)) {
      throw new SmtpError(`SMTP ${stage} was refused (${reply.code})`, { code: reply.code, permanent: reply.code >= 500 && reply.code < 600 });
    }
    return reply;
  };

  try {
    await expect('greeting', [220]);
    write(`EHLO ${clientName}`);
    let ehlo = await expect('EHLO', [250]);
    const offers = (reply, word) => reply.lines.some((l) => l.toUpperCase().split(/\s+/)[0] === word);

    if (options.tls === 'starttls') {
      if (!offers(ehlo, 'STARTTLS')) throw new SmtpError('The SMTP server does not offer STARTTLS', { permanent: true });
      write('STARTTLS');
      await expect('STARTTLS', [220]);
      reader.detach();
      socket = await upgrade(socket, options, timeoutMs);
      reader.attach(socket);
      write(`EHLO ${clientName}`);
      ehlo = await expect('EHLO', [250]);
    }

    if (options.user) {
      const auth = ehlo.lines.find((l) => l.toUpperCase().startsWith('AUTH'));
      if (!auth || !/\bPLAIN\b/i.test(auth)) throw new SmtpError('The SMTP server does not offer AUTH PLAIN', { permanent: true });
      write(`AUTH PLAIN ${Buffer.from(`\u0000${options.user}\u0000${options.password ?? ''}`, 'utf8').toString('base64')}`);
      await expect('AUTH', [235]);
    }

    write(`MAIL FROM:<${from}>`);
    await expect('MAIL FROM', [250]);
    write(`RCPT TO:<${to}>`);
    await expect('RCPT TO', [250, 251]);
    write('DATA');
    await expect('DATA', [354]);
    socket.write(`${dotStuff(data)}.\r\n`);
    const accepted = await expect('message', [250]);
    write('QUIT');
    await reader.next(timeoutMs, 'QUIT').catch(() => {});
    return { code: accepted.code };
  } finally {
    reader.detach();
    socket.on('error', () => {}); // a late reset after we are done must not crash the process
    socket.destroy();
  }
}
