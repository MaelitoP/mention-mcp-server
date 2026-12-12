import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  apiPath,
  type MentionApiClient,
  MentionApiResponseTooLargeError,
  parseResponse,
} from "../api-client.js";
import { logInfo } from "../logger.js";
import {
  type MentionsResponse,
  MentionsResponseSchema,
  mentionsDateTime,
  omitInfinity,
  type SearchMentionsArgs,
  SearchMentionsArgsSchema,
} from "../types.js";
import { textResult } from "./text_result.js";

const MAX_API_LIMIT = 1000;

type Filters = Omit<SearchMentionsArgs, "alert_id" | "limit" | "next_page">;

type Mention = MentionsResponse["mentions"][number];

const PageSchema = z.object({
  query: z.string(),
  offset: z.number().int().min(0).optional(),
});

type Page = z.infer<typeof PageSchema>;

function firstPage(filters: Filters): Page {
  // In every order but published_at, the API's _links.more does not lead to the next page, so pages
  // are offsets into one query whose before_date is fixed, keeping later mentions from shifting them.
  const byDate = filters.sort === undefined || filters.sort === "published_at";
  const query = new URLSearchParams();
  const from = filters.from === undefined ? undefined : mentionsDateTime(filters.from, 0);
  const to = filters.to === undefined ? undefined : mentionsDateTime(filters.to, 1);
  const pinEnd = from !== undefined || !byDate;
  const beforeDate = to ?? (pinEnd ? new Date().toISOString() : undefined);
  if (beforeDate !== undefined) query.set("before_date", beforeDate);
  if (from !== undefined) query.set("not_before_date", from);
  for (const tone of filters.tone ?? []) query.append("tone[]", String(tone));
  if (filters.source !== undefined) query.set("source", filters.source);
  for (const country of filters.countries ?? []) query.append("countries[]", country);
  if (filters.folder !== undefined) query.set("folder", filters.folder);
  if (filters.unread === true) query.set("unread", "true");
  if (filters.favorite === true) query.set("favorite", "true");
  let q = filters.q;
  if (filters.tag !== undefined) {
    const tagQuery = `tags:"${filters.tag.replace(/["\\]/g, "\\$&")}"`;
    q = q === undefined ? tagQuery : `(${q}) AND ${tagQuery}`;
  }
  if (q !== undefined) query.set("q", q);
  if (filters.sort !== undefined) query.set("sort", filters.sort);
  return { query: query.toString(), offset: byDate ? undefined : 0 };
}

function decodePage(token: string): Page {
  try {
    return PageSchema.parse(JSON.parse(Buffer.from(token, "base64url").toString()));
  } catch {
    throw new Error("next_page is not a token returned by search_mentions");
  }
}

function encodePage(page: Page): string {
  return Buffer.from(JSON.stringify(page)).toString("base64url");
}

function permalink(mention: Mention): string | undefined {
  const tweetId = mention.metadata?.twitter?.id_str?.match(/^\d+$/);
  if (tweetId) {
    return `https://x.com/i/status/${tweetId[0]}`;
  }
  const post = mention.unique_id?.match(/^facebook:(\d+_\d+)$/);
  if (post) {
    return `https://www.facebook.com/${post[1]}`;
  }
  const comment = mention.unique_id?.match(/^facebook:comment\/(\d+)_(\d+)$/);
  if (comment) {
    return `https://www.facebook.com/${comment[1]}?comment_id=${comment[2]}`;
  }
  return undefined;
}

function compactMention(mention: Mention) {
  return {
    id: mention.id,
    published_at: mention.published_at || undefined,
    source: mention.source_type || undefined,
    title: mention.title || undefined,
    text: mention.description || undefined,
    url: mention.original_url || permalink(mention),
    tone: mention.tone ?? undefined,
    reach: mention.direct_reach ?? mention.domain_reach ?? undefined,
    author: mention.author_influence?.name || undefined,
    country: mention.country || undefined,
    tags: mention.tags?.length ? mention.tags.map((tag) => tag.name) : undefined,
    children: mention.children?.total || undefined,
  };
}

