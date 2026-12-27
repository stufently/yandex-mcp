import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, textOf } from '../../../scripts/lib/call-tool.mjs';
import { summarizeResults } from '../src/results.mjs';

test('refused items are not counted as done and their errors are shown', () => {
  const refused = { Errors: [{ Code: 8800, Message: 'Object not found' }] };
  const warned = { Id: 2, Warnings: [{ Code: 10020, Message: 'Already suspended' }] };
  assert.deepEqual(summarizeResults([{ Id: 1 }, warned, refused]), {
    ok: 2,
    note: ' Errors/Warnings: Warning 10020: Already suspended | Error 8800: Object not found',
    failure: {},
  });
  assert.deepEqual(summarizeResults([{ KeywordId: 7 }], ['KeywordId']), { ok: 1, note: '', failure: {} });
  assert.deepEqual(summarizeResults(undefined), { ok: 0, note: '', failure: {} });
  assert.deepEqual(summarizeResults([refused]).failure, { isError: true });
  // An entry that names the item and still carries an error was not applied.
  assert.equal(summarizeResults([{ Id: 3, ...refused }]).ok, 0);
  // Nothing was refused here, so the call itself did not fail.
  assert.deepEqual(summarizeResults([{ Warnings: warned.Warnings }]).failure, {});
});

test('a fully refused batch reaches the client as an error, a partly refused one does not', async () => {
  const refused = { Errors: [{ Code: 8800, Message: 'Object not found' }] };
  for (const [name, args, key, results, isError, text] of [
    ['suspend_campaigns', { ids: [1, 2] }, 'SuspendResults', [{ Id: 1 }, refused], undefined, /applied to 1 of 2/],
    ['suspend_campaigns', { ids: [1] }, 'SuspendResults', [refused], true, /applied to 0 of 1.*Error 8800/],
    [
      'set_keyword_bids',
      { bids_json: '[{},{},{}]', confirm: true },
      'SetResults',
      [{ KeywordId: 4 }, { CampaignId: 5 }, refused],
      undefined,
      /2 bids set.*8800/,
    ],
    ['add_ads', { items_json: '[{}]' }, 'AddResults', [refused], true, /0 items added.*Error 8800/],
    ['set_keyword_bids', { bids_json: '[{}]', confirm: true }, 'SetResults', [refused], true, /0 bids set.*8800/],
    [
      'set_auto_keyword_bids',
      { bids_json: '[{},{}]', confirm: true },
      'SetAutoResults',
      [{ AdGroupId: 5 }, refused],
      undefined,
      /1 auto bids set.*8800/,
    ],
    [
      'set_auto_keyword_bids',
      { bids_json: '[{}]', confirm: true },
      'SetAutoResults',
      [refused],
      true,
      /0 auto bids set.*8800/,
    ],
    [
      'set_bid_modifiers',
      { modifiers_json: '[{},{}]', confirm: true },
      'SetResults',
      [{ Id: 5 }, refused],
      undefined,
      /1 modifiers set.*8800/,
    ],
    [
      'set_bid_modifiers',
      { modifiers_json: '[{}]', confirm: true },
      'SetResults',
      [refused],
      true,
      /0 modifiers set.*8800/,
    ],
    ['add_bid_modifiers', { items_json: '[{}]' }, 'AddResults', [{ Ids: [5, 6] }], undefined, /1 items added/],
    [
      'update_campaigns',
      { items_json: '[{},{}]', confirm: true },
      'UpdateResults',
      [{ Id: 5 }, refused],
      undefined,
      /1 items updated.*8800/,
    ],
    [
      'update_campaigns',
      { items_json: '[{}]', confirm: true },
      'UpdateResults',
      [refused],
      true,
      /0 items updated.*8800/,
    ],
  ]) {
    const result = await callTool('yandex-direct-mcp', name, args, [
      { match: '/json/v5/', body: { result: { [key]: results } } },
    ]);
    assert.equal(result.isError, isError, name);
    assert.match(textOf(result), text);
  }
});

test('a report filter reaches Direct', async () => {
  const filter = [{ Field: 'CampaignId', Operator: 'EQUALS', Values: ['7'] }];
  const args = {
    report_type: 'CAMPAIGN_PERFORMANCE_REPORT',
    field_names: ['Cost'],
    date_range_type: 'TODAY',
    filter_json: JSON.stringify(filter),
  };
  const fixture = { match: '/reports', bodyIncludes: `"Filter":${JSON.stringify(filter)}`, body: {} };
  const result = await callTool('yandex-direct-mcp', 'create_report', args, [fixture]);
  assert.equal(result.isError, undefined, textOf(result));
});

test('a report filter that is not an array is refused instead of being dropped', async () => {
  const args = {
    report_type: 'CAMPAIGN_PERFORMANCE_REPORT',
    field_names: ['Cost'],
    date_range_type: 'TODAY',
    filter_json: '{"Field":"CampaignId"}',
  };
  const result = await callTool('yandex-direct-mcp', 'create_report', args, [{ match: '/reports', body: {} }]);
  assert.equal(result.isError, true);
  assert.match(textOf(result), /filter_json must be a JSON array/);
});
