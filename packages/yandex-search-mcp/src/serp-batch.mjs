/**
 * Deferred (asynchronous) Yandex search for a list of queries and regions.
 *
 * Every POST to searchAsync is billed, so submitting never retries: one planned
 * row is at most one request. Collecting results is free and can be repeated.
 */
import { appendEvent, createBatch, listBatchIds, readBatch } from './batch-store.mjs';
import { EMPTY_RESULT_ERROR_CODES, parseError, parseSearchResults } from './parse.mjs';

const SUBMIT_URL = 'https://searchapi.api.cloud.yandex.net/v2/web/searchAsync';
const OPERATION_URL = 'https://operation.api.cloud.yandex.net/operations/';

// Yandex Search API quotas: 1 deferred request and 10 result requests per second.
export const SUBMIT_INTERVAL_MS = 1100;
export const COLLECT_INTERVAL_MS = 110;
const REQUEST_TIMEOUT_MS = 30_000;
const RESULT_TTL_MS = 12 * 60 * 60 * 1000;

const MAX_QUERY_CHARS = 400;
const MAX_QUERY_WORDS = 40;
const MAX_CONSECUTIVE_FAILURES = 3;

const DEFAULT_PAID_LIMIT = 100;
const MAX_PAID_LIMIT = 1000;

const ENGINE = 'yandex';
// Region affects ranking only for the Russian and Turkish search types, so the
// type is fixed instead of being guessed from the query's alphabet.
const SEARCH_TYPE = 'SEARCH_TYPE_RU';

/** The operator's ceiling on paid requests per call. The model cannot raise it. */
export function paidRequestLimit(env = process.env) {
  const raw = env.YANDEX_SEARCH_MAX_PAID_REQUESTS;
  if (!raw) return DEFAULT_PAID_LIMIT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_PAID_LIMIT) {
    throw new Error(`YANDEX_SEARCH_MAX_PAID_REQUESTS must be an integer from 1 to ${MAX_PAID_LIMIT}, got "${raw}"`);
  }
  return value;
}

/** Spaces calls out. One pacer serves the whole process, so concurrent tool calls share the quota. */
export function createPacer(intervalMs, { sleep, clock = () => performance.now() }) {
  let last = Number.NEGATIVE_INFINITY;
  let queue = Promise.resolve();
  return () => {
    // The wait is computed when a call's turn comes, so a late timer cannot release several at once.
    queue = queue.then(async () => {
      const wait = last + intervalMs - clock();
      if (wait > 0) await sleep(wait);
      last = clock();
    });
    return queue;
  };
}

export function planRows(queries, regions) {
  const unique = [...new Set(queries.map((query) => query.trim()))];
  for (const query of unique) {
    if (!query) throw new Error('Empty query in the list');
    if (query.length > MAX_QUERY_CHARS || query.split(/\s+/).length > MAX_QUERY_WORDS) {
      throw new Error(
        `Query is longer than ${MAX_QUERY_CHARS} characters or ${MAX_QUERY_WORDS} words: "${query.slice(0, 80)}"`,
      );
    }
  }
  return [...new Set(regions)].flatMap((region) => unique.map((query) => ({ query, region })));
}

function requestBody({ query, region }, { depth, folderId }) {
  return {
    query: {
      searchType: SEARCH_TYPE,
      queryText: query,
      familyMode: 'FAMILY_MODE_MODERATE',
      page: '0',
      // A corrected query would be measured under the original one's name.
      fixTypoMode: 'FIX_TYPO_MODE_OFF',
    },
    sortSpec: { sortMode: 'SORT_MODE_BY_RELEVANCE', sortOrder: 'SORT_ORDER_DESC' },
    groupSpec: { groupMode: 'GROUP_MODE_DEEP', groupsOnPage: String(depth), docsInGroup: '1' },
    maxPassages: '1',
    region: String(region),
    l10n: 'LOCALIZATION_RU',
    folderId,
    responseFormat: 'FORMAT_XML',
  };
}

async function request(fetchImpl, url, init) {
  // fetch replays a POST on 307/308 by itself; that would be a second paid request.
  const response = await fetchImpl(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* reported by the caller together with the status */
  }
  return { status: response.status, ok: response.ok, body, text: text.slice(0, 300) };
}

const isAuthError = (status) => status === 401 || status === 403;

/**
 * Sends one deferred request per planned row and records every operation id.
 * Stops early on an auth error, on three failures in a row, or when the client cancels.
 */
