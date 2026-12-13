import { z } from "zod";

// Matches a lone surrogate, which encodeURIComponent throws on; a well-formed pair is one code point, not Cs.
const LONE_SURROGATE = /\p{Cs}/u;

function isWellFormed(value: string): boolean {
  return !LONE_SURROGATE.test(value);
}

export function isEncodablePathSegment(value: string): boolean {
  return value !== "" && value !== "." && value !== ".." && isWellFormed(value);
}

// For every free-form string sent in a query string: a lone surrogate would reach the API as another value.
const WellFormedStringSchema = z
  .string()
  .refine(
    isWellFormed,
    "Expected text without a lone surrogate (half of a UTF-16 pair, such as an emoji cut in two)"
  );

const AccountIdSchema = z
  .string()
  .refine(
    isEncodablePathSegment,
    "Expected an id that is not empty, . or .., and has no lone surrogate"
  )
  .brand<"AccountId">();

export type AccountId = z.infer<typeof AccountIdSchema>;

// The API encodes an empty object as [], as it does for stats.
function emptyArrayAsNull(value: unknown): unknown {
  return Array.isArray(value) && value.length === 0 ? null : value;
}

const GroupSchema = z.object({
  id: z.string(),
  name: z.string(),
});

export const AccountResponseSchema = z.object({
  account: z.object({
    id: AccountIdSchema,
  }),
});

// Read only as a hint: leave out anything else, as a 0 or -1 sentinel would read as "none allowed".
const PlanLimitSchema = z.number().int().positive().nullish().catch(undefined);

// Read only for display: a count of an unexpected type or range must not fail the response.
const DisplayCountSchema = z.number().nullish().catch(undefined);

export const AccountDetailsResponseSchema = z.object({
  account: z.object({
    id: AccountIdSchema,
    subscription: z.preprocess(
      emptyArrayAsNull,
      z
        .object({
          max_alerts: PlanLimitSchema,
          max_languages_per_alert: PlanLimitSchema,
        })
        .nullish()
    ),
    groups: z.array(GroupSchema.extend({ number_of_alerts: DisplayCountSchema })).nullish(),
  }),
});

// zod's abortEarly stops an object's catchall at its first invalid entry, but never stops a z.record.
function recordOf<T extends z.ZodType>(valueSchema: T) {
  return z.object({}).catchall(valueSchema);
}

const LanguageSchema = recordOf(
  z.object({
    name: z.string(),
  })
);

const SourceSchema = recordOf(
  z.object({
    name: z.string(),
    hidden: z.boolean(),
  })
);

export const AppDataResponseSchema = z.object({
  alert_languages: LanguageSchema.optional(),
  alert_countries: recordOf(z.string()).optional(),
  alert_sources: SourceSchema.optional(),
});

export const ListAlertsArgsSchema = z.object({
  limit: z
    .number()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum number of alerts to return (1-100)"),
  cursor: WellFormedStringSchema.min(1)
    .optional()
    .describe("The cursor of a previous list_alerts result, to get the following page"),
});

const ALERT_ID_PATTERN = /^(?:0|[1-9]\d{0,19})$/;
const ALERT_ID_RULE = "1 to 20 digits without a leading zero";

const MAX_LOGGED_ID_LENGTH = 100;

export function idForLog(id: unknown): string | undefined {
  if (typeof id === "string") {
    return JSON.stringify(
      Array.from(id.slice(0, 2 * MAX_LOGGED_ID_LENGTH))
        .slice(0, MAX_LOGGED_ID_LENGTH)
        .join("")
    );
  }
  // Only the type of an object or array: JSON.stringify can overflow the stack on a deeply nested one.
  return typeof id === "object" && id !== null ? "object" : JSON.stringify(id);
}

const AlertIdStringSchema = z
  .string()
  .regex(ALERT_ID_PATTERN, `Expected an alert id: ${ALERT_ID_RULE}`);

const CountryCodeSchema = z
  .string()
  .regex(
    /^[A-Z]{2}$/,
    "Expected a country code from get_account's countries: two capital letters, such as US or FR"
  );

export const GetAlertArgsSchema = z.object({
  alert_id: AlertIdStringSchema.describe("The alert to retrieve: an alert id from list_alerts"),
});

