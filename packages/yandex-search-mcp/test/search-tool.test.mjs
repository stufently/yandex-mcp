/** The synchronous search tool through the real server, with fetch stubbed. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, textOf } from '../../../scripts/lib/call-tool.mjs';

const page = '<yandexsearch><response><error code="15">Ничего не найдено</error></response></yandexsearch>';
const search = (body) => callTool('yandex-search-mcp', 'search', { query: 'q' }, [{ match: '/v2/web/search', body }]);
const encoded = (xml) => ({ rawData: Buffer.from(xml).toString('base64') });

test('only a complete page with error 15 means "nothing found"', async () => {
  const empty = await search(encoded(page));
  assert.ok(!empty.isError);
  assert.match(textOf(empty), /No results found/);

  for (const [body, message] of [
    [{}, /without a result page/],
    [encoded(page.slice(0, -5)), /incomplete result page/],
    [encoded('<yandexsearch><response/></yandexsearch>'), /neither results nor an error code/],
  ]) {
    const failed = await search(body);
    assert.equal(failed.isError, true);
    assert.match(textOf(failed), message);
  }
});
