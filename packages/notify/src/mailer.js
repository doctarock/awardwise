/**
 * Provider-neutral email delivery (ADR-0013).
 *
 *   disabled  nothing is sent; deliveries are recorded as suppressed
 *   file      development only: each message is written as an .eml file under
 *             MAIL_FILE_PATH (it may contain single-use links, so production
 *             refuses this driver)
 *   smtp      any SMTP submission service (RFC 5321) with STARTTLS or implicit TLS
 *
 * Interface: { driver, enabled, send({ to, subject, text }) → { messageId } }.
 * send() throws SmtpError (or another Error); `permanent: true` means retrying
 * cannot help.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { buildMessage, parseMailbox } from './message.js';
import { sendSmtp } from './smtp.js';

/**
 * @param {object} config validated configuration
 * @param {{ tlsOptions?: object }} [options] test hooks (e.g. a CA for a local test server)
 */
export function createMailer(config, { tlsOptions } = {}) {
  if (config.MAIL_DRIVER === 'disabled') {
    return {
      driver: 'disabled',
      enabled: false,
      async send() {
        throw Object.assign(new Error('Email delivery is disabled.'), { permanent: true });
      },
    };
  }
  const from = parseMailbox(config.MAIL_FROM);
  const clientName = new URL(config.PUBLIC_BASE_URL).hostname;

  if (config.MAIL_DRIVER === 'file') {
    const dir = path.resolve(config.MAIL_FILE_PATH);
    return {
      driver: 'file',
      enabled: true,
      async send({ to, subject, text }) {
        const { messageId, data } = buildMessage({ from, to, subject, text });
        await mkdir(dir, { recursive: true });
        const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.eml`;
        const tmp = path.join(dir, `${name}.tmp`);
        await writeFile(tmp, data, { mode: 0o600, flag: 'wx' });
        await rename(tmp, path.join(dir, name));
        return { messageId };
      },
    };
  }

  if (config.MAIL_DRIVER === 'smtp') {
    const options = {
      host: config.MAIL_SMTP_HOST,
      port: config.MAIL_SMTP_PORT,
      tls: config.MAIL_SMTP_TLS,
      user: config.MAIL_SMTP_USER || undefined,
      password: config.MAIL_SMTP_PASSWORD || undefined,
      timeoutMs: config.MAIL_SMTP_TIMEOUT_MS,
      clientName,
      tlsOptions,
    };
    return {
      driver: 'smtp',
      enabled: true,
      async send({ to, subject, text }) {
        const { messageId, data } = buildMessage({ from, to, subject, text });
        await sendSmtp(options, { from: from.address, to, data });
        return { messageId };
      },
    };
  }

  throw new Error(`Unsupported mail driver: ${config.MAIL_DRIVER}`);
}