// Read only for display: a page or list of an unexpected shape must not fail the response.
const MonitoredPagesSchema = z
  .array(
    z
      .object({
        name: z.string().nullish().catch(undefined),
        url: z.string().nullish().catch(undefined),
        valid: z.boolean().nullish().catch(undefined),
      })
      .catch({})
  )
  .nullish()
  .catch(undefined);

const AlertSchema = z.object({
  // So get_alert, create_alert, update_alert and list_alerts never return an alert id the others reject.
  id: AlertIdStringSchema,
  name: z.string(),
  description: z.string().nullish(),
  color: z.string().nullish(),
  group_id: z.string().nullish(),
  paused: z.boolean().nullish(),
  query: z.object({
    type: z.string(),
    included_keywords: z.array(z.string()).nullish(),
    required_keywords: z.array(z.string()).nullish(),
    excluded_keywords: z.array(z.string()).nullish(),
    monitored_website: z.preprocess(
      emptyArrayAsNull,
      z.object({ domain: z.string(), block_self: z.boolean().nullish() }).nullish()
    ),
    query_string: z.string().nullish(),
  }),
  languages: z.array(z.string()).nullish(),
  countries: z.array(z.string()).nullish(),
  sources: z.array(z.string()).nullish(),
  blocked_sites: z.array(z.string()).nullish(),
  quota_used: DisplayCountSchema,
  monitored_facebook_pages: MonitoredPagesSchema,
  monitored_twitter_accounts: MonitoredPagesSchema,
  monitored_instagram_accounts: MonitoredPagesSchema,
  monitored_linkedin_pages: MonitoredPagesSchema,
});

export const ListedAlertSchema = AlertSchema.pick({
  id: true,
  name: true,
  group_id: true,
  paused: true,
  query: true,
  languages: true,
  sources: true,
  quota_used: true,
}).extend({
  query: AlertSchema.shape.query.pick({
    included_keywords: true,
    required_keywords: true,
    excluded_keywords: true,
    query_string: true,
  }),
});

export const AlertsResponseSchema = z.object({
  // An alert of an unexpected shape must not fail the page: list_alerts checks each one.
  alerts: z.array(z.unknown()),
  _links: z
    .object({ more: z.object({ params: z.object({ cursor: z.string() }) }).nullish() })
    .nullish(),
});

export const AlertResponseSchema = z.object({ alert: AlertSchema });

export const AlertIdResponseSchema = z.object({ alert: AlertSchema.pick({ id: true }) });

export const UnsavedAlertResponseSchema = z.object({ alert: AlertSchema.omit({ id: true }) });

const DEFAULT_ALERT_SOURCES = [
  "web",
  "news",
  "blogs",
  "forums",
  "reddit",
  "videos",
  "twitter",
  "facebook",
  "instagram",
];

const AlertQueryStringSchema = z
  .string()
  .regex(/\S/, "Expected a query with a character other than whitespace")
  .max(1700);

const AlertNameSchema = z
  .string()
  .regex(/\S/, "Expected a name with a character other than whitespace")
  .max(255);

const AlertKeywordSchema = z
  .string()
  .regex(/\S/, "Expected a keyword with a character other than whitespace");

const AlertSourceCodeSchema = z
  .string()
  .regex(/\S/, "Expected a source code with a character other than whitespace");

