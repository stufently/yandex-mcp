/**
 * Deferred batches: the paid-request cap, no retries, and the difference between
 * "not in the top" and "not measured". No network: fetch and sleep are fakes.
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { appendEvent, readBatch, resolveStateDir } from '../src/batch-store.mjs';
import {
  createPacer,
  getBatch,
  normalizeSite,
  paidRequestLimit,
  planRows,
  sitePosition,
  submitBatch,
} from '../src/serp-batch.mjs';

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'serp-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const b64 = (xml) => Buffer.from(xml, 'utf8').toString('base64');
const doc = (url) => `<group><doccount>1</doccount><doc id="1"><url>${url}</url><title>T ${url}</title></doc></group>`;
const page = (...urls) =>
  b64(
    `<yandexsearch><response><results><grouping attr="d">${urls.map(doc).join('')}</grouping></results></response></yandexsearch>`,
  );
const xmlError = (code, text) =>
  b64(`<yandexsearch><response><error code="${code}">${text}</error></response></yandexsearch>`);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/** `onSubmit(n)` / `onCollect(id)` answer the calls; everything sent is recorded. */
function fakes({
  onSubmit = (n) => json({ id: `op${n}`, done: false }),
  onCollect = () => json({ done: false }),
} = {}) {
  const calls = { submit: [], collect: [], sleeps: [] };
  let time = 0;
  const timer = {
    clock: () => time,
    sleep: async (ms) => {
      calls.sleeps.push(ms);
      time += ms;
    },
  };
  return {
    calls,
    deps: {
      apiKey: 'k',
      folderId: 'f',
      getApiKey: () => 'k',
      dir,
      limit: 100,
      now: () => new Date('2026-12-27T20:00:00Z'),
      paceSubmit: createPacer(1100, timer),
      paceCollect: createPacer(110, timer),
      fetchImpl: async (url, init) => {
        if (init.method === 'POST') {
          calls.submit.push({ url, init, body: JSON.parse(init.body) });
          return onSubmit(calls.submit.length);
        }
        const id = url.split('/').pop();
        calls.collect.push({ url, id, init });
        return onCollect(id);
      },
    },
  };
}

const submit = (deps, over = {}) =>
  submitBatch({ queries: ['a', 'b'], regions: [225], depth: 20, confirmPaidRequests: 2, ...over }, deps);
const collect = (deps, batchId, over = {}) => getBatch({ batchId, offset: 0, limit: 20, ...over }, deps);

