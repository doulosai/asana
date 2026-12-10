// api/sms-reply.js
// Quo webhook endpoint — fires on message.received when Amanda or Ryan replies.
// Claude reads the message, identifies the task, and updates Asana accordingly.
// Register this URL in Quo: Settings → Webhooks → message.received
// URL: https://asana-eight.vercel.app/api/sms-reply
// Requests must carry a valid openphone-signature header; set QUO_LEGACY_SIGNING_KEY
// to the webhook's signing key from Quo.

import { neon } from '@neondatabase/serverless';
import Anthropic from '@anthropic-ai/sdk';
import {
  getAllTasks, asana,
  ASSIGNEES, PROJECTS,
  sendSMS, today, addDays,
  readRawBody, verifyQuoSignature,
} from '../lib/utils.js';

const FREQUENCY_SECTIONS = {
  '1202096817619652': { days: 30,  property: 'delta_dawn'   },
  '1200748932634519': { days: 90,  property: 'delta_dawn'   },
  '1202800056668861': { days: 180, property: 'delta_dawn'   },
  '1200748932634522': { days: 365, property: 'delta_dawn'   },
  '1202800056668864': { days: 730, property: 'delta_dawn'   },
  '1204093776127180': { days: 30,  property: 'legobi_villa' },
  '1204093776127181': { days: 60,  property: 'legobi_villa' },
  '1204093776127187': { days: 180, property: 'legobi_villa' },
  '1204093776127190': { days: 365, property: 'legobi_villa' },
  '1216644012125058': { days: 730, property: 'legobi_villa' },
};