export const CreateAlertArgsSchema = z
  .object({
    group_id: z.string().describe("Group to create the alert in: a group id from get_account"),
    name: AlertNameSchema.describe("Alert name, 1-255 characters"),
    description: z.string().max(1000).optional().describe("Alert description, max 1000 characters"),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional()
      .describe("Alert color code, e.g. '#05e363'"),
    included_keywords: z
      .array(AlertKeywordSchema)
      .min(1)
      .optional()
      .describe(
        "Basic alert: a mention must contain at least one of these keywords. Required unless query_string is passed, and cannot be combined with it."
      ),
    required_keywords: z
      .array(AlertKeywordSchema)
      .optional()
      .describe(
        "Basic alert: a mention must contain all of these keywords. Cannot be combined with query_string."
      ),
    excluded_keywords: z
      .array(AlertKeywordSchema)
      .optional()
      .describe(
        "Basic alert: a mention must contain none of these keywords. Cannot be combined with query_string."
      ),
    monitored_website: z
      .object({
        domain: z.string().describe("Domain to specifically monitor"),
        block_self: z
          .boolean()
          .default(false)
          .describe(
            "true ignores mentions published on domain itself, as a blocked site would. Defaults to false."
          ),
      })
      .optional()
      .describe(
        "Basic alert, with included_keywords: a website to monitor, whose domain acts like an included keyword. Cannot be combined with query_string."
      ),
    query_string: AlertQueryStringSchema.optional().describe(
      "Advanced alert: a Boolean query in the syntax the tool description gives. Required unless included_keywords is passed, and cannot be combined with included_keywords, required_keywords, excluded_keywords or monitored_website."
    ),
    languages: z
      .array(z.string())
      .default(["en"])
      .describe(
        'Language codes from get_account\'s languages. The plan sets how many an alert can have, which get_account returns as max_languages_per_alert when the API gives it. Defaults to ["en"]. A basic alert needs at least one language. On an advanced alert they apply only to monitored pages and review pages: filter mentions by language with lang: in query_string.'
      ),
    countries: z
      .array(CountryCodeSchema)
      .max(5)
      .optional()
      .describe(
        "Country codes from get_account's countries (two capital letters, such as US or FR), at most 5: only mentions from these countries are tracked. Leave out to track every country. Ignored on an advanced alert: use source_country: in query_string."
      ),
    sources: z
      .array(AlertSourceCodeSchema)
      .min(1)
      .default(DEFAULT_ALERT_SOURCES)
      .describe(
        `Source codes from get_account's sources. Defaults to ${DEFAULT_ALERT_SOURCES.join(", ")}.`
      ),
    blocked_sites: z
      .array(z.string())
      .optional()
      .describe("An array of blocked sites from which you don't want mentions to be tracked."),
    dry_run: z
      .boolean()
      .default(false)
      .describe(
        "true asks the Mention API to check the alert without creating it. Nothing is created. An alert with errors gets them, such as a Boolean query error, with its line and column when the API gives them; an alert without errors gets an HTTP 500 error from the Mention API instead of the alert as it would be created. Defaults to false."
      ),
  })
  .refine(
    (args) =>
      args.query_string === undefined ||
      (args.included_keywords === undefined &&
        args.required_keywords === undefined &&
        args.excluded_keywords === undefined &&
        args.monitored_website === undefined),
    "query_string cannot be combined with included_keywords, required_keywords, excluded_keywords or monitored_website"
  )
  .refine(
    (args) => args.query_string !== undefined || args.included_keywords !== undefined,
    "Pass included_keywords for a basic alert or query_string for an advanced alert"
  );

export const UpdateAlertArgsSchema = z
  .object({
    alert_id: AlertIdStringSchema.describe("The alert to update: an alert id from list_alerts"),
    name: AlertNameSchema.optional().describe("New alert name (1-255 characters)"),
    description: z
      .string()
      .max(1000)
      .optional()
      .describe("New alert description (max 1000 characters)"),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional()
      .describe("New alert color code"),
    included_keywords: z
      .array(AlertKeywordSchema)
      .min(1)
      .optional()
      .describe(
        "Keywords to include. Basic alerts only. Replaces the alert's list; leave out to keep it."
      ),
    required_keywords: z
      .array(AlertKeywordSchema)
      .optional()
      .describe(
        "Required keywords. Basic alerts only. Replaces the alert's list; leave out to keep it, or send an empty list to clear it."
      ),
    excluded_keywords: z
      .array(AlertKeywordSchema)
      .optional()
      .describe(
        "Excluded keywords. Basic alerts only. Replaces the alert's list; leave out to keep it."
      ),
    query_string: AlertQueryStringSchema.optional().describe(
      "Advanced query string. Advanced alerts only. Cannot be combined with included_keywords, required_keywords or excluded_keywords."
    ),
    languages: z
      .array(z.string())
      .optional()
      .describe(
        "Language codes from get_account's languages. The plan sets how many an alert can have, which get_account returns as max_languages_per_alert when the API gives it. A basic alert needs at least one language."
      ),
    countries: z
      .array(CountryCodeSchema)
      .max(5)
      .optional()
      .describe(
        "Country codes from get_account's countries (two capital letters, such as US or FR), at most 5: only mentions from these countries are tracked. Ignored on an advanced alert: use source_country: in query_string."
      ),
    sources: z
      .array(AlertSourceCodeSchema)
      .min(1)
      .optional()
      .describe("Sources to monitor, from get_account's sources."),
    blocked_sites: z.array(z.string()).optional().describe("Domains to exclude from monitoring"),
    dry_run: z
      .boolean()
      .default(false)
      .describe(
        "true asks the Mention API to check the update without saving it. Nothing is saved. The result is the alert as the update would leave it, or the errors, such as a Boolean query error, with its line and column when the API gives them. Defaults to false."
      ),
  })
  .refine(
    (args) =>
      args.query_string === undefined ||
      (args.included_keywords === undefined &&
        args.required_keywords === undefined &&
        args.excluded_keywords === undefined),
    "query_string cannot be combined with included_keywords, required_keywords or excluded_keywords"
  )
  .refine(
    ({ alert_id, dry_run, ...fields }) =>
      Object.values(fields).some((value) => value !== undefined),
    "Pass at least one field to change besides alert_id"
  );

