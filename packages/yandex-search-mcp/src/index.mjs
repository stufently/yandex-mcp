#!/usr/bin/env node

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { resolveStateDir } from './batch-store.mjs';
import { EMPTY_RESULT_ERROR_CODES, parseError, parseFound, parseSearchResults } from './parse.mjs';
import {
  COLLECT_INTERVAL_MS,
  createPacer,
  getBatch,
  paidRequestLimit,
  SUBMIT_INTERVAL_MS,
  submitBatch,
} from './serp-batch.mjs';
import { createToolRegistrar } from './tool-surface.mjs';

await runServer();

async function runServer() {
  // Credentials are checked on the first call, not at startup, like in the other
  // four servers: a client (or a registry's introspection) must be able to start
  // the server and list its tools before any key is configured.
  function getCreds() {
    const apiKey = process.env.YANDEX_SEARCH_API_KEY;
    const folderId = process.env.YANDEX_FOLDER_ID;
    if (!apiKey) throw new Error('YANDEX_SEARCH_API_KEY is required. Get it from https://console.yandex.cloud/');
    if (!folderId) throw new Error('YANDEX_FOLDER_ID is required. Get it from https://console.yandex.cloud/');
    return { apiKey, folderId };
  }

  // --- Shared utilities ---

  async function fetchWithRetry(url, options, maxRetries = 3) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let response;
      try {
        response = await fetch(url, options);
      } catch (err) {
        if (attempt === maxRetries) throw new Error(`Network error after ${maxRetries} retries: ${err.message}`);
        const delay = Math.min(1000 * 2 ** attempt, 10000);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      if (response.status === 429 || response.status >= 500) {
        if (attempt === maxRetries) {
          const text = await response.text();
          throw new Error(`API error (${response.status}) after ${maxRetries} retries: ${text.substring(0, 500)}`);
        }
        const retryAfter = response.headers.get('Retry-After');
        const parsed = retryAfter
          ? Number.isFinite(Number(retryAfter))
            ? Number(retryAfter) * 1000
            : Math.max(0, new Date(retryAfter).getTime() - Date.now())
          : 0;
        const delay = parsed > 0 ? Math.min(parsed, 30000) : Math.min(1000 * 2 ** attempt, 10000);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }
      return response;
    }
  }

  async function safeJsonParse(response) {
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON from API: ${text.substring(0, 200)}`);
    }
  }

  // --- XML Helpers ---
  // Сам разбор XML живёт в ./parse.mjs — он чистый и покрыт тестами.

  function detectLanguage(query) {
    const hasCyrillic = /[\u0400-\u04FF]/.test(query);
    return hasCyrillic ? 'ru' : 'en';
  }

  const searchTypeMap = {
    ru: 'SEARCH_TYPE_RU',
    en: 'SEARCH_TYPE_COM',
    be: 'SEARCH_TYPE_BE',
    uk: 'SEARCH_TYPE_UK',
    kk: 'SEARCH_TYPE_KK',
  };
  const l10nMap = {
    ru: 'LOCALIZATION_RU',
    en: 'LOCALIZATION_EN',
    be: 'LOCALIZATION_BE',
    uk: 'LOCALIZATION_UK',
    kk: 'LOCALIZATION_KK',
  };

  // --- MCP Server ---

  const server = new McpServer({ name: 'yandex-search', version: '2.4.0' });
  const registrar = createToolRegistrar(server);

  registrar.tool(
    'search',
    'Search the web using Yandex Search API. Returns ranked results with titles, snippets, and URLs.',
    {
      query: z.string().describe('Search query text'),
      maxResults: z.number().min(1).max(100).optional().describe('Maximum results to return (default: 10)'),
      region: z.number().optional().describe('Yandex region ID'),
      page: z.number().min(0).optional().describe('Page number (0-based, default: 0)'),
      familyMode: z
        .enum(['FAMILY_MODE_NONE', 'FAMILY_MODE_MODERATE', 'FAMILY_MODE_STRICT'])
        .optional()
        .describe('Safe search filter'),
    },
    async ({ query, maxResults = 10, region, page = 0, familyMode = 'FAMILY_MODE_MODERATE' }) => {
      const { apiKey, folderId } = getCreds();
      const lang = detectLanguage(query);
      const searchType = searchTypeMap[lang] || 'SEARCH_TYPE_RU';
      const l10n = l10nMap[lang] || 'LOCALIZATION_RU';

      const body = {
        query: {
          searchType,
          queryText: query,
          familyMode,
          page: String(page),
          fixTypoMode: 'FIX_TYPO_MODE_ON',
        },
        sortSpec: {
          sortMode: 'SORT_MODE_BY_RELEVANCE',
          sortOrder: 'SORT_ORDER_DESC',
        },
        groupSpec: {
          groupMode: 'GROUP_MODE_DEEP',
          groupsOnPage: String(maxResults),
          docsInGroup: '1',
        },
        folderId,
        responseFormat: 'FORMAT_XML',
        l10n,
      };
      if (region !== undefined) body.region = String(region);

      const response = await fetchWithRetry('https://searchapi.api.cloud.yandex.net/v2/web/search', {
        method: 'POST',
        headers: {
          Authorization: `Api-Key ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Search API error (${response.status}): ${errText.substring(0, 500)}`);
      }

      const data = await safeJsonParse(response);

      // "Nothing found" arrives as error code 15 inside a complete XML page, so a
      // missing or cut page is a failure and must not look like an empty result.
      if (!data.rawData) throw new Error('Search API answered without a result page (no rawData)');
      const xml = Buffer.from(data.rawData, 'base64').toString('utf-8');
      if (!xml.trimEnd().endsWith('</yandexsearch>')) throw new Error('Search API returned an incomplete result page');

      // Ошибка приезжает внутри XML с кодом 200 снаружи. Всё, кроме «ничего не нашлось»,
      // обязано всплыть наверх: иначе исчерпанная квота выглядит как пустая выдача.
      const apiError = parseError(xml);
      if (apiError && !EMPTY_RESULT_ERROR_CODES.has(apiError.code)) {
        throw new Error(`Search API error (XML code ${apiError.code ?? 'unknown'}): ${apiError.message}`);
      }

      const { total, human } = parseFound(xml);
      const results = parseSearchResults(xml);

      if (results.length === 0) {
        if (!apiError) throw new Error('Search API returned a page with neither results nor an error code');
        const reason = ` ${apiError.message}`;
        return {
          content: [{ type: 'text', text: `No results found for "${query}".${reason}` }],
          structuredContent: { results: [], query, page, returnedResults: 0, totalResults: total ?? 0 },
        };
      }

      const summary = results
        .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet.substring(0, 150)}`)
        .join('\n\n');

      const foundNote = total !== null ? ` of ${total.toLocaleString('en-US')} found${human ? ` (${human})` : ''}` : '';

      return {
        content: [{ type: 'text', text: `Showing ${results.length}${foundNote} for "${query}":\n\n${summary}` }],
        structuredContent: {
          results,
          query,
          page,
          returnedResults: results.length,
          totalResults: total ?? results.length,
          totalResultsHuman: human || null,
        },
      };
    },
  );

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const paceSubmit = createPacer(SUBMIT_INTERVAL_MS, { sleep });
  const paceCollect = createPacer(COLLECT_INTERVAL_MS, { sleep });
  const batchDeps = () => ({
    dir: resolveStateDir(),
    fetchImpl: fetch,
    paceSubmit,
    paceCollect,
    now: () => new Date(),
  });
  const compactJson = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

  registrar.tool(
    'submit-serp-batch',
    'Queue a list of queries for Yandex.ru search results in deferred mode, one PAID request per query and region. The first call only counts the requests; it sends them when confirm_paid_requests repeats that number.',
    {
      queries: z.array(z.string()).min(1).max(1000).describe('Search queries, up to 400 characters and 40 words each'),
      regions: z
        .array(z.number().int().positive())
        .min(1)
        .max(20)
        .describe('Yandex region IDs, e.g. 225 Russia, 213 Moscow. Every query is sent once per region'),
      depth: z.number().int().min(1).max(100).optional().describe('How many top results to keep (default: 20)'),
      confirm_paid_requests: z
        .number()
        .int()
        .optional()
        .describe('Exact number of paid requests the user agreed to: unique queries × unique regions'),
    },
    async ({ queries, regions, depth = 20, confirm_paid_requests }, extra) => {
      const progressToken = extra._meta?.progressToken;
      const onProgress =
        progressToken === undefined
          ? undefined
          : (progress, total) =>
              extra.sendNotification({
                method: 'notifications/progress',
                params: { progressToken, progress, total },
              });
      const result = await submitBatch(
        { queries, regions, depth, confirmPaidRequests: confirm_paid_requests },
        { ...batchDeps(), ...getCreds(), limit: paidRequestLimit(), signal: extra.signal, onProgress },
      );
      return compactJson(result);
    },
  );

  registrar.tool(
    'get-serp-batch',
    'Collect a deferred batch: competitor URLs by position for every query and region, and optionally where your site stands. Free. Without batch_id it lists the 20 latest batches.',
    {
      batch_id: z.string().optional().describe('ID returned by submit-serp-batch'),
      site: z
        .string()
        .optional()
        .describe('Your domain. Each row then says found (with position), not_in_top, or that it was not measured'),
      offset: z.number().int().min(0).optional().describe('First row to return (default: 0)'),
      limit: z.number().int().min(1).max(100).optional().describe('Rows to return (default: 20)'),
    },
    async ({ batch_id, site, offset = 0, limit = 20 }, extra) =>
      compactJson(
        await getBatch(
          { batchId: batch_id, site, offset, limit },
          { ...batchDeps(), getApiKey: () => getCreds().apiKey, signal: extra.signal },
        ),
      ),
  );

  registrar.finish();

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('yandex-search-mcp running on stdio');
}
