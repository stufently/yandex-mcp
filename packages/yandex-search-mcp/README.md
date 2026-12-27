# yandex-search-mcp

MCP server for Yandex Search API v2 (Cloud). Search the web through Yandex and get structured results with titles, snippets, URLs, and metadata.

## Installation

This package is published as **`@stufently/yandex-search-mcp`**; the unscoped name `yandex-search-mcp`
belongs to an unrelated publisher (see the note in the [root README](../../README.md)).
Nothing is on the scope yet, so run it from source:

```bash
git clone https://github.com/stufently/yandex-mcp.git
cd yandex-mcp && bun install
node packages/yandex-search-mcp/src/index.mjs
```

## Configuration

Add to your MCP client config:

```json
{
  "mcpServers": {
    "yandex-search": {
      "command": "node",
      "args": ["/path/to/yandex-mcp/packages/yandex-search-mcp/src/index.mjs"],
      "env": {
        "YANDEX_SEARCH_API_KEY": "your-api-key",
        "YANDEX_FOLDER_ID": "your-folder-id"
      }
    }
  }
}
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `YANDEX_SEARCH_API_KEY` | Yes | API key from [Yandex Cloud Console](https://console.yandex.cloud/) |
| `YANDEX_FOLDER_ID` | Yes | Folder ID from Yandex Cloud |
| `YANDEX_SEARCH_MAX_PAID_REQUESTS` | No | Most paid requests one `submit-serp-batch` call may send, 1–1000 (default 100) |
| `YANDEX_SEARCH_STATE_DIR` | No | Where deferred batches are recorded (default `$XDG_STATE_HOME/yandex-search-mcp` or `~/.local/state/yandex-search-mcp`) |

No OAuth flow is needed. Get both values from the Yandex Cloud Console.

## Tool Reference

### search

Search the web using Yandex Search API. Returns ranked results with titles, snippets, and URLs.

**Parameters:**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `query` | string | Yes | -- | Search query text |
| `maxResults` | number | No | 10 | Maximum results to return (1-100) |
| `region` | number | No | -- | Yandex region ID |
| `page` | number | No | 0 | Page number (0-based) |
| `familyMode` | enum | No | `FAMILY_MODE_MODERATE` | Safe search: `FAMILY_MODE_NONE`, `FAMILY_MODE_MODERATE`, `FAMILY_MODE_STRICT` |

**Response fields:**

Each result contains:

| Field | Type | Description |
|-------|------|-------------|
| `position` | number | Ranking position (1-based) |
| `url` | string | Result URL |
| `domain` | string | Hostname extracted from URL |
| `title` | string | Page title |
| `headline` | string | Meta description |
| `passages` | string[] | Relevant text passages |
| `snippet` | string | Combined headline and passages |
| `size` | number | Document size in bytes |
| `lang` | string | Document language |
| `cachedUrl` | string | Yandex cached copy URL |

**Language detection:**

The search type and localization are automatically selected based on the query. Queries containing Cyrillic characters use the Russian search index; Latin-only queries use the international index.

### submit-serp-batch

Queue a list of queries in deferred mode, which Yandex bills at a much lower rate than `search`
([prices](https://yandex.cloud/en/docs/search-api/pricing)). One query in one region is one paid request
and returns the whole top, whatever the depth.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `queries` | string[] | Yes | -- | Queries, up to 400 characters and 40 words each. Duplicates are dropped |
| `regions` | number[] | Yes | -- | Yandex region IDs (225 Russia, 213 Moscow). Every query is sent once per region |
| `depth` | number | No | 20 | How many top results to keep (1-100) |
| `confirm_paid_requests` | number | No | -- | Exact number of paid requests agreed to |

What keeps the bill predictable:

- Without `confirm_paid_requests` equal to unique queries × unique regions nothing is sent; the answer
  only says how many paid requests the call would make.
- A plan above `YANDEX_SEARCH_MAX_PAID_REQUESTS` is refused as a whole. The caller cannot raise the limit.
- A request is never retried. Sending stops on a refused key, after three failures in a row, or when the
  client cancels; the remaining rows are `not_sent` and cost nothing.

Requests go out one per second (the Yandex quota), so 100 of them take about two minutes. If your client
gives up on a tool call sooner, send shorter lists. A cancelled call keeps everything already queued.

The search type is always `SEARCH_TYPE_RU` (yandex.ru): region has no effect on the international
index, so Latin-only queries are not switched to it here. Typo correction is off. Results are grouped by
domain, so a position is a place among sites.

### get-serp-batch

Collect a batch. Free, and can be repeated until nothing is pending. Yandex runs deferred requests mostly
between 00:00 and 06:00 Moscow time and keeps results for 12 hours, so collect them the next morning.
Collected rows are stored in the journal and stay available after that.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `batch_id` | string | No | -- | ID from `submit-serp-batch`. Without it the 20 latest batches are listed |
| `site` | string | No | -- | Your domain; subdomains count as yours |
| `offset` / `limit` | number | No | 0 / 20 | Which rows to return (limit 1-100) |

Every row carries `engine`, `search_type`, `region` and one `status`:

| Status | Meaning |
|--------|---------|
| `ok` | `results` holds `position`, `url` and `title` for each site |
| `empty` | Yandex found nothing for the query |
| `pending` | Queued, no result yet; `check_error` says why if the check itself failed |
| `error` | Not measured; `error` has the stage, code and message |
| `unconfirmed` | Sent, but the process died before the answer was recorded; may be billed |
| `not_sent` | Never sent, not billed |

With `site`, a row also has `site.status`: `found` with a `position`, `not_in_top` when the site is absent
from the results that were read, or the row status above when there was no measurement. It is also `error`
when the site is absent but some address in the results is unreadable. A failed request
is never reported as "not in the top".

In Docker, mount a directory for the journal and point `YANDEX_SEARCH_STATE_DIR` at it; otherwise batch
IDs are lost with the container.

## API Details

- Endpoint: `POST https://searchapi.api.cloud.yandex.net/v2/web/search`
- Deferred: `POST https://searchapi.api.cloud.yandex.net/v2/web/searchAsync`, then `GET https://operation.api.cloud.yandex.net/operations/{id}`
- Auth: `Api-Key` header
- Response: JSON with base64-encoded XML in `rawData` field
- `search` retries 429/5xx and network errors up to 3 times with exponential backoff; `submit-serp-batch` never retries

## License

MIT
