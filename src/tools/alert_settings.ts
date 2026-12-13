import type { Alert, UnsavedAlert } from "../types.js";

interface QueryFields {
  query_string?: string;
  included_keywords?: string[];
  required_keywords?: string[];
  excluded_keywords?: string[];
  monitored_website?: { domain: string; block_self?: boolean };
}

interface AlertSettings extends QueryFields {
  id: string;
  name: string;
  description?: string;
  color?: string;
  group_id?: string;
  paused?: boolean;
  quota_used?: number;
  query_type: string;
  languages?: string[];
  countries?: string[];
  sources?: string[];
  blocked_sites?: string[];
  monitored_pages?: string[];
}

const MONITORED_PAGE_FIELDS = [
  ["facebook", "monitored_facebook_pages"],
  ["twitter", "monitored_twitter_accounts"],
  ["instagram", "monitored_instagram_accounts"],
  ["linkedin", "monitored_linkedin_pages"],
] as const;

export const MAX_LISTED_PAGES_PER_NETWORK = 100;

function queryFields(query: Alert["query"]): QueryFields {
  if (query.query_string) {
    return { query_string: query.query_string };
  }
  return {
    included_keywords: query.included_keywords?.length ? query.included_keywords : undefined,
    required_keywords: query.required_keywords?.length ? query.required_keywords : undefined,
    excluded_keywords: query.excluded_keywords?.length ? query.excluded_keywords : undefined,
    monitored_website: query.monitored_website
      ? {
          domain: query.monitored_website.domain,
          block_self: query.monitored_website.block_self || undefined,
        }
      : undefined,
  };
}

function monitoredPages(alert: UnsavedAlert): string[] | undefined {
  const pages = MONITORED_PAGE_FIELDS.flatMap(([network, field]) => {
    const networkPages = alert[field] ?? [];
    const entries = networkPages.slice(0, MAX_LISTED_PAGES_PER_NETWORK).map((page) => {
      const entry = `${network}: ${page.name || page.url || "page without name or URL"}`;
      return page.valid === false ? `${entry} (Mention marks this page as not valid)` : entry;
    });
    const others = networkPages.length - entries.length;
    return others > 0 ? [...entries, `${network}: and ${others} more`] : entries;
  });
  return pages.length ? pages : undefined;
}

export function alertSettings(alert: Alert): AlertSettings {
  return { id: alert.id, ...unsavedAlertSettings(alert) };
}

export function unsavedAlertSettings(alert: UnsavedAlert): Omit<AlertSettings, "id"> {
  return {
    name: alert.name,
    description: alert.description || undefined,
    color: alert.color || undefined,
    group_id: alert.group_id || undefined,
    paused: alert.paused || undefined,
    quota_used: alert.quota_used || undefined,
    query_type: alert.query.type,
    ...queryFields(alert.query),
    languages: alert.languages?.length ? alert.languages : undefined,
    countries: alert.countries?.length ? alert.countries : undefined,
    sources: alert.sources?.length ? alert.sources : undefined,
    blocked_sites: alert.blocked_sites?.length ? alert.blocked_sites : undefined,
    monitored_pages: monitoredPages(alert),
  };
}