test('without the exact confirmation nothing is sent and nothing is written', async () => {
  for (const confirmPaidRequests of [undefined, 1, 3]) {
    const { deps, calls } = fakes();
    const result = await submit(deps, { confirmPaidRequests });
    assert.equal(result.status, 'confirmation_required');
    assert.equal(result.planned_paid_requests, 2);
    assert.equal(calls.submit.length, 0);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test('a plan over the limit is refused as a whole, even when confirmed', async () => {
  const { deps, calls } = fakes();
  await assert.rejects(
    submit({ ...deps, limit: 3 }, { regions: [225, 213], confirmPaidRequests: 4 }),
    /4 paid requests planned, the limit per call is 3\. Nothing was sent/,
  );
  assert.equal(calls.submit.length, 0);
  const atLimit = await submit({ ...deps, limit: 4 }, { regions: [225, 213], confirmPaidRequests: 4 });
  assert.equal(atLimit.sent, 4);
  assert.equal(calls.submit.length, 4);
});

test('the limit comes from the operator, with a hard ceiling', () => {
  assert.equal(paidRequestLimit({}), 100);
  assert.equal(paidRequestLimit({ YANDEX_SEARCH_MAX_PAID_REQUESTS: '1000' }), 1000);
  for (const bad of ['0', '1001', '1.5', 'many', '-1']) {
    assert.throws(() => paidRequestLimit({ YANDEX_SEARCH_MAX_PAID_REQUESTS: bad }), /integer from 1 to 1000/);
  }
});

test('an unwritable state directory fails before the first paid request', async () => {
  const { deps, calls } = fakes();
  const blocked = join(dir, 'file');
  writeFileSync(blocked, '');
  await assert.rejects(submit({ ...deps, dir: join(blocked, 'x') }));
  assert.equal(calls.submit.length, 0);
});

test('every query goes to yandex.ru with an explicit region, one request a second', async () => {
  const { deps, calls } = fakes();
  const result = await submit(deps, { queries: ['купить', 'buy'], regions: [213, 225], confirmPaidRequests: 4 });
  assert.deepEqual(
    calls.submit.map(({ body }) => [body.query.queryText, body.region]),
    [
      ['купить', '213'],
      ['buy', '213'],
      ['купить', '225'],
      ['buy', '225'],
    ],
  );
  for (const { url, init, body } of calls.submit) {
    assert.equal(url, 'https://searchapi.api.cloud.yandex.net/v2/web/searchAsync');
    assert.equal(init.headers.Authorization, 'Api-Key k');
    assert.equal(init.redirect, 'error');
    assert.equal(body.query.searchType, 'SEARCH_TYPE_RU');
    assert.equal(body.query.page, '0');
    assert.equal(body.query.fixTypoMode, 'FIX_TYPO_MODE_OFF');
    assert.deepEqual(body.groupSpec, { groupMode: 'GROUP_MODE_DEEP', groupsOnPage: '20', docsInGroup: '1' });
    assert.equal(body.folderId, 'f');
  }
  assert.deepEqual(calls.sleeps, [1100, 1100, 1100]);
  assert.deepEqual(result.counts, { pending: 4 });
});

test('duplicates are paid for once; bad queries are refused', () => {
  assert.equal(planRows(['a', ' a ', 'b'], [225, 225]).length, 2);
  assert.throws(() => planRows(['a', ' '], [225]), /Empty query/);
  assert.throws(() => planRows(['x'.repeat(401)], [225]), /longer than/);
  assert.throws(() => planRows([Array(41).fill('x').join(' ')], [225]), /longer than/);
  assert.equal(planRows([Array(40).fill('x').join(' ')], [225]).length, 1);
});

test('a failed submit is never retried and says whether it may be billed', async () => {
  const answers = [
    () => json({ id: 'op?', message: 'boom' }, 500),
    () => json({ message: 'bad' }, 400),
    () => json({ done: false }),
  ];
  const { deps, calls } = fakes({
    onSubmit: (n) => (n === 4 ? Promise.reject(new Error('socket')) : answers[n - 1]()),
  });
  const result = await submit(deps, { queries: ['a', 'b'], confirmPaidRequests: 2 });
  assert.equal(calls.submit.length, 2);
  assert.deepEqual(
    result.errors.map(({ query, error }) => [query, error.code, error.message, error.may_be_billed]),
    [
      ['a', 500, 'boom', true],
      ['b', 400, 'bad', false],
    ],
  );
  assert.deepEqual([result.errors[0].engine, result.errors[0].search_type], ['yandex', 'SEARCH_TYPE_RU']);
  const more = await submit(deps, { queries: ['no id', 'throws'], confirmPaidRequests: 2 });
  assert.equal(calls.submit.length, 4);
  assert.deepEqual(
    more.errors.map(({ error }) => [error.code, error.may_be_billed]),
    [
      [200, true],
      [null, true],
    ],
  );
});

test('stops spending on a refused key, on three failures in a row, and on cancel', async () => {
  const queries = ['a', 'b', 'c', 'd', 'e'];
  const five = { queries, confirmPaidRequests: 5 };

  const auth = fakes({ onSubmit: () => json({ message: 'denied' }, 403) });
  const refused = await submit(auth.deps, five);
  assert.equal(auth.calls.submit.length, 1);
  assert.match(refused.stopped, /403/);
  assert.deepEqual(refused.counts, { error: 1, not_sent: 4 });

  const down = fakes({ onSubmit: () => json({}, 503) });
  assert.equal((await submit(down.deps, five)).sent, 3);

  // An operation refused at once has an id, but it is a failure all the same.
  const refusedOp = fakes({
    onSubmit: (n) => json({ id: `op${n}`, done: false, error: { code: 8, message: 'quota' } }),
  });
  const spent = await submit(refusedOp.deps, five);
  assert.deepEqual(spent.counts, { error: 3, not_sent: 2 });
  assert.deepEqual([spent.errors[0].error.code, spent.errors[0].error.message], [8, 'quota']);

  // A success in between resets the counter.
  const flaky = fakes({ onSubmit: (n) => (n === 3 ? json({ id: 'ok' }) : json({}, 503)) });
  assert.equal((await submit(flaky.deps, five)).sent, 5);

  const controller = new AbortController();
  const cancelled = fakes({
    onSubmit: (n) => {
      if (n === 2) controller.abort();
      return json({ id: `op${n}` });
    },
  });
  const result = await submit({ ...cancelled.deps, signal: controller.signal }, five);
  assert.equal(cancelled.calls.submit.length, 2);
  assert.deepEqual(result.counts, { pending: 2, not_sent: 3 });
});

test('an operation id that cannot be written down stops the batch and reaches the caller', async () => {
  const { deps, calls } = fakes({
    onSubmit: () => {
      rmSync(dir, { recursive: true });
      return json({ id: 'paid-op' });
    },
  });
  await assert.rejects(submit(deps), /stopped after 1 paid requests.*paid-op: query "a", region 225/);
  assert.equal(calls.submit.length, 1);
});

test('calls made at the same time share one quota', async () => {
  const { deps, calls } = fakes();
  await submit(deps);
  await submit(deps);
  assert.deepEqual(calls.sleeps, [1100, 1100, 1100]);

  // The first timer fires 250 ms late: the next call still keeps its distance.
  const waits = [];
  let time = 0;
  const sleep = async (ms) => {
    time += ms + (waits.length === 0 ? 250 : 0);
    waits.push(ms);
  };
  const pace = createPacer(100, { clock: () => time, sleep });
  await Promise.all([1, 2, 3].map(() => pace()));
  assert.deepEqual(waits, [100, 100]);
  assert.equal(time, 450);
});

test('an unreadable address is not proof that the site is absent', () => {
  const results = [
    { position: 1, url: '' },
    { position: 2, url: 'https://my.ru/' },
  ];
  assert.equal(sitePosition({ status: 'ok', results }, 'my.ru').position, 2);
  const other = sitePosition({ status: 'ok', results }, 'other.ru');
  assert.deepEqual(other, { status: 'error', position: null, message: 'Unreadable address at position 1' });
});

test('found, not in top, empty, error and pending are five different answers', async () => {
  const replies = {
    op1: json({
      done: true,
      modifiedAt: 'T1',
      response: { rawData: page('https://x.ru/', 'https://www.my.ru/p?a=1&amp;b=2') },
    }),
    op2: json({ done: true, response: { rawData: page('https://x.ru/', 'https://notmy.ru/') } }),
    op3: json({ done: true, response: { rawData: xmlError(15, 'ничего не нашлось') } }),
    op4: json({ done: true, response: { rawData: xmlError(32, 'quota') } }),
    op5: json({ done: false }),
  };
  const { deps, calls } = fakes({ onCollect: (id) => replies[id] });
  const { batch_id } = await submit(deps, { queries: ['q1', 'q2', 'q3', 'q4', 'q5'], confirmPaidRequests: 5 });
  const result = await collect(deps, batch_id, { site: 'https://my.ru/page' });

  assert.equal(calls.collect[0].url, 'https://operation.api.cloud.yandex.net/operations/op1');
  assert.equal(calls.collect[0].init.headers.Authorization, 'Api-Key k');
  assert.deepEqual(result.counts, { ok: 2, empty: 1, error: 1, pending: 1 });
  assert.deepEqual(
    result.rows.map((row) => row.site),
    [
      { status: 'found', position: 2, url: 'https://www.my.ru/p?a=1&b=2' },
      { status: 'not_in_top', position: null, checked: 2 },
      { status: 'not_in_top', position: null, checked: 0 },
      { status: 'error', position: null },
      { status: 'pending', position: null },
    ],
  );
  for (const row of result.rows) {
    assert.equal(row.engine, 'yandex');
    assert.equal(row.search_type, 'SEARCH_TYPE_RU');
    assert.equal(row.region, 225);
  }
  assert.equal(result.rows[0].measured_at, 'T1');
  assert.deepEqual(result.rows[0].results[0], { position: 1, url: 'https://x.ru/', title: 'T https://x.ru/' });
  assert.deepEqual(result.rows[3].error, { stage: 'search', code: 32, message: 'quota' });
});

test('an unreadable result is an error, never an empty page', async () => {
  const bad = [
    { done: true },
    { done: true, response: {} },
    { done: true, response: { rawData: b64('<yandexsearch><response></response></yandexsearch>') } },
    { done: true, error: { code: 13, message: 'internal' } },
    { done: false, error: { code: 1, message: 'cancelled' } },
    {
      done: true,
      response: {
        rawData: b64(Buffer.from(page('https://x.ru/', 'https://my.ru/'), 'base64').toString().slice(0, -90)),
      },
    },
  ];
  const { deps } = fakes({ onCollect: (id) => json(bad[Number(id.slice(2)) - 1]) });
  const { batch_id } = await submit(deps, { queries: ['1', '2', '3', '4', '5', '6'], confirmPaidRequests: 6 });
  const result = await collect(deps, batch_id, { site: 'my.ru' });
  assert.deepEqual(result.counts, { error: 6 });
  assert.ok(result.rows.every((row) => row.site.status === 'error'));
  assert.deepEqual(
    result.rows.map(({ error }) => [error.code, error.message]),
    [
      [null, 'The finished operation has no rawData'],
      [null, 'The finished operation has no rawData'],
      [null, 'The response has neither results nor an error code'],
      [13, 'internal'],
      [1, 'cancelled'],
      [null, 'The result page is incomplete'],
    ],
  );
});

test('collected rows are read from the journal, only pending ones are asked again', async () => {
  let ready = false;
  const { deps, calls } = fakes({
    onCollect: (id) =>
      id === 'op1' || ready
        ? json({ done: true, response: { rawData: page('https://x.ru/') } })
        : json({ done: false }),
  });
  const { batch_id } = await submit(deps);
  await collect(deps, batch_id);
  ready = true;
  await collect(deps, batch_id);
  const last = await getBatch({ batchId: batch_id, offset: 0, limit: 20 }, { ...deps, getApiKey: () => assert.fail() });
  assert.deepEqual(
    calls.collect.map(({ id }) => id),
    ['op1', 'op2', 'op2'],
  );
  assert.deepEqual(last.counts, { ok: 2 });
  assert.equal(calls.submit.length, 2);
});

test('a failed check leaves the row pending; 404 becomes final only after 12 hours', async () => {
  const { deps } = fakes({ onCollect: () => json({ message: 'nope' }, 404) });
  const { batch_id } = await submit(deps);
  const early = await collect(deps, batch_id);
  assert.deepEqual(early.counts, { pending: 2 });
  assert.equal(early.check_errors, 2);
  assert.equal(early.rows[0].check_error, 'HTTP 404: nope');

  const late = await collect({ ...deps, now: () => new Date('2026-12-28T08:00:01Z') }, batch_id);
  assert.deepEqual(late.counts, { error: 2 });
  assert.match(late.rows[0].error.message, /12 hours/);
});

test('collecting stops on a refused key or a dead connection, not on rows Yandex cannot answer', async () => {
  const five = { queries: ['1', '2', '3', '4', '5'], confirmPaidRequests: 5 };
  for (const [answer, asked] of [
    [() => json({}, 401), 1],
    [() => json({}, 500), 5],
    [() => Promise.reject(new Error('offline')), 3],
    [(id) => (id === 'op3' ? json({ done: false }) : Promise.reject(new Error('flaky'))), 5],
  ]) {
    const { deps, calls } = fakes({ onCollect: answer });
    const { batch_id } = await submit(deps, five);
    assert.deepEqual((await collect(deps, batch_id)).counts, { pending: 5 });
    assert.equal(calls.collect.length, asked);
  }
});

test('a check error belongs to its own row; other failures never expire a row', async () => {
  const { deps, calls } = fakes({ onCollect: (id) => json({ message: 'nope' }, id === 'op2' ? 500 : 200) });
  const { batch_id } = await submit(deps, { queries: ['a', 'b', 'c'], confirmPaidRequests: 3 });
  calls.sleeps.length = 0;
  const late = { ...deps, now: () => new Date('2026-12-29T00:00:00Z') };
  const result = await collect(late, batch_id, { offset: 1, limit: 2 });
  assert.deepEqual(result.counts, { pending: 3 });
  assert.deepEqual(
    result.rows.map((row) => row.check_error),
    ['HTTP 500: nope', undefined],
  );
  assert.deepEqual(calls.sleeps, [110, 110]);

  const asked = calls.collect.length;
  await collect({ ...late, signal: AbortSignal.abort() }, batch_id);
  assert.equal(calls.collect.length, asked);
});

test('rows are paged and batches are listed newest first', async () => {
  const { deps } = fakes();
  const first = await submit(deps);
  const second = await submit({ ...deps, now: () => new Date('2026-12-28T20:00:00Z') });
  const paged = await collect(deps, first.batch_id, { offset: 1, limit: 1 });
  assert.deepEqual([paged.rows.length, paged.rows[0].query, paged.next_offset], [1, 'b', null]);
  assert.equal((await collect(deps, first.batch_id, { limit: 1 })).next_offset, 1);
  const { batches } = await getBatch({}, deps);
  assert.deepEqual(
    batches.map((batch) => batch.batch_id),
    [second.batch_id, first.batch_id],
  );
  assert.deepEqual(await getBatch({}, { ...deps, dir: join(dir, 'missing') }), { batches: [] });

  writeFileSync(join(dir, `${second.batch_id}.jsonl`), '{"t":"bat');
  const damaged = (await getBatch({}, deps)).batches;
  assert.match(damaged[0].error, /no readable header/);
  assert.equal(damaged[1].total_rows, 2);
});

test('a crash between sending and recording shows as unconfirmed', async () => {
  const { deps } = fakes();
  const { batch_id } = await submit(deps);
  const file = join(dir, `${batch_id}.jsonl`);
  appendFileSync(file, '{"t":"send","i":0,"at":"2026-12-27T20:00:05Z"}\n{"t":"op","i":0,"i');
  assert.equal(readBatch(dir, batch_id).rows[0].status, 'unconfirmed');
  const result = await collect(deps, batch_id, { site: 'my.ru' });
  assert.deepEqual(result.rows[0].site, { status: 'unconfirmed', position: null });
  assert.equal(statSync(file).mode & 0o777, 0o600);

  appendEvent(dir, batch_id, { t: 'op', i: 0, id: 'kept' });
  assert.equal(readBatch(dir, batch_id).rows[0].operation_id, 'kept');
});

test('batch ids cannot leave the state directory; sites are normalized', async () => {
  const { deps } = fakes();
  await assert.rejects(collect(deps, '../../etc/passwd'), /Invalid batch_id/);
  await assert.rejects(collect(deps, '20261227-200000-deadbeef'), /not found/);
  const row = { status: 'ok', results: [{ position: 1, url: 'https://shop.example.com/a' }] };
  assert.equal(sitePosition(row, 'example.com').status, 'found');
  assert.equal(sitePosition(row, 'ample.com').status, 'not_in_top');
  assert.equal(normalizeSite('WWW.Example.com'), 'example.com');
  assert.equal(normalizeSite('http://a.example.com/x'), 'a.example.com');
  assert.throws(() => normalizeSite('http://'), /Invalid site/);
  assert.equal(resolveStateDir({ YANDEX_SEARCH_STATE_DIR: '/s' }), '/s');
  assert.equal(resolveStateDir({ XDG_STATE_HOME: '/x' }), '/x/yandex-search-mcp');
});
