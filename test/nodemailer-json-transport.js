/**
 * Test stand-in for the nodemailer package entry.
 * createTransport still builds the message with Nodemailer 8.0.7's Mailer
 * and JSON transport, which compile the HTML part without sending SMTP.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

export function createTransport() {
  const Mailer = require(path.join(root, 'node_modules/nodemailer/lib/mailer/index.js'));
  const JSONTransport = require(path.join(root, 'node_modules/nodemailer/lib/json-transport/index.js'));
  const options = { jsonTransport: true, skipEncoding: true };
  const transport = new Mailer(new JSONTransport(options), options);
  const sendMail = transport.sendMail.bind(transport);
  transport.sendMail = async (data) => {
    const snapshot = {
      from: data.from,
      to: data.to,
      subject: data.subject,
      html: data.html,
      text: data.text,
    };
    const info = await sendMail(data);
    const bucket = globalThis.__dwelliaSentMail;
    if (bucket) bucket.push({ snapshot, info });
    return info;
  };
  return transport;
}