export const SetAlertPausedArgsSchema = z.object({
  alert_id: AlertIdStringSchema.describe(
    "The alert to pause or resume: an alert id from list_alerts"
  ),
  paused: z.boolean().describe("true pauses the alert, false resumes it"),
});

const MentionIdSchema = z
  .string()
  .regex(ALERT_ID_PATTERN, `Expected a mention id: ${ALERT_ID_RULE}`);

const ToneSchema = z.number().int().min(-1).max(1);

const MentionFolderSchema = z.enum(["inbox", "archive", "spam", "trash"]);

export const UpdateMentionsArgsSchema = z
  .object({
    alert_id: AlertIdStringSchema.describe(
      "The alert the mentions belong to: an alert id from list_alerts"
    ),
    mention_ids: z
      .array(MentionIdSchema)
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length, "Expected each mention id once")
      .describe(
        "The mentions to update, at most 50, each once: mention ids from search_mentions. They are updated in this order."
      ),
    read: z.boolean().optional().describe("true marks the mentions read, false unread"),
    favorite: z
      .boolean()
      .optional()
      .describe(
        "true marks the mentions favorite, which also marks them read; false removes them from the favorites"
      ),
    folder: MentionFolderSchema.optional().describe("Moves the mentions to this folder"),
    tone: ToneSchema.optional().describe(
      "Sets the tone of the mentions: -1 negative, 0 neutral, 1 positive"
    ),
    tags: z
      .array(z.string())
      .max(100)
      .optional()
      .describe(
        "Names of the alert's tags, as search_mentions lists them in a mention's tags. Replaces the tags of every mention in mention_ids with these; [] removes them all. A name the alert has no tag for fails the call before any mention changes: the Mention API gives a mention only tags its alert already has."
      ),
  })
  .refine(
    ({ alert_id, mention_ids, ...fields }) =>
      Object.values(fields).some((value) => value !== undefined),
    "Pass at least one of read, favorite, folder, tone or tags"
  );

export const AlertTagsResponseSchema = z.object({
  tags: z.array(
    z.object({
      id: z.union([z.string().regex(ALERT_ID_PATTERN), z.number().int().nonnegative()]),
      name: z.string(),
    })
  ),
});

export const WeeklyBrandReportPromptArgsSchema = z.object({
  alerts: z
    .string()
    .trim()
    .min(1)
    .describe("Names or ids of the alerts to report on, separated by commas"),
  period: z
    .string()
    .trim()
    .optional()
    .describe(
      "Days to cover, e.g. 'last week' or '2026-11-16 to 2026-11-22'. Defaults to the 7 days ending today."
    ),
});

function startsWithCalendarDate(value: string): boolean {
  const day = value.slice(0, 10);
  const time = Date.parse(day);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === day;
}

const NOT_A_CALENDAR_DATE =
  "Expected a date that exists in the calendar, with a month from 01 to 12 and a day within that month";

