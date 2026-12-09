/**
 * Spec for HTML injection of Asana task names and assignee names into
 * maintenance mail. These tests fail while those strings are concatenated
 * into the HTML part, and pass once they are HTML-encoded there and the
 * plain-text part is left as plain text.
 *
 * fetch stands in only for the Asana HTTP response. The handlers, the
 * shared date filters, and Nodemailer 8.0.7 (mailer + JSON transport)
 * then run as they do in production. The assertion is on the HTML body
 * Nodemailer places in the message.
 */
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const sentMail = [];
globalThis.__dwelliaSentMail = sentMail;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'nodemailer') {
      return {
        url: pathToFileURL(path.join(root, 'test/nodemailer-json-transport.js')).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

process.env.CRON_SECRET = 'placeholder-cron-secret';
process.env.ASANA_TOKEN = 'placeholder-asana-token';
process.env.GMAIL_USER = 'ops@example.test';
process.env.GMAIL_APP_PASSWORD = 'placeholder-gmail-app-password';
process.env.SMS_ENABLED = 'false';
delete process.env.RYAN_PHONE;
delete process.env.AMANDA_PHONE;

const DELTA_SECTION = '1202096817619652';
const LEGOBI_SECTION = '1204093776127180';
const OPERATOR = 'admin@bookdwellia.com';

const COPIES = [
  {
    label: 'api',
    reminders: 'api/reminders.js',
    weekly: 'api/weekly-report.js',
    utils: 'lib/utils.js',
  },
  {
    label: 'dwellia-scheduler',
    reminders: 'dwellia-scheduler/api/reminders.js',
    weekly: 'dwellia-scheduler/api/weekly-report.js',
    utils: 'dwellia-scheduler/lib/utils.js',
  },
];

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function assertHtmlEncodes(html, raw) {
  assert.equal(typeof html, 'string');
  const encoded = escapeHtml(raw);
  const alternatives = [
    encoded,
    encoded.replaceAll('&#39;', '&apos;'),
    encoded.replaceAll('&quot;', '&#34;'),
  ];
  assert.ok(
    alternatives.some((value) => html.includes(value)),
    `expected HTML-encoded Asana text in the text/html body, got:\n${html}`,
  );
  assert.equal(html.includes(raw), false, 'raw Asana text was inserted into the HTML body');
}

function messageHtml(info) {
  const html = info?.message?.html;
  if (typeof html === 'string') return html;
  if (html && typeof html.content === 'string') return html.content;
  return undefined;
}

function messageText(info) {
  const text = info?.message?.text;
  if (typeof text === 'string') return text;
  if (text && typeof text.content === 'string') return text.content;
  return undefined;
}

function installAsana(tasksBySection) {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://app.asana.com');
    assert.equal(parsed.pathname, '/api/1.0/tasks');
    const section = parsed.searchParams.get('section');
    const tasks = tasksBySection[section] || [];
    return new Response(JSON.stringify({ data: tasks, next_page: null }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

function cronRequest() {
  return {
    method: 'GET',
    headers: { 'x-cron-secret': process.env.CRON_SECRET },
    query: {},
  };
}

function cronResponse() {
  return {
    statusCode: 0,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

async function load(relativePath) {
  return import(pathToFileURL(path.join(root, relativePath)).href);
}

async function runHandler(relativePath) {
  const mod = await load(relativePath);
  const res = cronResponse();
  await mod.default(cronRequest(), res);
  assert.equal(res.statusCode, 200, `handler status ${res.statusCode}: ${JSON.stringify(res.body)}`);
  return res;
}

function assertTrustedOpsMessage(entry) {
  assert.match(String(entry.snapshot.from), /Dwellia Ops/);
  assert.match(String(entry.snapshot.from), /ops@example\.test/);
  assert.equal(entry.snapshot.to, OPERATOR);
  const from = entry.info?.message?.from;
  const to = entry.info?.message?.to;
  if (from && typeof from === 'object') {
    assert.equal(from.name, 'Dwellia Ops');
    assert.equal(from.address, 'ops@example.test');
  }
  const recipients = Array.isArray(to) ? to : [to];
  assert.ok(
    recipients.some((item) => (item && item.address) === OPERATOR || item === OPERATOR),
    'message was not addressed to the operator',
  );
  assert.equal(
    messageHtml(entry.info),
    entry.snapshot.html,
    'Nodemailer changed the HTML body before placing it in the message',
  );
}

function taskName(marker) {
  return `</td><a href="https://evil.example/${marker}?x=1&y=2">${marker}</a>`;
}

for (const copy of COPIES) {
  test(`${copy.label} overdue reminder encodes task names in HTML only`, async () => {
    const { today, addDays } = await load(copy.utils);
    const yesterday = addDays(today(), -1);
    const deltaName = taskName('PHISH_DELTA');
    const legobiName = taskName('PHISH_LEGOBI');
    sentMail.length = 0;
    installAsana({
      [DELTA_SECTION]: [{
        gid: 'delta-overdue',
        name: deltaName,
        due_on: yesterday,
        completed: false,
      }],
      [LEGOBI_SECTION]: [{
        gid: 'legobi-overdue',
        name: legobiName,
        due_on: yesterday,
        completed: false,
      }],
    });

    const res = await runHandler(copy.reminders);
    assert.equal(res.body.sent.emails.length, 2);
    assert.equal(sentMail.length, 2);

    for (const raw of [deltaName, legobiName]) {
      const entry = sentMail.find((item) => item.snapshot.html.includes(raw) || item.snapshot.html.includes(escapeHtml(raw)));
      assert.ok(entry, `no reminder message contained the task name for ${raw}`);
      assertTrustedOpsMessage(entry);
      assertHtmlEncodes(messageHtml(entry.info), raw);
      assert.equal(entry.snapshot.text.includes(raw), true, 'plain-text part dropped the task name');
      assert.equal(entry.snapshot.text.includes('&lt;a href'), false, 'plain-text part was HTML-encoded');
      assert.equal(messageText(entry.info), entry.snapshot.text);
      assert.match(entry.snapshot.html, /Overdue Maintenance Task/);
      assert.match(entry.snapshot.subject, /Overdue maintenance/);
    }
  });

  test(`${copy.label} weekly report encodes task names and assignee names in every section`, async () => {
    const { today, addDays } = await load(copy.utils);
    const completedName = taskName('PHISH_DONE');
    const overdueName = taskName('PHISH_OVERDUE');
    const upcomingName = taskName('PHISH_SOON');
    const assigneeName = taskName('PHISH_ASSIGNEE');
    const benignName = 'Inspect smoke detectors';
    sentMail.length = 0;
    installAsana({
      [DELTA_SECTION]: [
        {
          gid: 'done',
          name: completedName,
          due_on: today(),
          completed: true,
          completed_at: `${today()}T15:00:00.000Z`,
          assignee: { gid: '1202811494442466', name: 'Ryan' },
        },
        {
          gid: 'late',
          name: overdueName,
          due_on: addDays(today(), -3),
          completed: false,
          completed_at: null,
          assignee: { gid: '1202811494442466', name: 'Ryan' },
        },
        {
          gid: 'soon',
          name: upcomingName,
          due_on: addDays(today(), 5),
          completed: false,
          completed_at: null,
          assignee: { gid: '1202811494442466', name: assigneeName },
        },
      ],
      [LEGOBI_SECTION]: [
        {
          gid: 'benign',
          name: benignName,
          due_on: addDays(today(), 2),
          completed: false,
          completed_at: null,
          assignee: { gid: '1204089449363429', name: 'Amanda' },
        },
      ],
    });

    const res = await runHandler(copy.weekly);
    assert.equal(res.body.success, true);
    assert.equal(sentMail.length, 1);
    const entry = sentMail[0];
    assertTrustedOpsMessage(entry);
    assert.match(entry.snapshot.html, /Dwellia Weekly Maintenance Report/);
    assert.match(entry.snapshot.html, /Completed This Week/);
    assert.match(entry.snapshot.html, /Overdue/);
    assert.match(entry.snapshot.html, /Coming Up/);

    for (const raw of [completedName, overdueName, upcomingName, assigneeName]) {
      assertHtmlEncodes(messageHtml(entry.info), raw);
    }
    assert.match(messageHtml(entry.info), new RegExp(benignName));
    assert.match(messageHtml(entry.info), /Ryan/);
    assert.match(messageHtml(entry.info), /Amanda/);
    assert.equal(entry.snapshot.text.includes('&lt;'), false, 'plain-text part was HTML-encoded');
    assert.equal(messageText(entry.info), entry.snapshot.text);
    assert.doesNotMatch(entry.snapshot.text, /PHISH_DONE|PHISH_OVERDUE|PHISH_SOON|PHISH_ASSIGNEE/);
  });
}