async function initDb() {
  const sql = neon(process.env.DATABASE_URL);
  await sql`
    CREATE TABLE IF NOT EXISTS sms_followups (
      id SERIAL PRIMARY KEY,
      phone TEXT NOT NULL,
      task_gid TEXT NOT NULL,
      task_name TEXT NOT NULL,
      property TEXT NOT NULL,
      followup_date TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;
  return sql;
}

async function getOpenTasksForPhone(phone) {
  // Figure out which property this phone belongs to
  const property = Object.entries(ASSIGNEES).find(
    ([, a]) => a.phone === phone
  )?.[0];

  if (!property) return { property: null, tasks: [] };

  const tasks = [];
  for (const [sectionGid, meta] of Object.entries(FREQUENCY_SECTIONS)) {
    if (meta.property !== property) continue;
    const sectionTasks = await getAllTasks(sectionGid, 'gid,name,due_on,completed', true);
    tasks.push(...sectionTasks.filter(t => !t.completed));
  }

  return { property, tasks };
}

async function markTaskComplete(taskGid, completedDate) {
  // Asana doesn't allow setting completed_at directly — mark complete and update due_on
  await asana('PUT', `/tasks/${taskGid}`, { completed: true });
  // Set due_on to the actual completion date so scheduler uses it for next cycle
  await asana('PUT', `/tasks/${taskGid}`, { due_on: completedDate });
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d) && d.toISOString().slice(0, 10) === value ? value : null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch (err) {
    console.error('[sms-reply] Failed to read request body:', err.message);
    return res.status(400).json({ error: 'bad_request' });
  }

  if (!verifyQuoSignature(rawBody, req.headers?.['openphone-signature'])) {
    console.log('[sms-reply] Missing or invalid webhook signature — rejecting');
    return res.status(401).json({ error: 'invalid_signature' });
  }

  // Only the signed bytes are trusted; req.body may differ from what was signed.
  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'invalid_json' });
  }

  // Quo webhook payload — message.received event
  const event = payload?.event || payload?.type;
  if (event !== 'message.received' && event !== 'message_received') {
    return res.status(200).json({ ignored: true });
  }

  const messageBody = payload?.data?.object?.body
    || payload?.data?.body
    || payload?.body
    || '';

  const fromPhone = payload?.data?.object?.from
    || payload?.data?.from
    || payload?.from
    || '';

  if (!messageBody || !fromPhone) {
    console.log('[sms-reply] Missing body or from — ignoring');
    return res.status(200).json({ ignored: true });
  }

  console.log(`[sms-reply] Message from ${fromPhone}: "${messageBody}"`);

  // Identify who sent this
  const assigneeEntry = Object.entries(ASSIGNEES).find(
    ([, a]) => a.phone === fromPhone
  );

  if (!assigneeEntry) {
    console.log(`[sms-reply] Unknown sender ${fromPhone} — ignoring`);
    return res.status(200).json({ ignored: true });
  }

  const [property, assignee] = assigneeEntry;
  const { tasks } = await getOpenTasksForPhone(fromPhone);

  if (!tasks.length) {
    console.log(`[sms-reply] No open tasks for ${assignee.name}`);
    return res.status(200).json({ ok: true });
  }

  const sql = await initDb();

  // Build task list for Claude
  const taskList = tasks.map(t => `- "${t.name}" (due: ${t.due_on || 'not set'}, GID: ${t.gid})`).join('\n');

  // Ask Claude to interpret the message
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  const claudeResponse = await client.messages.create({
    model: 'claude-sonnet-4-5',
    max_tokens: 1000,
    messages: [{
      role: 'user',
      content: `You are processing a text reply from a vacation rental maintenance worker named ${assignee.name}.

They replied: "${messageBody}"

Their open maintenance tasks are:
${taskList}

Today is ${today()}.

Based on their message, determine what action to take. You must respond with ONLY valid JSON in this exact format:

{
  "action": "mark_complete" | "update_date" | "schedule_followup" | "ask_clarification" | "no_action",
  "task_gid": "the GID of the task they're referring to, or null if unclear",
  "task_name": "the name of the task, or null",
  "completed_date": "YYYY-MM-DD if they said when they did it, or today's date if they said they did it without specifying, or null",
  "followup_date": "YYYY-MM-DD if they said they'll do it on a future date, or null",
  "reasoning": "brief explanation of your decision"
}

Rules:
- task_gid must be one of the GIDs in the open task list above
- If they clearly say they did a specific task, use "mark_complete"
- If they say they did it on a past date, use "mark_complete" with that completed_date
- If they say they'll do it on a future date, use "schedule_followup" with that followup_date
- If the message is too vague to identify which task (e.g. just "done" with multiple open tasks), use "ask_clarification"
- If you can't match to any task, use "no_action"`
    }]
  });

  let decision;
  try {
    const raw = claudeResponse.content[0].text.replace(/```json|```/g, '').trim();
    decision = JSON.parse(raw);
  } catch (err) {
    console.error('[sms-reply] Failed to parse Claude response:', err.message);
    return res.status(200).json({ ok: true, error: 'parse_failed' });
  }

  // The model output is untrusted (the sender's text is in its prompt): only act on a
  // task from the sender's own open list, and never text model-written content.
  const task = typeof decision?.task_gid === 'string'
    ? tasks.find(t => t.gid === decision.task_gid) || null
    : null;
  const completedDate = validDate(decision?.completed_date);
  const followupDate = validDate(decision?.followup_date);

  console.log(`[sms-reply] Decision: ${decision?.action} for ${task ? `"${task.name}"` : 'no listed task'}`);

  switch (decision?.action) {
    case 'mark_complete': {
      if (!task) break;
      const date = completedDate || today();
      await markTaskComplete(task.gid, date);
      console.log(`[sms-reply] ✅ Marked "${task.name}" complete on ${date}`);
      // No reply sent — they don't need confirmation
      break;
    }

    case 'update_date': {
      if (!task || !completedDate) break;
      await asana('PUT', `/tasks/${task.gid}`, { due_on: completedDate });
      console.log(`[sms-reply] 📅 Updated due date for "${task.name}" to ${completedDate}`);
      break;
    }

    case 'schedule_followup': {
      if (!task || !followupDate) break;
      await sql`
        INSERT INTO sms_followups (phone, task_gid, task_name, property, followup_date)
        VALUES (${fromPhone}, ${task.gid}, ${task.name}, ${property}, ${followupDate})
      `;
      console.log(`[sms-reply] ⏰ Follow-up scheduled for "${task.name}" on ${followupDate}`);
      await sendSMS({ to: fromPhone, message: `Got it — we'll check back on "${task.name}" on ${followupDate}.` });
      break;
    }

    case 'ask_clarification': {
      const names = tasks.slice(0, 5).map(t => `"${t.name}"`).join(', ');
      await sendSMS({ to: fromPhone, message: `Which task do you mean? Open tasks: ${names}` });
      console.log(`[sms-reply] ❓ Sent clarification request to ${assignee.name}`);
      break;
    }

    case 'no_action':
    default:
      console.log(`[sms-reply] No action taken`);
      break;
  }

  return res.status(200).json({ ok: true, action: decision.action });
}
