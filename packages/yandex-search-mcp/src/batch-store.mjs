/**
 * Local journal of deferred batches: one append-only JSONL file per batch.
 *
 * Operation ids are paid for and Yandex keeps their results for 12 hours, so
 * both are written down as soon as they are known. Appending (never rewriting)
 * lets one process submit a batch while another one collects it.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const BATCH_ID = /^\d{8}-\d{6}-[0-9a-f]{8}$/;

export function resolveStateDir(env = process.env) {
  return (
    env.YANDEX_SEARCH_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'yandex-search-mcp')
  );
}

function fileOf(dir, id) {
  if (!BATCH_ID.test(id)) throw new Error(`Invalid batch_id "${id}"`);
  return join(dir, `${id}.jsonl`);
}

/** Creates the journal. Throws when the directory is not writable, i.e. before anything is paid for. */
export function createBatch(dir, header, now) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const id = `${stamp}-${randomBytes(4).toString('hex')}`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const line = JSON.stringify({ t: 'batch', id, created_at: now.toISOString(), ...header });
  writeFileSync(fileOf(dir, id), `${line}\n`, { flag: 'wx', mode: 0o600 });
  return id;
}

export function appendEvent(dir, id, event) {
  // The leading newline keeps a line cut short by a crash from swallowing this one.
  appendFileSync(fileOf(dir, id), `\n${JSON.stringify(event)}\n`);
}

/**
 * Replays the journal. Row status:
 *   not_sent    never sent, costs nothing
 *   unconfirmed sent, the answer was never recorded (the process died): may be billed
 *   pending     accepted by Yandex, result not collected yet
 *   ok          results collected
 *   empty       Yandex found nothing for the query (error code 15)
 *   error       no measurement; `error` says why
 */
export function readBatch(dir, id) {
  let text;
  try {
    text = readFileSync(fileOf(dir, id), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`Batch ${id} not found in ${dir}`);
    throw err;
  }
  // A line cut short by a crash is skipped: its row keeps the previous status,
  // which is still true ("may be billed" or "not collected yet").
  const [header, ...events] = text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  if (header?.t !== 'batch') throw new Error(`Batch ${id} in ${dir} has no readable header`);
  const { rows: planned, t: _t, ...batch } = header;
  const rows = planned.map((row) => ({ ...row, status: 'not_sent' }));
  for (const { t, i, ...event } of events) {
    if (t === 'send') Object.assign(rows[i], { status: 'unconfirmed', submitted_at: event.at });
    else if (t === 'op') Object.assign(rows[i], { status: 'pending', operation_id: event.id });
    else if (t === 'fail') Object.assign(rows[i], { status: 'error', error: event.error });
    else if (t === 'done') {
      const { at, results } = event;
      Object.assign(rows[i], { status: results.length > 0 ? 'ok' : 'empty', measured_at: at, results });
    }
  }
  return { ...batch, rows };
}

export function listBatchIds(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return names
    .map((name) => name.replace(/\.jsonl$/, ''))
    .filter((id) => BATCH_ID.test(id))
    .sort()
    .reverse();
}