export async function submitBatch({ queries, regions, depth, confirmPaidRequests }, deps) {
  const { apiKey, folderId, dir, limit, fetchImpl, paceSubmit, now, signal, onProgress } = deps;
  const rows = planRows(queries, regions);
  if (rows.length > limit) {
    throw new Error(
      `${rows.length} paid requests planned, the limit per call is ${limit}. Nothing was sent. Split the list; ` +
        'only the operator can change the limit (YANDEX_SEARCH_MAX_PAID_REQUESTS).',
    );
  }
  if (confirmPaidRequests !== rows.length) {
    return {
      status: 'confirmation_required',
      planned_paid_requests: rows.length,
      sent: 0,
      message: `Nothing was sent. Tell the user this makes ${rows.length} paid requests, then repeat the call with confirm_paid_requests: ${rows.length}.`,
    };
  }

  const id = createBatch(dir, { engine: ENGINE, search_type: SEARCH_TYPE, depth, rows }, now());
  let sent = 0;
  let failures = 0;
  let stopped = null;
  for (const [i, row] of rows.entries()) {
    await paceSubmit();
    if (signal?.aborted) {
      stopped = 'cancelled by the client';
      break;
    }
    // Written first: a crash after this line leaves a row that says "may be billed".
    appendEvent(dir, id, { t: 'send', i, at: now().toISOString() });
    sent++;
    let status = null;
    let operationId = null;
    let error;
    try {
      const reply = await request(fetchImpl, SUBMIT_URL, {
        method: 'POST',
        headers: { Authorization: `Api-Key ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody(row, { depth, folderId })),
      });
      status = reply.status;
      const refusal = reply.body?.error;
      if (refusal) {
        error = { stage: 'submit', code: refusal.code ?? status, message: refusal.message ?? 'Operation failed' };
      } else if (reply.ok && typeof reply.body?.id === 'string' && reply.body.id) {
        operationId = reply.body.id;
      } else {
        error = { stage: 'submit', code: status, message: reply.body?.message ?? reply.text };
      }
    } catch (err) {
      error = { stage: 'submit', code: null, message: err.message };
    }
    if (error) {
      // Without a 4xx refusal it is unknown whether Yandex accepted the request.
      error.may_be_billed = !(status >= 400 && status < 500);
      appendEvent(dir, id, { t: 'fail', i, error });
      failures++;
      if (isAuthError(status)) stopped = `HTTP ${status}: the key or its role was refused`;
      else if (failures >= MAX_CONSECUTIVE_FAILURES) stopped = `${failures} failures in a row`;
    } else {
      failures = 0;
      try {
        appendEvent(dir, id, { t: 'op', i, id: operationId });
      } catch (err) {
        // Paid for and not on disk: stop spending and hand the id to the caller.
        throw new Error(
          `Batch ${id} stopped after ${sent} paid requests: cannot write its journal (${err.message}). ` +
            `Unrecorded operation ${operationId}: query "${row.query}", region ${row.region}.`,
        );
      }
    }
    await onProgress?.(sent, rows.length);
    if (stopped) break;
  }

  const batch = readBatch(dir, id);
  return {
    batch_id: id,
    ...describeBatch(batch),
    sent,
    ...(stopped ? { stopped } : {}),
    errors: batch.rows.filter((row) => row.status === 'error').map((row) => describeRow(batch, row)),
  };
}

function describeBatch({ engine, search_type, depth, created_at, rows }) {
  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return { engine, search_type, depth, created_at, total_rows: rows.length, counts };
}

/** Decodes a finished operation. Anything that is not a readable result page is an error, not "nothing found". */
function readOperation(operation) {
  const fail = (code, message) => ({ error: { stage: 'search', code, message } });
  if (operation.error) return fail(operation.error.code ?? null, operation.error.message ?? 'Operation failed');
  const rawData = operation.response?.rawData;
  if (!rawData) return fail(null, 'The finished operation has no rawData');
  const xml = Buffer.from(rawData, 'base64').toString('utf8');
  // The parser reads complete groups only, so a cut page would look like a shorter one.
  if (!xml.trimEnd().endsWith('</yandexsearch>')) return fail(null, 'The result page is incomplete');
  const apiError = parseError(xml);
  if (apiError && EMPTY_RESULT_ERROR_CODES.has(apiError.code)) return { results: [] };
  if (apiError) return fail(apiError.code, apiError.message);
  const results = parseSearchResults(xml).map(({ position, url, title }) => ({ position, url, title }));
  if (results.length === 0) return fail(null, 'The response has neither results nor an error code');
  return { results };
}

/** Asks Yandex for every row that is still pending. Returns problems that leave a row pending. */
async function collectPending(batch, { apiKey, dir, fetchImpl, paceCollect, now, signal }) {
  const problems = new Map();
  // Only a dead connection stops the round: rows that Yandex answers with an
  // error must not keep the ready ones behind them from being collected.
  let unreachable = 0;
  for (const [i, row] of batch.rows.entries()) {
    if (row.status !== 'pending') continue;
    if (signal?.aborted || unreachable >= MAX_CONSECUTIVE_FAILURES) break;
    await paceCollect();
    let reply;
    try {
      reply = await request(fetchImpl, OPERATION_URL + encodeURIComponent(row.operation_id), {
        headers: { Authorization: `Api-Key ${apiKey}` },
      });
    } catch (err) {
      problems.set(i, err.message);
      unreachable++;
      continue;
    }
    unreachable = 0;
    if (!reply.ok || !reply.body) {
      const expired = now().getTime() - Date.parse(row.submitted_at) > RESULT_TTL_MS;
      if (reply.status === 404 && expired) {
        const message = 'Result expired: Yandex keeps deferred results for 12 hours';
        appendEvent(dir, batch.id, { t: 'fail', i, error: { stage: 'collect', code: 404, message } });
      } else {
        problems.set(i, `HTTP ${reply.status}: ${reply.body?.message ?? reply.text}`);
        if (isAuthError(reply.status)) break;
      }
      continue;
    }
    if (!reply.body.done && !reply.body.error) continue;
    const { error, results } = readOperation(reply.body);
    const at = reply.body.modifiedAt ?? now().toISOString();
    appendEvent(dir, batch.id, error ? { t: 'fail', i, error } : { t: 'done', i, at, results });
  }
  return problems;
}

const bareHost = (host) => host.toLowerCase().replace(/^www\./, '');

/** Accepts "example.com", "www.example.com" or a full URL. */
export function normalizeSite(site) {
  try {
    return bareHost(new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`).hostname);
  } catch {
    throw new Error(`Invalid site "${site}"`);
  }
}

/**
 * Where the site stands in one row. `position` is null for every status but
 * "found", and only "not_in_top" means the site was looked for and is absent:
 * an address that cannot be read might have been the site, so it gives "error".
 */
export function sitePosition(row, site) {
  if (row.status !== 'ok' && row.status !== 'empty') return { status: row.status, position: null };
  const hit = row.results.find(({ url }) => {
    try {
      const host = bareHost(new URL(url).hostname);
      return host === site || host.endsWith(`.${site}`);
    } catch {
      return false;
    }
  });
  if (hit) return { status: 'found', position: hit.position, url: hit.url };
  const unreadable = row.results.filter(({ url }) => !URL.canParse(url)).map(({ position }) => position);
  if (unreadable.length > 0) {
    return { status: 'error', position: null, message: `Unreadable address at position ${unreadable.join(', ')}` };
  }
  return { status: 'not_in_top', position: null, checked: row.results.length };
}

function describeRow({ engine, search_type }, row) {
  const { query, region, status, submitted_at, measured_at, error, results } = row;
  return { engine, search_type, query, region, status, submitted_at, measured_at, error, results };
}

export async function getBatch({ batchId, site, offset, limit }, deps) {
  const { dir } = deps;
  if (!batchId) {
    const batches = listBatchIds(dir)
      .slice(0, 20)
      .map((id) => {
        try {
          return { batch_id: id, ...describeBatch(readBatch(dir, id)) };
        } catch (err) {
          return { batch_id: id, error: err.message };
        }
      });
    return { batches };
  }
  const host = site === undefined ? null : normalizeSite(site);
  let batch = readBatch(dir, batchId);
  let problems = new Map();
  if (batch.rows.some((row) => row.status === 'pending')) {
    problems = await collectPending(batch, { ...deps, apiKey: deps.getApiKey() });
    batch = readBatch(dir, batchId);
  }
  const rows = batch.rows.slice(offset, offset + limit).map((row, k) => ({
    ...describeRow(batch, row),
    ...(problems.has(offset + k) ? { check_error: problems.get(offset + k) } : {}),
    ...(host ? { site: sitePosition(row, host) } : {}),
  }));
  const next = offset + rows.length;
  return {
    batch_id: batchId,
    ...describeBatch(batch),
    ...(problems.size > 0 ? { check_errors: problems.size } : {}),
    ...(host ? { site: host } : {}),
    offset,
    next_offset: next < batch.rows.length ? next : null,
    rows,
  };
}
