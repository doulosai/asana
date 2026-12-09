// Spec for the maintenance-job handlers in api/ and dwellia-scheduler/api/.
// These tests fail while a missing or empty CRON_SECRET still runs the job,
// and while a query-string secret or x-cron-secret header is treated as
// authentication. They pass once every handler rejects those requests with
// no outbound call, and runs the job only for an Authorization bearer value
// that matches CRON_SECRET.

import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const CRON_SECRET = 'placeholder-cron-secret';
const WRONG_SECRET = 'placeholder-cron-secreX';

const emails = [];

mock.module('nodemailer', {
  namedExports: {
    createTransport() {
      return {
        sendMail: async (mail) => {
          emails.push({
            from: mail.from,
            to: mail.to,
            subject: mail.subject,
            text: mail.text,
          });
          return { messageId: 'local-test' };
        },
      };
    },
  },
});

process.env.ASANA_TOKEN = 'placeholder-asana-token';
process.env.GMAIL_USER = 'ops-placeholder@example.test';
process.env.GMAIL_APP_PASSWORD = 'placeholder-gmail-app-password';
process.env.QUO_API_TOKEN = 'placeholder-quo-token';
process.env.QUO_PHONE_NUMBER_ID = 'PNplaceholder';
process.env.RYAN_PHONE = '+15555550100';
process.env.AMANDA_PHONE = '+15555550101';
process.env.SMS_ENABLED = 'true';
process.env.DATABASE_URL = 'postgresql://placeholder-user:placeholder-password@db.example.test/placeholderdb';
delete process.env.CRON_SECRET;
delete process.env.HOSPITABLE_TOKEN;
delete process.env.HOSPITABLE_PROPERTY_DELTA_DAWN;
delete process.env.HOSPITABLE_PROPERTY_LEGOBI;

const fetches = [];
const world = { sectionTasks: {}, taskByGid: {}, followups: [] };

globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const method = init.method || 'GET';
  const entry = { origin: u.origin, path: u.pathname, method };
  if (u.pathname === '/sql') entry.query = JSON.parse(init.body).query;
  if (u.origin === 'https://api.openphone.com') entry.smsTo = JSON.parse(init.body).to;
  fetches.push(entry);

  const ok = (obj) => ({
    ok: true,
    status: 200,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  });

  if (u.origin === 'https://app.asana.com') {
    if (method === 'POST' && u.pathname === '/api/1.0/tasks') {
      const body = JSON.parse(init.body);
      return ok({ data: { gid: `created-${body.data.name}` } });
    }
    if (method === 'GET' && u.pathname.startsWith('/api/1.0/tasks/')) {
      const gid = u.pathname.split('/').pop();
      return ok({ data: world.taskByGid[gid] || { completed: false, name: 'missing' } });
    }
    if (method === 'GET' && u.pathname === '/api/1.0/tasks') {
      const section = u.searchParams.get('section');
      if (section) return ok({ data: world.sectionTasks[section] || [] });
      return ok({ data: [] });
    }
  }

  if (u.origin === 'https://api.openphone.com' && u.pathname === '/v1/messages') {
    return ok({ data: { id: 'local-sms' } });
  }

  if (u.origin === 'https://api.example.test' && u.pathname === '/sql') {
    const body = JSON.parse(init.body);
    if (body.query.includes('SELECT')) {
      return ok({
        fields: [
          { name: 'id', dataTypeID: 25 },
          { name: 'task_gid', dataTypeID: 25 },
          { name: 'task_name', dataTypeID: 25 },
          { name: 'phone', dataTypeID: 25 },
          { name: 'followup_date', dataTypeID: 25 },
        ],
        rows: world.followups.map((row) => [row.id, row.task_gid, row.task_name, row.phone, row.followup_date]),
      });
    }
    return ok({ fields: [], rows: [], rowCount: 1 });
  }

  if (u.origin === 'https://public.api.hospitable.com') return ok({ data: [] });

  throw new Error(`unexpected fetch ${method} ${u.href}`);
};

const { today, addDays, JORDAN_EMAIL } = await import('../lib/utils.js');

const copies = [
  {
    label: 'api',
    handlers: {
      scheduler: (await import('../api/scheduler.js')).default,
      reminders: (await import('../api/reminders.js')).default,
      'weekly-report': (await import('../api/weekly-report.js')).default,
      'followup-check': (await import('../api/followup-check.js')).default,
    },
  },
  {
    label: 'dwellia-scheduler/api',
    handlers: {
      scheduler: (await import('../dwellia-scheduler/api/scheduler.js')).default,
      reminders: (await import('../dwellia-scheduler/api/reminders.js')).default,
      'weekly-report': (await import('../dwellia-scheduler/api/weekly-report.js')).default,
      'followup-check': (await import('../dwellia-scheduler/api/followup-check.js')).default,
    },
  },
];

function resetWorld() {
  const day = today();
  world.sectionTasks = {
    '1202096817619652': [
      {
        gid: 'tmpl-filter',
        name: 'Replace HVAC filter',
        notes: '',
        due_on: day,
        completed: false,
        completed_at: null,
        assignee: { name: 'Ryan' },
      },
      {
        gid: 'due-tomorrow',
        name: 'Test smoke alarms',
        notes: '',
        due_on: addDays(day, 1),
        completed: false,
        assignee: { name: 'Ryan' },
      },
      {
        gid: 'due-yesterday',
        name: 'Clean dryer vent',
        notes: '',
        due_on: addDays(day, -1),
        completed: false,
        assignee: { name: 'Ryan' },
      },
    ],
  };
  world.taskByGid = {
    'tg-followup': { completed: false, name: 'Fix leak' },
  };
  world.followups = [{
    id: '7',
    task_gid: 'tg-followup',
    task_name: 'Fix leak',
    phone: '+15555550109',
    followup_date: day,
  }];
}