const MentionsDateTimeSchema = z
  .string()
  .regex(
    /^[12]\d{3}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,3})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d))?$/,
    {
      error:
        "Expected a date (2026-11-01) or a date-time with Z or an offset (2026-11-01T08:00:00+01:00), in the years 1000 to 2999, with a time from 00:00:00 to 23:59:59, optional fractional seconds of up to 3 digits and an offset from -23:59 to +23:59",
      abort: true,
    }
  )
  .refine(startsWithCalendarDate, { error: NOT_A_CALENDAR_DATE, abort: true });

export function mentionsDateTime(value: string, dayOffsetIfDateOnly: 0 | 1): string {
  const dayOffset = value.length === 10 ? dayOffsetIfDateOnly : 0;
  return new Date(Date.parse(value) + dayOffset * 86_400_000).toISOString();
}

const EXCLUSIVE_MENTION_FILTERS = [
  ["unread", "favorite"],
  ["unread", "q"],
  ["unread", "tag"],
  ["unread", "tone"],
  ["favorite", "tone"],
  ["favorite", "folder"],
  ["tone", "folder"],
  ["tone", "q"],
  ["tone", "tag"],
] as const;

const ESCAPED_CHARACTER_OR_QUOTED_TERM = /\\.|"(?:\\.|[^"\\])*"/gs;

// With tag, q is sent as `(q) AND tags:"…"`, so q must not close, quote or escape that parenthesis.
function canWrapInParentheses(query: string): boolean {
  let depth = 0;
  for (const char of query.replace(ESCAPED_CHARACTER_OR_QUOTED_TERM, "")) {
    if (char === '"' || char === "\\" || (char === ")" && depth === 0)) return false;
    if (char === "(") depth++;
    if (char === ")") depth--;
  }
  return depth === 0;
}

