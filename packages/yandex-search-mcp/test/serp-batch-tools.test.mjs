/** The batch tools through the real server over stdio, with fetch stubbed. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { callTool, textOf } from '../../../scripts/lib/call-tool.mjs';
import { listBatchIds, readBatch } from '../src/batch-store.mjs';

const dir = mkdtempSync(join(tmpdir(), 'serp-tools-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const env = {
  PATH: process.env.PATH ?? '',
  YANDEX_SEARCH_API_KEY: 'smoke',
  YANDEX_FOLDER_ID: 'smoke',
  YANDEX_SEARCH_STATE_DIR: dir,
};
const xml =
  '<yandexsearch><results><grouping><group><doc><url>https://a.ru/</url><title>A</title></doc></group></grouping></results></yandexsearch>';
const fixtures = [
  { match: '/v2/web/searchAsync', method: 'POST', body: { id: 'op1', done: false } },
  { match: '/operations/op1', body: { done: true, response: { rawData: Buffer.from(xml).toString('base64') } } },
];
const call = async (name, args, extraEnv = {}) =>
  callTool('yandex-search-mcp', name, args, fixtures, { env: { ...env, ...extraEnv } });

test('plan, confirm, submit in one process, collect in another', async () => {
  const args = { queries: ['q'], regions: [225] };
  const plan = JSON.parse(textOf(await call('submit-serp-batch', args)));
  assert.deepEqual([plan.status, plan.planned_paid_requests, plan.sent], ['confirmation_required', 1, 0]);

  const sent = JSON.parse(textOf(await call('submit-serp-batch', { ...args, confirm_paid_requests: 1 })));
  assert.deepEqual([sent.sent, sent.depth, sent.counts], [1, 20, { pending: 1 }]);

  const got = JSON.parse(textOf(await call('get-serp-batch', { batch_id: sent.batch_id, site: 'a.ru' })));
  assert.equal(got.rows[0].site.position, 1);
  assert.equal(JSON.parse(textOf(await call('get-serp-batch', {}))).batches.length, 1);
});

test('the operator limit reaches the tool', async () => {
  const args = { queries: ['a', 'b'], regions: [225], confirm_paid_requests: 2 };
  const result = await call('submit-serp-batch', args, { YANDEX_SEARCH_MAX_PAID_REQUESTS: '1' });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /the limit per call is 1/);
});

test('a client sees progress, and cancelling the call stops the spending', async () => {
  const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
  const stateDir = join(dir, 'cancel');
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        '--import',
        new URL('../../../scripts/lib/fetch-stub.mjs', import.meta.url).href,
        path('../src/index.mjs'),
      ],
      env: { ...env, YANDEX_SEARCH_STATE_DIR: stateDir, MCP_FETCH_FIXTURES: JSON.stringify(fixtures) },
      stderr: 'ignore',
    }),
  );
  try {
    const controller = new AbortController();
    const seen = [];
    const args = { queries: ['a', 'b', 'c'], regions: [225], confirm_paid_requests: 3 };
    const onprogress = (progress) => {
      seen.push([progress.progress, progress.total]);
      controller.abort();
    };
    const options = { onprogress, signal: controller.signal };
    await assert.rejects(client.callTool({ name: 'submit-serp-batch', arguments: args }, undefined, options));
    assert.deepEqual(seen, [[1, 3]]);
    // Long enough for the two remaining requests, had they not been stopped.
    await new Promise((resolve) => setTimeout(resolve, 2600));
    const [id] = listBatchIds(stateDir);
    assert.deepEqual(
      readBatch(stateDir, id).rows.map((row) => row.status),
      ['pending', 'not_sent', 'not_sent'],
    );
  } finally {
    await client.close();
  }
});