export function registerSearchMentionsTool(server: McpServer, apiClient: MentionApiClient) {
  server.registerTool(
    "search_mentions",
    {
      title: "Search Mentions",
      description:
        "Search an alert's mentions, newest first by default. Each mention has id, published_at, source, title, text, url, tone (-1 negative, 0 neutral, 1 positive), reach (direct reach of a social post, domain reach of a website), author, country, tags and children (number of related mentions, such as retweets); a field that is missing, empty or zero is left out. When more mentions match, the result has a next_page token that returns the following page.",
      inputSchema: SearchMentionsArgsSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ alert_id, limit, next_page, ...filters }, ctx) => {
      const page = next_page === undefined ? firstPage(filters) : decodePage(next_page);

      const accountId = await apiClient.getAccountId({ signal: ctx.mcpReq.signal });

      // The API has no offset parameter: fetch the first offset + limit mentions and drop the first offset.
      const apiLimit =
        page.offset === undefined ? limit : Math.min(page.offset + limit, MAX_API_LIMIT);
      const query = new URLSearchParams(page.query);
      query.set("limit", String(apiLimit));
      const path = apiPath`/accounts/${accountId}/alerts/${alert_id}/mentions`;
      const endpoint = `${path}?${query}`;
      const offset = page.offset ?? 0;
      let response: unknown;
      try {
        response = await apiClient.makeRequest(endpoint, { signal: ctx.mcpReq.signal });
      } catch (error) {
        if (error instanceof MentionApiResponseTooLargeError) {
          if (offset >= limit) {
            throw new Error(
              `${error.message}\nThis page also fetches the mentions of the pages before it, at least as many as limit: start a new search, without next_page, narrowed with from and to.`,
              { cause: error }
            );
          }
          if (limit > 1) {
            throw new Error(
              `${error.message}\nCall search_mentions again with a limit below ${limit}: fewer mentions per page make a smaller response.`,
              { cause: error }
            );
          }
        }
        throw error;
      }
      const data = parseResponse(MentionsResponseSchema, response, {
        what: "mention list",
        endpoint,
      });
      const mentions = data.mentions.slice(offset);

      const notes: string[] = [];
      let nextPage: Page | undefined;
      if (page.offset === undefined) {
        const more = data._links?.more?.href;
        if (more) {
          nextPage = { query: new URL(more, "http://localhost").searchParams.toString() };
        }
      } else if (data.mentions.length === apiLimit) {
        if (page.offset + limit < MAX_API_LIMIT) {
          nextPage = { query: page.query, offset: page.offset + limit };
        } else {
          notes.push(
            `This order pages through the first ${MAX_API_LIMIT} mentions only; narrow the search with from and to to reach the others.`
          );
        }
      }

      if (filters.q !== undefined && mentions.length === 0) {
        notes.push(
          "No mention matched. The Mention API also answers a malformed q with no mentions instead of an error, for example empty parentheses, an AND or OR at either end, an unknown field, or AND and OR in one clause without parentheses; see the q description."
        );
      }

      const withoutText = mentions.filter((mention) => !mention.title && !mention.description);
      if (withoutText.length > 0) {
        const sources = new Set(withoutText.flatMap((mention) => mention.source_type || []));
        notes.push(
          `The Mention API does not provide the title or text of ${withoutText.length} of these mentions (${[...sources].join(", ")}).`
        );
      }

      logInfo("Mentions searched", { accountId, alertId: alert_id, count: mentions.length });

      const result = {
        mentions: mentions.map(compactMention),
        next_page: nextPage && encodePage(nextPage),
      };
      return textResult(
        ...(notes.length > 0 ? [notes.join(" ")] : []),
        JSON.stringify(result, omitInfinity)
      );
    }
  );
}