export const SearchMentionsArgsSchema = z
  .object({
    alert_id: AlertIdStringSchema.describe(
      "The alert whose mentions to search: an alert id from list_alerts"
    ),
    from: MentionsDateTimeSchema.optional().describe(
      "First day to include (2026-11-01, from 00:00 UTC), or a date-time with Z or an offset (2026-11-01T08:00:00+01:00), with optional fractional seconds of up to 3 digits, at or after which mentions were published"
    ),
    to: MentionsDateTimeSchema.optional().describe(
      "Last day to include (2026-11-30, until 24:00 UTC), or a date-time with Z or an offset, with optional fractional seconds of up to 3 digits, before which mentions were published"
    ),
    tone: z
      .array(ToneSchema)
      .optional()
      .describe(
        "Only mentions with one of these tones: -1 negative, 0 neutral, 1 positive. Cannot be combined with unread, favorite, q, tag, or folder spam or trash; with q or tag, add tone:negative, tone:neutral or tone:positive to q instead."
      ),
    source: WellFormedStringSchema.optional().describe(
      "Only mentions from this source, e.g. 'twitter', 'news' or 'web'."
    ),
    countries: z
      .array(CountryCodeSchema)
      .optional()
      .describe(
        "Only mentions from these countries: codes from get_account's countries (two capital letters, such as US or FR)"
      ),
    folder: MentionFolderSchema.optional().describe(
      "Only mentions in this folder. spam and trash cannot be combined with favorite or tone."
    ),
    unread: z
      .boolean()
      .optional()
      .describe(
        "true returns only unread mentions. Cannot be combined with favorite, q, tag or tone."
      ),
    favorite: z
      .boolean()
      .optional()
      .describe(
        "true returns only favorite mentions. Cannot be combined with unread, tone, or folder spam or trash."
      ),
    q: WellFormedStringSchema.regex(/\S/, "Expected a query with a character other than whitespace")
      .optional()
      .describe(
        "Search query, e.g. 'tone:(neutral OR positive) language:en' or 'published_at:[2026-11-01 TO 2026-11-30]'. Fields: language:, country:, tone:, published_at:, tags:, source:, source_name:, title:, body: and url:. The create_alert selectors lang:, source_country:, source_username:, influence:, twitter_followers: and has: do not apply here and match no mention. A clause cannot mix AND and OR: add parentheses, as in '(a OR b) AND c'. Cannot be combined with unread or tone. With tag, its parentheses and quotes must be balanced."
      ),
    tag: WellFormedStringSchema.regex(/\S/, "Expected a tag with a character other than whitespace")
      .regex(
        /^\P{Cc}*$/u,
        "Expected a tag without control characters (such as a tab or line break)"
      )
      .optional()
      .describe(
        "Only mentions with this tag, by the name listed in a mention's tags. Cannot be combined with unread or tone."
      ),
    sort: z
      .enum([
        "published_at",
        "author_influence.score",
        "direct_reach",
        "cumulative_reach",
        "domain_reach",
      ])
      .optional()
      .describe(
        "Order of the mentions. published_at, the default, lists the newest first; the others list the highest first and page through the first 1000 mentions only."
      ),
    limit: z.number().int().min(1).max(100).default(20).describe("Mentions per page, 1-100"),
    next_page: z
      .string()
      .optional()
      .describe(
        "The next_page token of a previous result, to get the following page. Pass it with the same alert_id and no parameter other than limit: the token keeps the others."
      ),
  })
  .superRefine(({ alert_id, limit, next_page, ...filters }, ctx) => {
    if (next_page !== undefined) {
      const other = Object.entries(filters).find(([, value]) => value !== undefined);
      if (other) ctx.addIssue(`next_page cannot be combined with ${other[0]}`);
      return;
    }
    const given = {
      unread: filters.unread === true,
      favorite: filters.favorite === true,
      tone: filters.tone !== undefined,
      q: filters.q !== undefined,
      tag: filters.tag !== undefined,
      folder: filters.folder === "spam" || filters.folder === "trash",
    };
    const conflict = EXCLUSIVE_MENTION_FILTERS.find(
      ([first, second]) => given[first] && given[second]
    );
    if (conflict) {
      const [first, second] = conflict;
      ctx.addIssue(
        `${first} cannot be combined with ${second === "folder" ? `folder ${filters.folder}` : second}`
      );
    }
    if (filters.q !== undefined && filters.tag !== undefined && !canWrapInParentheses(filters.q)) {
      ctx.addIssue(
        "q cannot be combined with tag when its parentheses or quotes are unbalanced or it ends with a lone \\"
      );
    }
    if (
      filters.from !== undefined &&
      filters.to !== undefined &&
      Date.parse(mentionsDateTime(filters.from, 0)) >= Date.parse(mentionsDateTime(filters.to, 1))
    ) {
      ctx.addIssue("from must be before to");
    }
  });

// JSON.parse reads a number beyond the double range, such as 1e400, as ±Infinity, which
// z.number() rejects.
const NumberOrInfinitySchema = z.union([
  z.number(),
  z.literal([Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]),
]);

// JSON.stringify writes ±Infinity and NaN as null, which an array still gets in their place.
export function omitInfinity(_key: string, value: unknown): unknown {
  return typeof value === "number" && !Number.isFinite(value) ? undefined : value;
}

export const MentionsResponseSchema = z.object({
  mentions: z.array(
    z.object({
      id: z.string(),
      published_at: z.string().nullish(),
      source_type: z.string().nullish(),
      title: z.string().nullish(),
      description: z.string().nullish(),
      original_url: z.string().nullish(),
      // Read only to build a link, so a shape other than the one observed must not fail the page.
      unique_id: z.string().nullish().catch(undefined),
      metadata: z
        .object({ twitter: z.object({ id_str: z.string().nullish() }).nullish() })
        .nullish()
        .catch(undefined),
      tone: NumberOrInfinitySchema.nullish(),
      direct_reach: NumberOrInfinitySchema.nullish(),
      domain_reach: NumberOrInfinitySchema.nullish(),
      author_influence: z.object({ name: z.string().nullish() }).nullish(),
      country: z.string().nullish(),
      tags: z.array(z.object({ name: z.string() })).nullish(),
      children: z.object({ total: NumberOrInfinitySchema }).nullish(),
    })
  ),
  _links: z.object({ more: z.object({ href: z.string() }).nullish() }).nullish(),
});