beforeEach(() => {
  emails.length = 0;
  fetches.length = 0;
  delete process.env.CRON_SECRET;
  process.env.SMS_ENABLED = 'true';
  resetWorld();
});

function invoke(handler, { method = 'GET', path = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      req.query = Object.fromEntries(url.searchParams);
      res.status = (code) => {
        res.statusCode = code;
        return res;
      };
      res.json = (obj) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(obj));
        return res;
      };
      try {
        await handler(req, res);
        if (!res.writableEnded) res.end();
      } catch (err) {
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: err.message }));
        }
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const req = http.request({ hostname: '127.0.0.1', port, method, path, headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          server.close();
          const text = Buffer.concat(chunks).toString('utf8');
          let body;
          try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
          resolve({ statusCode: res.statusCode, body });
        });
      });
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      req.end();
    });
  });
}

function assertClosed(res) {
  assert.equal(
    res.statusCode === 401 && emails.length === 0 && fetches.length === 0,
    true,
    `expected 401 with no email or outbound call, got ${res.statusCode} emails=${JSON.stringify(emails)} http=${JSON.stringify(fetches)} body=${JSON.stringify(res.body)}`,
  );
}

function assertRan(name, res) {
  assert.equal(
    res.statusCode,
    200,
    `${name} authorized run returned ${res.statusCode} body=${JSON.stringify(res.body)}`,
  );
  if (name.endsWith('weekly-report')) {
    assert.equal(emails.length, 1);
    assert.equal(emails[0].to, JORDAN_EMAIL);
    assert.match(emails[0].subject, /Maintenance Report/);
    assert.ok(fetches.some((call) => call.origin === 'https://app.asana.com' && call.method === 'GET'));
  } else if (name.endsWith('scheduler')) {
    const posts = fetches.filter((call) => call.method === 'POST' && call.path === '/api/1.0/tasks');
    assert.ok(posts.length >= 1);
    assert.ok(res.body.details.created.length >= 1);
    assert.equal(res.body.details.created[0].task, 'Replace HVAC filter');
    assert.ok(res.body.details.created[0].gid);
    assert.ok(res.body.details.created[0].scheduledDate);
  } else if (name.endsWith('reminders')) {
    assert.ok(fetches.some((call) => call.origin === 'https://api.openphone.com'));
    assert.ok(emails.some((mail) => mail.to === JORDAN_EMAIL));
    assert.ok(res.body.sent.sms.length >= 1);
    assert.ok(res.body.sent.emails.length >= 1);
  } else if (name.endsWith('followup-check')) {
    assert.ok(fetches.some((call) => call.path === '/sql' && call.query.includes('SELECT')));
    assert.ok(fetches.some((call) => call.path === '/sql' && call.query.includes('DELETE FROM sms_followups')));
    assert.ok(fetches.some((call) => call.origin === 'https://api.openphone.com' && call.smsTo.includes('+15555550109')));
    assert.equal(res.body.checked, world.followups.length);
  }
}

for (const copy of copies) {
  for (const [name, handler] of Object.entries(copy.handlers)) {
    const label = `${copy.label}/${name}`;

    for (const method of ['GET', 'POST']) {
      test(`${label} ${method} rejects when CRON_SECRET is unset`, async () => {
        delete process.env.CRON_SECRET;
        assertClosed(await invoke(handler, { method }));
      });

      test(`${label} ${method} rejects when CRON_SECRET is empty`, async () => {
        process.env.CRON_SECRET = '';
        assertClosed(await invoke(handler, { method }));
      });

      test(`${label} ${method} rejects a bearer value when CRON_SECRET is unset`, async () => {
        delete process.env.CRON_SECRET;
        assertClosed(await invoke(handler, {
          method,
          headers: { Authorization: `Bearer ${CRON_SECRET}` },
        }));
      });
    }

    test(`${label} rejects a bearer value that does not match CRON_SECRET`, async () => {
      process.env.CRON_SECRET = CRON_SECRET;
      assertClosed(await invoke(handler, {
        headers: { Authorization: `Bearer ${WRONG_SECRET}` },
      }));
    });

    test(`${label} rejects the secret in the query string`, async () => {
      process.env.CRON_SECRET = CRON_SECRET;
      assertClosed(await invoke(handler, {
        path: `/?secret=${encodeURIComponent(CRON_SECRET)}`,
      }));
    });

    test(`${label} rejects the secret in x-cron-secret`, async () => {
      process.env.CRON_SECRET = CRON_SECRET;
      assertClosed(await invoke(handler, {
        headers: { 'x-cron-secret': CRON_SECRET },
      }));
    });

    test(`${label} runs only when Authorization bearer matches CRON_SECRET`, async () => {
      process.env.CRON_SECRET = CRON_SECRET;
      const res = await invoke(handler, {
        headers: { Authorization: `Bearer ${CRON_SECRET}` },
      });
      assertRan(label, res);
    });
  }
}
