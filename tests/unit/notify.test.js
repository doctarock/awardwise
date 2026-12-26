/**
 * Email building, the SMTP client (against an in-process server on 127.0.0.1),
 * mail configuration and the notification catalogue. Addresses are SYNTHETIC.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '#platform/config.js';
import { buildMessage, dotStuff, encodeHeaderText, formatMailbox, parseMailbox } from '#notify/message.js';
import { sendSmtp, SmtpError } from '#notify/smtp.js';
import { createMailer } from '#notify/mailer.js';
import { kindsFor, NOTIFICATION_KINDS } from '#notify/kinds.js';
import { notificationEmailText } from '#notify/delivery.js';
import { PERMISSIONS } from '#organisations/permissions.js';
import { startSmtpServer, TEST_CERT } from '../helpers/smtp-server.js';

const FROM = { name: 'AwardWise', address: 'no-reply@example.test' };
const decodeBody = (data) => Buffer.from(data.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
const header = (data, name) => data.split('\r\n\r\n')[0].split('\r\n').find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));

describe('messages', () => {
  test('mailboxes are parsed strictly', () => {
    assert.deepEqual(parseMailbox('AwardWise <no-reply@example.test>'), { name: 'AwardWise', address: 'no-reply@example.test' });
    assert.deepEqual(parseMailbox('"Award Wise" <a@example.test>'), { name: 'Award Wise', address: 'a@example.test' });
    assert.deepEqual(parseMailbox('a@example.test'), { name: null, address: 'a@example.test' });
    for (const bad of ['nope', 'a@b', 'x <a@example.test>\r\nBcc: v@example.test', 'a@example.test, b@example.test', 'Name <a@example.test', '<>']) {
      assert.throws(() => parseMailbox(bad), undefined, bad);
    }
  });

  test('headers cannot be injected through the subject or a display name', () => {
    const { data } = buildMessage({ from: { name: 'Evil\r\nBcc: x@example.test', address: 'a@example.test' }, to: 'b@example.test', subject: 'Hi\r\nBcc: victim@example.test', text: 'x' });
    const head = data.split('\r\n\r\n')[0].split('\r\n');
    assert.ok(!head.some((l) => /^bcc:/i.test(l)), 'no injected header line');
    assert.equal(header(data, 'Subject'), 'Subject: Hi Bcc: victim@example.test');
    assert.throws(() => buildMessage({ from: FROM, to: 'b@example.test\r\nBcc: v@example.test', subject: 's', text: 't' }));
  });

  test('non-ASCII header text is RFC 2047 encoded in words of at most 75 characters', () => {
    const subject = 'Pay rates for Māori and Torres Strait Islander employees — ' + 'é'.repeat(60);
    const encoded = encodeHeaderText(subject);
    const words = encoded.split('\r\n ');
    assert.ok(words.length > 1);
    for (const w of words) {
      assert.match(w, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
      assert.ok(w.length <= 75, w);
    }
    const decoded = words.map((w) => Buffer.from(w.slice(10, -2), 'base64').toString('utf8')).join('');
    assert.equal(decoded, subject);
    assert.equal(formatMailbox({ name: 'Plain "quoted"', address: 'a@example.test' }), '"Plain \\"quoted\\"" <a@example.test>');
  });

  test('the body is UTF-8 base64 in lines of at most 76 characters, with CRLF line endings', () => {
    const text = 'Line one\nLine two — ünïcode\n.leading dot\n' + 'x'.repeat(300);
    const { data, messageId } = buildMessage({ from: FROM, to: 'b@example.test', subject: 'Test', text, date: new Date('2026-11-25T00:00:00Z') });
    assert.match(messageId, /^<[0-9a-f-]{36}@example\.test>$/);
    assert.equal(header(data, 'Date'), 'Date: Wed, 25 Nov 2026 00:00:00 GMT');
    assert.equal(header(data, 'Content-Type'), 'Content-Type: text/plain; charset=utf-8');
    assert.equal(header(data, 'Auto-Submitted'), 'Auto-Submitted: auto-generated');
    for (const line of data.split('\r\n\r\n')[1].split('\r\n').filter(Boolean)) assert.ok(line.length <= 76);
    assert.ok(!/(^|[^\r])\n/.test(data), 'only CRLF line endings');
    assert.equal(decodeBody(data), text.replace(/\n/g, '\r\n'));
  });

  test('dot-stuffing doubles a leading dot on every line', () => {
    assert.equal(dotStuff('.a\r\nb\r\n.c\r\n'), '..a\r\nb\r\n..c\r\n');
  });

  test('notification emails link to the same origin and to the email settings', () => {
    const text = notificationEmailText({ title: 'T', body: 'B', link: '/admin/#/versions/1' }, 'https://app.example.test/some/path');
    assert.match(text, /^T\n\nB\n\nOpen it in AwardWise: https:\/\/app\.example\.test\/admin\/#\/versions\/1\n/);
    assert.match(text, /https:\/\/app\.example\.test\/account\/#\/notifications/);
  });
});

describe('SMTP client', () => {
  const tlsOptions = { ca: TEST_CERT };
  const message = () => buildMessage({ from: FROM, to: 'person@example.test', subject: 'Hello', text: 'Body\n.with a dot line' });

  test('delivers over STARTTLS with AUTH PLAIN and certificate verification', async () => {
    const server = await startSmtpServer({ starttls: true, auth: { user: 'u', password: 'synthetic-secret' } });
    try {
      const m = message();
      await sendSmtp({ host: 'localhost', port: server.port, tls: 'starttls', user: 'u', password: 'synthetic-secret', tlsOptions, timeoutMs: 5000 },
        { from: FROM.address, to: 'person@example.test', data: m.data });
      assert.equal(server.messages.length, 1);
      const [got] = server.messages;
      assert.equal(got.secure, true);
      assert.equal(got.authed, true);
      assert.equal(got.from, FROM.address);
      assert.deepEqual(got.to, ['person@example.test']);
      assert.equal(got.data, m.data);
      assert.deepEqual(server.transcripts[0], ['EHLO localhost', 'STARTTLS', 'EHLO localhost', 'AUTH ***', `MAIL FROM:<${FROM.address}>`, 'RCPT TO:<person@example.test>', 'DATA', 'QUIT']);
    } finally {
      await server.close();
    }
  });

  test('delivers over implicit TLS', async () => {
    const server = await startSmtpServer({ implicit: true });
    try {
      await sendSmtp({ host: 'localhost', port: server.port, tls: 'implicit', tlsOptions, timeoutMs: 5000 }, { from: FROM.address, to: 'person@example.test', data: message().data });
      assert.equal(server.messages[0].secure, true);
    } finally {
      await server.close();
    }
  });

  test('refuses a server that does not offer STARTTLS (no silent downgrade)', async () => {
    const server = await startSmtpServer({ starttls: false });
    try {
      await assert.rejects(
        sendSmtp({ host: 'localhost', port: server.port, tls: 'starttls', tlsOptions, timeoutMs: 5000 }, { from: FROM.address, to: 'person@example.test', data: message().data }),
        (err) => err instanceof SmtpError && err.permanent && /STARTTLS/.test(err.message),
      );
      assert.equal(server.messages.length, 0);
      assert.ok(!server.transcripts[0].includes('MAIL FROM:<no-reply@example.test>'));
    } finally {
      await server.close();
    }
  });

  test('rejects an untrusted certificate', async () => {
    const server = await startSmtpServer({ starttls: true });
    try {
      await assert.rejects(
        sendSmtp({ host: 'localhost', port: server.port, tls: 'starttls', timeoutMs: 5000 }, { from: FROM.address, to: 'person@example.test', data: message().data }),
        (err) => err instanceof SmtpError && /TLS negotiation failed/.test(err.message),
      );
      assert.equal(server.messages.length, 0);
    } finally {
      await server.close();
    }
  });

  test('never sends credentials over an unencrypted connection', async () => {
    await assert.rejects(
      sendSmtp({ host: 'localhost', port: 1, tls: 'none', user: 'u', password: 'p' }, { from: FROM.address, to: 'person@example.test', data: 'x\r\n' }),
      (err) => err.permanent && /unencrypted/.test(err.message),
    );
  });

  test('a 5xx refusal is permanent and a 4xx refusal is transient; neither leaks the reply text', async () => {
    for (const [code, permanent] of [[550, true], [451, false]]) {
      const server = await startSmtpServer({ refuse: { RCPT: code } });
      try {
        await assert.rejects(
          sendSmtp({ host: '127.0.0.1', port: server.port, tls: 'none', timeoutMs: 5000 }, { from: FROM.address, to: 'person@example.test', data: message().data }),
          (err) => err instanceof SmtpError && err.code === code && err.permanent === permanent && err.message === `SMTP RCPT TO was refused (${code})`,
        );
      } finally {
        await server.close();
      }
    }
  });

  test('times out when the server stops answering', async () => {
    const server = await startSmtpServer({ silentAt: 'DATA' });
    try {
      await assert.rejects(
        sendSmtp({ host: '127.0.0.1', port: server.port, tls: 'none', timeoutMs: 300 }, { from: FROM.address, to: 'person@example.test', data: message().data }),
        (err) => err instanceof SmtpError && /timed out/.test(err.message) && !err.permanent,
      );
    } finally {
      await server.close();
    }
  });
});

describe('mail configuration and drivers', () => {
  const base = { DATABASE_URL: 'postgres://u:p@localhost/db' };
  const problems = (env) => {
    try {
      loadConfig({ ...base, ...env });
      return [];
    } catch (err) {
      return err.problems;
    }
  };

  test('disabled by default; a sender is required otherwise', () => {
    assert.equal(loadConfig(base).MAIL_DRIVER, 'disabled');
    assert.deepEqual(loadConfig(base).WORKER_QUEUES, ['default', 'notify', 'investigate', 'compliance', 'rules']);
    assert.ok(problems({ MAIL_DRIVER: 'file' }).some((p) => /MAIL_FROM is required/.test(p)));
    assert.ok(problems({ MAIL_DRIVER: 'file', MAIL_FROM: 'not an address' }).some((p) => /MAIL_FROM must be/.test(p)));
    assert.deepEqual(problems({ MAIL_DRIVER: 'file', MAIL_FROM: 'AwardWise <no-reply@example.test>' }), []);
  });

  test('SMTP needs a host, a password with a user, and encryption with credentials', () => {
    const smtp = { MAIL_DRIVER: 'smtp', MAIL_FROM: 'no-reply@example.test' };
    assert.ok(problems(smtp).some((p) => /MAIL_SMTP_HOST is required/.test(p)));
    assert.ok(problems({ ...smtp, MAIL_SMTP_HOST: 'mail.example.test', MAIL_SMTP_USER: 'u' }).some((p) => /MAIL_SMTP_PASSWORD \(secret\) is required/.test(p)));
    assert.ok(problems({ ...smtp, MAIL_SMTP_HOST: 'h', MAIL_SMTP_USER: 'u', MAIL_SMTP_PASSWORD: 'p', MAIL_SMTP_TLS: 'none' }).some((p) => /never sent unencrypted/.test(p)));
    const secretProblems = problems({ ...smtp, MAIL_SMTP_HOST: 'h', MAIL_SMTP_USER: 'u', MAIL_SMTP_PASSWORD: 'synthetic-secret-value', MAIL_SMTP_PORT: 'x' });
    assert.ok(!secretProblems.join('\n').includes('synthetic-secret-value'));
  });

  test('production refuses the file driver and unencrypted SMTP', () => {
    const prod = { NODE_ENV: 'production', KB_ALLOW_SYNTHETIC: 'false', DATABASE_SSL: 'require', PUBLIC_BASE_URL: 'https://app.example.test', MAIL_FROM: 'no-reply@example.test', MFA_ENCRYPTION_KEY: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=', DATA_ENCRYPTION_KEY: 'CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=' };
    assert.ok(problems({ ...prod, MAIL_DRIVER: 'file' }).some((p) => /must not be "file"/.test(p)));
    assert.ok(problems({ ...prod, MAIL_DRIVER: 'smtp', MAIL_SMTP_HOST: 'h', MAIL_SMTP_TLS: 'none' }).some((p) => /MAIL_SMTP_TLS must not be "none" when NODE_ENV=production/.test(p)));
    assert.deepEqual(problems({ ...prod, MAIL_DRIVER: 'smtp', MAIL_SMTP_HOST: 'h' }), []);
  });

  test('the file driver writes one private .eml per message; the disabled driver sends nothing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'aw-mail-'));
    try {
      const mailer = createMailer(loadConfig({ ...base, MAIL_DRIVER: 'file', MAIL_FROM: 'AwardWise <no-reply@example.test>', MAIL_FILE_PATH: dir }));
      const { messageId } = await mailer.send({ to: 'person@example.test', subject: 'Hello', text: 'Body' });
      const files = await readdir(dir);
      assert.equal(files.length, 1);
      assert.match(files[0], /\.eml$/);
      const data = await readFile(path.join(dir, files[0]), 'utf8');
      assert.equal(header(data, 'Message-ID'), `Message-ID: ${messageId}`);
      assert.equal(header(data, 'From'), 'From: "AwardWise" <no-reply@example.test>');
      const disabled = createMailer(loadConfig(base));
      assert.equal(disabled.enabled, false);
      await assert.rejects(disabled.send({ to: 'person@example.test', subject: 's', text: 't' }), (err) => err.permanent);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('notification kinds', () => {
  test('kinds are well formed and staff kinds are offered to staff only', () => {
    for (const [kind, k] of Object.entries(NOTIFICATION_KINDS)) {
      assert.match(kind, /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
      assert.ok(['staff', 'organisation', 'personal'].includes(k.audience), kind);
      assert.equal(typeof k.email, 'boolean');
      assert.ok(k.label.length > 10);
    }
    for (const [kind, k] of Object.entries(NOTIFICATION_KINDS).filter(([, x]) => x.audience === 'organisation')) {
      assert.ok(Object.values(PERMISSIONS).includes(k.permission), `${kind} names a known permission`);
    }
    assert.deepEqual([...new Set(kindsFor({ isStaff: false, isMember: false }).map((k) => k.audience))], ['personal']);
    assert.ok(kindsFor({ isStaff: false, isMember: true }).some((k) => k.audience === 'organisation'));
    assert.ok(kindsFor({ isStaff: true }).some((k) => k.audience === 'staff'));
    assert.ok(!kindsFor({ isStaff: false }).some((k) => k.audience === 'staff'));
  });
});