const StatsDateSchema = z
  .string()
  .regex(/^[12]\d{3}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?Z?)?$/, {
    error:
      "Expected a date (2026-11-01) or a date-time (2026-11-01T08:00:00) with optional fractional seconds and an optional trailing Z, in the years 1000 to 2999, with a time from 00:00:00 to 23:59:59",
    abort: true,
  })
  .refine(startsWithCalendarDate, { error: NOT_A_CALENDAR_DATE, abort: true });

// ICU accepts these names, which tzdata no longer has; matched in any letter case, as Intl resolves two of them to other names.
const ICU_ONLY_TIME_ZONES = /^(SystemV\/.+|US\/Pacific-New|Canada\/East-Saskatchewan)$/i;

// Runs after the timezone .regex: Intl also accepts abbreviations such as EST, and resolves some names to others, such as Asia/Kolkata to Asia/Calcutta, whose case only that regex's leading capitals check.
function isKnownTimeZone(value: string): boolean {
  if (ICU_ONLY_TIME_ZONES.test(value)) return false;
  try {
    const { timeZone } = new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions();
    return timeZone === value || timeZone.toLowerCase() !== value.toLowerCase();
  } catch {
    return false;
  }
}

function isOrderedScoreRange(value: string): boolean {
  const [min, max] = value.split(":");
  return min === "" || max === "" || BigInt(min) <= BigInt(max);
}

export const GetAlertStatsArgsSchema = z
  .object({
    alerts: z
      .array(AlertIdStringSchema)
      .min(1)
      .describe("One or more alerts to fetch statistics for: alert ids from list_alerts"),
    from: StatsDateSchema.optional().describe(
      "First day to include, in timezone, e.g. 2026-11-01. Defaults to 6 days before to, so the range is 7 days. Any time of day, fractional seconds or trailing Z is ignored."
    ),
    to: StatsDateSchema.optional().describe(
      "Last day to include, in timezone, e.g. 2026-11-30 to end on 30 November, not 2026-12-01. Defaults to, and cannot be after, today in timezone. Any time of day, fractional seconds or trailing Z is ignored."
    ),
    timezone: z
      .string()
      .regex(/^(UTC|[A-Z][A-Za-z_-]+(\/[A-Z][A-Za-z0-9_+-]*)+)$/, {
        error:
          "Expected UTC or an IANA Area/Location name in its exact letter case, such as Europe/Berlin, not Europe/berlin; abbreviations such as CEST or PST and offsets such as +01:00 are not accepted",
        abort: true,
      })
      .refine(
        isKnownTimeZone,
        "Expected a name in the current IANA time zone database, in its exact letter case, such as Europe/Berlin, not EUROPE/BERLIN"
      )
      .optional()
      .describe(
        "Timezone of from, to and today, in which buckets also start: UTC or an IANA Area/Location name in its exact letter case, such as 'Europe/Berlin'. Abbreviations such as 'CEST' or 'PST' and offsets such as '+01:00' are not accepted. Defaults to UTC."
      ),
    interval: z
      .enum(["P1D", "P1W", "P1M"])
      .describe(
        "Bucket size: P1D (day), P1W (week, Monday to Sunday) or P1M (month). P1W and P1M widen the range to whole weeks or whole months."
      ),
    favorite: z
      .boolean()
      .optional()
      .describe(
        "true returns statistics on favorite mentions only. false or leaving it out covers every mention."
      ),
    tones: z
      .array(ToneSchema)
      .optional()
      .describe("Filter stats by tone: -1 (negative), 0 (neutral), 1 (positive)"),
    languages: z
      .array(WellFormedStringSchema)
      .optional()
      .describe("Filter stats by language codes"),
    sources: z
      .array(WellFormedStringSchema)
      .optional()
      .describe("Filter stats by source types (e.g., 'twitter', 'web', 'news')"),
    countries: z
      .array(CountryCodeSchema)
      .optional()
      .describe(
        "Filter stats by these countries: codes from get_account's countries (two capital letters, such as US or FR)"
      ),
    tags: z.array(WellFormedStringSchema).optional().describe("Filter stats by specific tags"),
    week_day_stats: z
      .boolean()
      .optional()
      .describe(
        "true adds week_days_total: the mentions on each weekday of the range, from 1 (Monday) to 7 (Sunday)."
      ),
    country_stats: z
      .union([z.boolean(), z.number().int().min(0).max(100)])
      .optional()
      .describe(
        "Number of top countries to add as countries_total and country_states_total (mentions per country, and per region within it); true means 10, false 0"
      ),
    influencers: z
      .boolean()
      .optional()
      .describe(
        "true adds influencers: the top 10 web and Twitter authors of each alert, with their score"
      ),
    tones_per_interval_stats: z
      .boolean()
      .optional()
      .describe(
        "true replaces tones_total with tones_per_interval: the mentions per tone (-1 negative, 0 neutral, 1 positive) in each interval"
      ),
    reach_per_interval_stats: z
      .boolean()
      .optional()
      .describe(
        "true adds direct_reach_per_interval, cumulative_reach_per_interval and domain_reach_per_interval: the sum, max and average reach of the mentions in each interval"
      ),
    "author_influence.score": z
      .string()
      .regex(/^(\d+:\d*|:\d+)$/, {
        error:
          "Expected min:max in whole numbers, with a minimum, a maximum or both, such as 50:100, 30: or :90",
        abort: true,
      })
      .refine(isOrderedScoreRange, "Expected a minimum not above the maximum")
      .optional()
      .describe(
        "Filter by author influence score range. Format: 'min:max' in whole numbers, with a minimum, a maximum or both, the minimum not above the maximum (e.g., '50:100', ':90', '30:')"
      ),
  })
  .superRefine(({ from, to }, ctx) => {
    if (from !== undefined && to !== undefined && from.slice(0, 10) > to.slice(0, 10)) {
      ctx.addIssue("from cannot be after to");
    }
  });

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A stats entry's alert_id may be a JSON number, unlike every other alert id the Mention API sends. .int() rejects one beyond Number.MAX_SAFE_INTEGER, but not a fractional literal that JSON.parse already rounded to an integer.
const StatsEntryAlertIdSchema = z
  .union([z.string(), z.number().int().transform(String)])
  .pipe(AlertIdStringSchema);

