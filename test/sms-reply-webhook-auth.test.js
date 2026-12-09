/**
 * Spec for the text-reply webhook in api/sms-reply.js and the copy in
 * dwellia-scheduler/api/sms-reply.js.
 *
 * Quo signs legacy deliveries (the Settings → Webhooks registration this
 * handler documents) with the openphone-signature header. Verification is
 * HMAC-SHA256 over the raw body, as published in Quo's legacy signature
 * guide: header `hmac;1;<unix-milliseconds>;<base64 digest>`, signed bytes
 * `${timestamp}.` + raw body, key = base64-decoded QUO_LEGACY_SIGNING_KEY.
 * Reject a delivery when that header is missing, malformed, more than five
 * minutes from now, or the digest does not match. Respond with HTTP 401
 * before any outbound call (Asana, the model, Neon, or Quo SMS).
 *
 * Parse the event from the verified raw body (req.rawBody). A signature for
 * one payload must not apply to a different req.body. The staff-phone match
 * stays a second filter after the signature check.
 *
 * These tests fail while the handlers trust the sender number inside the JSON
 * body and pass once that check is in place.
 *
 * Run:
 *   npm install
 *   node --experimental-test-module-mocks --test test/sms-reply-webhook-auth.test.js
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mock, test } from 'node:test';

const RYAN_PHONE = '+15555550100';
const AMANDA_PHONE = '+15555550101';
const SIGNING_SECRET_TEXT = 'test-webhook-signing-secret';
const TOLERANCE_MS = 5 * 60 * 1000;

process.env.RYAN_PHONE = RYAN_PHONE;
process.env.AMANDA_PHONE = AMANDA_PHONE;
process.env.ASANA_TOKEN = 'test-asana-token';
process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
process.env.QUO_API_TOKEN = 'test-quo-api-token';
process.env.QUO_PHONE_NUMBER_ID = 'PNtest';
process.env.SMS_ENABLED = 'true';
process.env.DATABASE_URL = 'postgresql://test-user:test-password@localhost/testdb';
process.env.QUO_LEGACY_SIGNING_KEY = Buffer.from(SIGNING_SECRET_TEXT).toString('base64');

const TASKS_BY_SECTION = {
  '1202096817619652': [
    { gid: 'task-hvac-dd', name: 'Replace HVAC filter', due_on: '2020-01-01', completed: false },
    { gid: 'task-fence-dd', name: 'Paint the fence', due_on: '2020-01-02', completed: false },
  ],
  '1204093776127180': [
    { gid: 'task-hvac-lv', name: 'Replace HVAC filter', due_on: '2020-01-01', completed: false },
    { gid: 'task-fence-lv', name: 'Paint the fence', due_on: '2020-01-02', completed: false },
  ],
};

const calls = [];

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// Interpreter for the prompt the handler sends to the model. It follows the
// JSON action contract in the handler and picks a gid from the task list the
// handler included, so the switch below that call runs on a real decision.
function decideFromPrompt(prompt) {
  const replyMatch = prompt.match(/They replied: "([^"]*)"/);
  const reply = replyMatch ? replyMatch[1] : '';
  const tasks = [];
  const taskRe = /^- "([^"]+)" \(due: ([^)]*), GID: ([^)]+)\)$/gm;
  let match;
  while ((match = taskRe.exec(prompt)) !== null) {
    tasks.push({ name: match[1], gid: match[3] });
  }
  const empty = {
    action: 'no_action',
    task_gid: null,
    task_name: null,
    completed_date: null,
    followup_date: null,
    reply_to_send: null,
    reasoning: 'no matching instruction',
  };
  const finished = reply.match(/^Finished (.+)$/);
  if (finished) {
    const task = tasks.find((item) => item.name === finished[1]);
    if (!task) return empty;
    return {
      action: 'mark_complete',
      task_gid: task.gid,
      task_name: task.name,
      completed_date: '2020-01-15',
      followup_date: null,
      reply_to_send: null,
      reasoning: 'named task finished',
    };
  }
  const moved = reply.match(/^Move (.+) to (\d{4}-\d{2}-\d{2})$/);
  if (moved) {
    const task = tasks.find((item) => item.name === moved[1]);
    if (!task) return empty;
    return {
      action: 'update_date',
      task_gid: task.gid,
      task_name: task.name,
      completed_date: moved[2],
      followup_date: null,
      reply_to_send: null,
      reasoning: 'named task rescheduled',
    };
  }
  const later = reply.match(/^Will do (.+) on (\d{4}-\d{2}-\d{2})$/);
  if (later) {
    const task = tasks.find((item) => item.name === later[1]);
    if (!task) return empty;
    return {
      action: 'schedule_followup',
      task_gid: task.gid,
      task_name: task.name,
      completed_date: null,
      followup_date: later[2],
      reply_to_send: 'Scheduled.',
      reasoning: 'named task deferred',
    };
  }
  if (reply === 'done') {
    return {
      action: 'ask_clarification',
      task_gid: null,
      task_name: null,
      completed_date: null,
      followup_date: null,
      reply_to_send: 'Which task?',
      reasoning: 'ambiguous completion',
    };
  }
  return empty;
}

async function routedFetch(url, init = {}) {
  const href = typeof url === 'string' ? url : url instanceof URL ? url.toString() : String(url);
  const method = String(init.method || 'GET').toUpperCase();
  const parsed = new URL(href);
  let json = null;
  if (typeof init.body === 'string') {
    try {
      json = JSON.parse(init.body);
    } catch {
      json = null;
    }
  }
  calls.push({
    method,
    hostname: parsed.hostname,
    pathname: parsed.pathname,
    search: parsed.search,
    json,
  });

  if (parsed.hostname === 'app.asana.com' && method === 'GET' && parsed.pathname === '/api/1.0/tasks') {
    const section = parsed.searchParams.get('section');
    return jsonResponse({ data: TASKS_BY_SECTION[section] ?? [], next_page: null });
  }
  if (parsed.hostname === 'app.asana.com' && method === 'PUT') {
    return jsonResponse({ data: {} });
  }
  if (parsed.hostname === 'api.anthropic.com' && parsed.pathname === '/v1/messages') {
    const prompt = json?.messages?.[0]?.content ?? '';
    return jsonResponse({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: JSON.stringify(decideFromPrompt(prompt)) }],
      model: 'claude-sonnet-4-5',
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }
  if (parsed.pathname === '/sql') {
    return jsonResponse({ fields: [], rows: [], command: 'OK', rowCount: 0 });
  }
  if (parsed.hostname === 'api.openphone.com' && parsed.pathname === '/v1/messages') {
    return jsonResponse({ data: { id: 'msg_sms_test' } });
  }
  throw new Error(`unexpected outbound ${method} ${parsed.hostname}${parsed.pathname}`);
}

mock.module('node-fetch', {
  defaultExport: routedFetch,
});
globalThis.fetch = routedFetch;

const rootHandler = (await import('../api/sms-reply.js')).default;
const dwelliaHandler = (await import('../dwellia-scheduler/api/sms-reply.js')).default;

const entries = [
  ['api/sms-reply.js', rootHandler],
  ['dwellia-scheduler/api/sms-reply.js', dwelliaHandler],
];

function legacyHeader(rawBody, timestampMs = Date.now(), keyB64 = process.env.QUO_LEGACY_SIGNING_KEY) {
  const key = Buffer.from(keyB64, 'base64');
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
  const signed = Buffer.concat([Buffer.from(`${timestampMs}.`), body]);
  const digest = crypto.createHmac('sha256', key).update(signed).digest('base64');
  return `hmac;1;${timestampMs};${digest}`;
}

function createRes() {
  return {
    statusCode: null,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end() {
      return this;
    },
    setHeader() {
      return this;
    },
    writeHead(code) {
      this.statusCode = code;
      return this;
    },
  };
}

async function invoke(handler, req) {
  calls.length = 0;
  const res = createRes();
  let thrown = null;
  try {
    await handler(req, res);
  } catch (err) {
    thrown = err;
  }
  return { res, thrown };
}

function request({ payload, rawBody, headers = {}, method = 'POST' }) {
  const bytes = rawBody ?? Buffer.from(JSON.stringify(payload));
  const body = payload ?? JSON.parse(bytes.toString('utf8'));
  return {
    method,
    headers: { ...headers },
    body,
    rawBody: bytes,
  };
}

function asanaPuts() {
  return calls
    .filter((call) => call.hostname === 'app.asana.com' && call.method === 'PUT')
    .map((call) => ({
      gid: call.pathname.split('/').pop(),
      data: call.json?.data,
    }));
}

function smsMessages() {
  return calls
    .filter((call) => call.hostname === 'api.openphone.com' && call.method === 'POST')
    .map((call) => call.json);
}

function followupInserts() {
  return calls.filter((call) => (
    call.pathname === '/sql'
    && call.method === 'POST'
    && typeof call.json?.query === 'string'
    && /insert\s+into\s+sms_followups/i.test(call.json.query)
  ));
}

function assertRejected({ res, thrown }) {
  assert.equal(thrown, null);
  assert.equal(calls.length, 0, 'outbound call happened before the webhook was rejected');
  assert.equal(res.statusCode, 401);
}

test('signed raw bytes that are not a re-serialization still authorize the task they name', async () => {
  const rawBody = Buffer.from(
    '{\n  "event": "message.received",\n  "from": "+15555550100",\n  "body": "Finished Replace HVAC filter"\n}\n',
  );
  const header = legacyHeader(rawBody);
  for (const [name, handler] of entries) {
    const outcome = await invoke(handler, request({
      rawBody,
      headers: { 'openphone-signature': header },
    }));
    assert.equal(outcome.thrown, null, name);
    assert.equal(outcome.res.statusCode, 200, name);
    assert.deepEqual(asanaPuts(), [
      { gid: 'task-hvac-dd', data: { completed: true } },
      { gid: 'task-hvac-dd', data: { due_on: '2020-01-15' } },
    ], name);
    assert.equal(smsMessages().length, 0, name);
  }
});

for (const [name, handler] of entries) {
  test(`${name} rejects an unsigned message.received event before any outbound call`, async () => {
    const outcome = await invoke(handler, request({
      payload: {
        event: 'message.received',
        from: RYAN_PHONE,
        body: 'Finished Replace HVAC filter',
      },
    }));
    assertRejected(outcome);
  });

  test(`${name} rejects an unsigned legacy data.object delivery`, async () => {
    const outcome = await invoke(handler, request({
      payload: {
        type: 'message.received',
        data: {
          object: {
            from: RYAN_PHONE,
            body: 'Finished Replace HVAC filter',
          },
        },
      },
    }));
    assertRejected(outcome);
  });

  test(`${name} rejects an unsigned data.from delivery that would move a due date`, async () => {
    const outcome = await invoke(handler, request({
      payload: {
        event: 'message.received',
        data: {
          from: AMANDA_PHONE,
          body: 'Move Replace HVAC filter to 2020-03-03',
        },
      },
    }));
    assertRejected(outcome);
  });

  test(`${name} rejects an unsigned message_received event that would schedule a follow-up`, async () => {
    const outcome = await invoke(handler, request({
      payload: {
        event: 'message_received',
        from: RYAN_PHONE,
        body: 'Will do Replace HVAC filter on 2020-02-02',
      },
    }));
    assertRejected(outcome);
  });

  test(`${name} rejects an unsigned clarification reply before SMS is sent`, async () => {
    const outcome = await invoke(handler, request({
      payload: {
        event: 'message.received',
        from: AMANDA_PHONE,
        body: 'done',
      },
    }));
    assertRejected(outcome);
  });

  test(`${name} rejects a signature computed with a different key`, async () => {
    const payload = {
      event: 'message.received',
      from: RYAN_PHONE,
      body: 'Finished Replace HVAC filter',
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const otherKey = Buffer.from('different-test-webhook-signing-secret').toString('base64');
    const outcome = await invoke(handler, request({
      payload,
      rawBody,
      headers: { 'openphone-signature': legacyHeader(rawBody, Date.now(), otherKey) },
    }));
    assertRejected(outcome);
  });

  test(`${name} rejects a stale signature`, async () => {
    const payload = {
      event: 'message.received',
      from: RYAN_PHONE,
      body: 'Finished Paint the fence',
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const outcome = await invoke(handler, request({
      payload,
      rawBody,
      headers: { 'openphone-signature': legacyHeader(rawBody, Date.now() - TOLERANCE_MS - 60_000) },
    }));
    assertRejected(outcome);
  });

  test(`${name} rejects a signature timestamp in seconds`, async () => {
    const payload = {
      event: 'message.received',
      from: RYAN_PHONE,
      body: 'Finished Paint the fence',
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const outcome = await invoke(handler, request({
      payload,
      rawBody,
      headers: { 'openphone-signature': legacyHeader(rawBody, Math.floor(Date.now() / 1000)) },
    }));
    assertRejected(outcome);
  });

  test(`${name} rejects a future signature timestamp`, async () => {
    const payload = {
      event: 'message.received',
      from: RYAN_PHONE,
      body: 'Finished Paint the fence',
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const outcome = await invoke(handler, request({
      payload,
      rawBody,
      headers: { 'openphone-signature': legacyHeader(rawBody, Date.now() + TOLERANCE_MS + 60_000) },
    }));
    assertRejected(outcome);
  });

  test(`${name} rejects a truncated signature digest`, async () => {
    const outcome = await invoke(handler, request({
      payload: {
        event: 'message.received',
        from: RYAN_PHONE,
        body: 'Finished Replace HVAC filter',
      },
      headers: { 'openphone-signature': `hmac;1;${Date.now()};aa` },
    }));
    assertRejected(outcome);
  });

  test(`${name} rejects a message when the signing key is not configured`, async () => {
    const payload = {
      event: 'message.received',
      from: RYAN_PHONE,
      body: 'Finished Replace HVAC filter',
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const header = legacyHeader(rawBody);
    const saved = process.env.QUO_LEGACY_SIGNING_KEY;
    delete process.env.QUO_LEGACY_SIGNING_KEY;
    try {
      const outcome = await invoke(handler, request({
        payload,
        rawBody,
        headers: { 'openphone-signature': header },
      }));
      assertRejected(outcome);
    } finally {
      process.env.QUO_LEGACY_SIGNING_KEY = saved;
    }
  });

  test(`${name} does not apply a signature to a different parsed body`, async () => {
    const authorized = {
      event: 'message.received',
      from: AMANDA_PHONE,
      body: 'Finished Replace HVAC filter',
    };
    const rawBody = Buffer.from(JSON.stringify(authorized));
    const outcome = await invoke(handler, request({
      rawBody,
      payload: {
        event: 'message.received',
        from: RYAN_PHONE,
        body: 'Finished Paint the fence',
      },
      headers: { 'openphone-signature': legacyHeader(rawBody) },
    }));
    assert.equal(outcome.thrown, null);
    const gids = asanaPuts().map((put) => put.gid);
    assert.ok(!gids.includes('task-fence-dd'), `${name} updated the unsigned task`);
    assert.ok(!gids.includes('task-hvac-dd'), `${name} updated a task for the unsigned sender`);
    if (outcome.res.statusCode === 401) {
      assert.equal(calls.length, 0, `${name} made an outbound call before rejecting a mismatched body`);
    } else {
      assert.equal(outcome.res.statusCode, 200, name);
      assert.deepEqual(asanaPuts(), [
        { gid: 'task-hvac-lv', data: { completed: true } },
        { gid: 'task-hvac-lv', data: { due_on: '2020-01-15' } },
      ], name);
    }
  });

  test(`${name} marks the signed task complete when the signature matches the raw body`, async () => {
    const payload = {
      type: 'message.received',
      data: {
        object: {
          from: AMANDA_PHONE,
          body: 'Finished Paint the fence',
        },
      },
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const outcome = await invoke(handler, request({
      payload,
      rawBody,
      headers: { 'openphone-signature': legacyHeader(rawBody) },
    }));
    assert.equal(outcome.thrown, null, name);
    assert.equal(outcome.res.statusCode, 200, name);
    assert.equal(outcome.res.body?.action, 'mark_complete', name);
    assert.deepEqual(asanaPuts(), [
      { gid: 'task-fence-lv', data: { completed: true } },
      { gid: 'task-fence-lv', data: { due_on: '2020-01-15' } },
    ], name);
  });

  test(`${name} updates the due date from a signed reply`, async () => {
    const payload = {
      event: 'message.received',
      from: RYAN_PHONE,
      body: 'Move Paint the fence to 2020-04-04',
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const outcome = await invoke(handler, request({
      payload,
      rawBody,
      headers: { 'openphone-signature': legacyHeader(rawBody) },
    }));
    assert.equal(outcome.thrown, null, name);
    assert.equal(outcome.res.statusCode, 200, name);
    assert.deepEqual(asanaPuts(), [
      { gid: 'task-fence-dd', data: { due_on: '2020-04-04' } },
    ], name);
  });

  test(`${name} stores a follow-up and texts the signed sender`, async () => {
    const payload = {
      event: 'message.received',
      from: RYAN_PHONE,
      body: 'Will do Paint the fence on 2020-05-05',
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const outcome = await invoke(handler, request({
      payload,
      rawBody,
      headers: { 'openphone-signature': legacyHeader(rawBody) },
    }));
    assert.equal(outcome.thrown, null, name);
    assert.equal(outcome.res.statusCode, 200, name);
    assert.equal(outcome.res.body?.action, 'schedule_followup', name);
    const inserts = followupInserts();
    assert.equal(inserts.length, 1, name);
    assert.deepEqual(inserts[0].json.params, [
      RYAN_PHONE,
      'task-fence-dd',
      'Paint the fence',
      'delta_dawn',
      '2020-05-05',
    ], name);
    assert.deepEqual(smsMessages(), [{
      content: 'Scheduled.',
      from: 'PNtest',
      to: [RYAN_PHONE],
      setInboxStatus: 'done',
    }], name);
  });

  test(`${name} texts a clarification only for a signed ambiguous reply`, async () => {
    const payload = {
      event: 'message.received',
      from: AMANDA_PHONE,
      body: 'done',
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    const outcome = await invoke(handler, request({
      payload,
      rawBody,
      headers: { 'openphone-signature': legacyHeader(rawBody) },
    }));
    assert.equal(outcome.thrown, null, name);
    assert.equal(outcome.res.statusCode, 200, name);
    assert.equal(asanaPuts().length, 0, name);
    assert.deepEqual(smsMessages(), [{
      content: 'Which task?',
      from: 'PNtest',
      to: [AMANDA_PHONE],
      setInboxStatus: 'done',
    }], name);
  });
}
