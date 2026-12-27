/** A bid is set on a keyword, an ad group or a campaign, and the answer names whichever it was. */
export const BID_ID_FIELDS = ['KeywordId', 'AdGroupId', 'CampaignId'];

/**
 * Direct answers a batch write with HTTP 200 and one entry per item, and an item
 * that was refused carries `Errors` instead of an id. Counting entries would
 * report refused items as done.
 */
export function summarizeResults(items, idFields = ['Id', 'Ids']) {
  const results = Array.isArray(items) ? items : [];
  const ok = results.filter((r) => !r.Errors?.length && idFields.some((field) => r[field])).length;
  const problems = results
    .filter((r) => r.Errors?.length || r.Warnings?.length)
    .map((r) =>
      [
        ...(r.Errors || []).map((e) => `Error ${e.Code}: ${e.Message}`),
        ...(r.Warnings || []).map((w) => `Warning ${w.Code}: ${w.Message}`),
      ].join('; '),
    )
    .join(' | ');
  return {
    ok,
    note: problems ? ` Errors/Warnings: ${problems}` : '',
    // Nothing went through: a client that looks only at the status must see a failure.
    failure: ok === 0 && results.some((r) => r.Errors?.length) ? { isError: true } : {},
  };
}