export const StatsResponseSchema = z.looseObject({
  // Not z.record: parseResponse prints the issue path, which a key schema would fill with the failing key, and z.record drops a "__proto__" key before the key check can reject it.
  stats: z
    .custom<Record<string, Record<string, unknown>>>(
      isJsonObject,
      "Expected an object keyed by alert id"
    )
    .superRefine((stats, ctx) => {
      const badKey = Object.keys(stats).find((key) => !ALERT_ID_PATTERN.test(key));
      if (badKey !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `Expected alert ids as keys: ${ALERT_ID_RULE}`,
          params: { key: idForLog(badKey) },
        });
        return;
      }
      for (const [key, entry] of Object.entries<unknown>(stats)) {
        if (!isJsonObject(entry)) {
          ctx.addIssue({
            code: "custom",
            message: "Expected an object for each alert id",
            params: { key: idForLog(key) },
          });
          return;
        }
        if ("alert_id" in entry && StatsEntryAlertIdSchema.safeParse(entry.alert_id).data !== key) {
          ctx.addIssue({
            code: "custom",
            message: "Expected alert_id to be its key",
            path: [key, "alert_id"],
            params: { returnedAlertId: idForLog(entry.alert_id) },
          });
          return;
        }
      }
    }),
});

export const MentionsPerIntervalSchema = z.looseObject({
  data: recordOf(NumberOrInfinitySchema),
});

export const PerIntervalSeriesSchema = z.looseObject({ data: recordOf(z.unknown()) });

export type Alert = z.infer<typeof AlertSchema>;
export type UnsavedAlert = z.infer<typeof UnsavedAlertResponseSchema>["alert"];
export type ListedAlert = z.infer<typeof ListedAlertSchema>;
export type SearchMentionsArgs = z.infer<typeof SearchMentionsArgsSchema>;
export type MentionsResponse = z.infer<typeof MentionsResponseSchema>;
export type GetAlertStatsArgs = z.infer<typeof GetAlertStatsArgsSchema>;
export type StatsResponse = z.infer<typeof StatsResponseSchema>;
