# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `get_account` lists the `youtube`, `tiktok`, `pinterest`, `radio`, `tv` and `linkedin` sources when the Mention API returns them. The API marks them as hidden, which kept them out of `sources`, but alerts accept them, so they can now be passed from `get_account` to `create_alert` and `update_alert`. Other hidden codes stay out, `reviews` and the API's internal codes among them
- `get_account` returns `max_languages_per_alert`, how many languages an alert can have, when the Mention API gives it as a positive integer. The `languages` descriptions of `create_alert` and `update_alert` point to it, and `get_account`'s description says that a limit it leaves out is unknown, not unlimited

### Removed
- `get_account` no longer returns `advanced_query_access`, `statistics_access` and `search_access`: Mention API access comes with the highest plan, which includes advanced queries, statistics and search. The server instructions and the `query_string` description of `create_alert` no longer tell the model to check `advanced_query_access`
- `search_mentions` no longer says that the API returned no mentions because the account's plan has no search access, and the descriptions of `sort`, `source`, `q` and `tag` no longer say they need search access
- `create_alert`'s description no longer says that not every account has wildcards in `query_string`

### Fixed
- `get_account` answers when the Mention API returns the account without `subscription`, or with `subscription: []`, leaving out `max_alerts`, instead of failing with `The Mention API returned an unexpected account (account.subscription)`
- Tool calls other than `get_account` that run while the account id is not cached share one `/accounts/me` request instead of each sending its own, which used up requests from the API's rate limit. If that request fails, all of them get the error and the next tool call sends a new request
- Tool calls in the 5 minutes after a `get_account` that succeeds use the account id it read instead of sending another `/accounts/me` request, which used up a request from the API's rate limit
- `list_alerts` and `get_alert_stats` URL-encode the account id in the request path, as the other alert tools do, instead of inserting it as is
- An empty account id from the Mention API gives `The Mention API returned an unexpected account (account.id)` in every tool. `get_alert`, `create_alert`, `update_alert`, `set_alert_paused` and `search_mentions` answered `Invalid path segment: ""`, which read as an invalid tool argument, and `get_account` returned it
- An account id of `.` or `..`, or one with a lone surrogate, from the Mention API gives `The Mention API returned an unexpected account (account.id)` in every tool instead of being cached for 5 minutes, during which the tools that put it in a path answered `Invalid path segment` or `URI malformed`
- When the Mention API answers with an error and reading its body times out, the tool error says so: `Access denied (timed out reading the error details)` for HTTP 403 and `HTTP <status>: <status text> (timed out reading the error details)` for other statuses but 401 and 429, instead of a message that read as an error the API gave no reason for. A retry can return the reason
- `get_account` leaves out `max_alerts` when the Mention API gives a value other than a positive integer, so a `0` or `-1` no longer reads as a limit. A value that is not a number, or a number beyond the range of a double such as `1e400`, in `max_alerts` or a group's `alert_count` is left out instead of failing with `The Mention API returned an unexpected account (...)`
- `get_alert`, `list_alerts`, `create_alert` and `update_alert` leave out a `quota_used` that is not a number or is beyond the range of a double, such as `1e400`, instead of failing the alert or the whole `list_alerts` page
- A tool call that the client cancels with `notifications/cancelled`, or that is still running when the client closes standard input, aborts its pending Mention API requests and sends no new ones, so a `create_alert`, `update_alert` or `set_alert_paused` the client gave up on no longer reaches the API afterwards. Only a lookup of the account id that other tool calls may be waiting for keeps running. The server exits as soon as standard input closes, instead of staying up until those requests finished, or for several seconds while connecting to an unreachable host
- `list_alerts` returns the alerts it can read when the Mention API returns one in a shape the server does not expect, such as `monitored_website` without `domain`, instead of failing the whole page with `The Mention API returned an unexpected alert list (alerts.<n>.query.monitored_website.domain)`. A note before the result names each alert left out, by id or by position on the page, with the first field that could not be read when there is one. `get_alert` still fails on such an alert
- `get_alert`, `create_alert` and `update_alert` flag a monitored page that the Mention API marks as not valid, as in `facebook: Example Corp (Mention marks this page as not valid)`, instead of listing it like the other pages. The Mention API does not document what makes a page not valid
- `get_alert`, `create_alert` and `update_alert` list a monitored page by its URL when the Mention API gives a `name` that is not a string, and by its name when the `url` is not a string, instead of as `page without name or URL`
- The server exits with status 1 and logs `Failed to start MCP server` when its `package.json` is missing or has no `version`, instead of starting and reporting version `1.0.0` to the client and in the `User-Agent` of its Mention API requests
- `get_alert`, `update_alert`, `set_alert_paused` and `search_mentions` accept only an `alert_id` of 1 to 20 digits, as the alert ids the Mention API returns are strings of digits, and `get_alert_stats` only such ids in `alerts`; their descriptions say to take the id from `list_alerts`. This narrows the accepted input: any other id, such as `stats`, one with a letter, `-` or `_`, or one with `/`, `\`, `%`, `.`, a space or a lone surrogate, gets `Expected an alert id from list_alerts: 1 to 20 digits` and sends no request. These tools used to URL-encode any `alert_id` into the request path, so `../x` reached the Mention API as `..%2Fx`, which a server that decodes `%2F` before routing would read as another path, and `update_alert` with `stats` sent `PUT /accounts/<account id>/alerts/stats`, a path that is not an alert
- Error logs include the error's `code`, such as `ENOENT` in `Failed to start MCP server`, and its `cause` chain, up to 5 levels, with the name, message and code of each cause, so a `Network request failed: fetch failed` log shows the reason, such as `ECONNREFUSED` or `ECONNRESET`. A chain cut at 5 levels ends with `{"truncated": true}`. An `AggregateError`, such as the cause of `fetch failed` when a connection to `localhost` is refused, lists the name, message and code of its first 3 `errors`, followed by `{"truncated": true}` when it has more. The `Unexpected Mention API response` log names the `endpoint` the response came from. An error whose `code`, `stack`, `cause` or `errors` getter throws, or one of its causes or `AggregateError` errors with a getter that throws, is logged as `{"unreadable": true}` with the message and context, instead of making the log call throw, which replaced the error the server was handling and wrote no log. The `API response error` log gives `requestId`, `endpoint`, `status` and `statusText` in `context`, as the other request logs do, and the Mention API's error body as `error`. That body, and the issues of the `Unexpected Mention API response` log, are cut when their JSON has more than 2000 characters, as `{"truncated": true, "length": <characters>, "json": <its first 2000 characters>}`, so a large error body no longer gives a log entry of any size
- `list_alerts` (`cursor`), `search_mentions` (`source`, `q`, `tag`) and `get_alert_stats` (`languages`, `sources`, `tags`) reject a string with a lone surrogate, half of a UTF-16 pair such as an emoji cut in two, with `Expected text without a lone surrogate (half of a UTF-16 pair, such as an emoji cut in two)`, and send no request. They used to send another value without an error: the lone surrogate replaced by U+FFFD or, in `tag`, written out as an escape such as `\ud83d`
- The server stops at startup and logs `Failed to start MCP server` when `MENTION_API_KEY` has a character outside printable ASCII, such as a line break, or when `MENTION_API_BASE_URL` does not parse, is not an `http` or `https` URL, has a character other than visible ASCII, such as a trailing space, or has a user name or password. The error names the variable and the rule, not the value. A line break or NUL inside the key, or a user name or password in the base URL, made every tool call fail with a `Network request failed` error that repeated the key or the URL to the client and in the logs. This narrows the accepted values: a key that ends with a line break, which requests used to strip, or that has a tab or a Latin-1 letter such as `é`, which requests used to send, now stops the server too, and so does a base URL with a non-ASCII host, which must now be given in its `xn--` form
- `list_alerts` reads only the fields it shows, so an alert with an unexpected value in another field, such as `monitored_website` without `domain` or a `description` that is not a string, is listed instead of left out; `get_alert` still fails on it. An alert whose id the other alert tools reject, anything but 1 to 20 digits, is left out and named by its position. The tool description says that an alert of an unexpected shape is left out and named, and the `Alerts listed` log gives the `count` of alerts returned and the number `leftOut`
- The server stops at startup and logs `Failed to start MCP server` when `MENTION_API_BASE_URL` uses `http` with a host other than `localhost`, `[::1]` or an address in `127.0.0.0/8`, because `http` sends the API key unencrypted, or when it has a query (`?`) or fragment (`#`), which sent every request to the wrong URL: the server appends the endpoint to the base URL, so the endpoint went into the query or was dropped with the fragment. The error names the variable and the rule, not the value. This narrows the accepted values: an `http` base URL on any other host, including `localhost.` with a trailing dot, now stops the server, and so does a base URL with `?` or `#`
- `list_alerts` rejects an empty `cursor` with `Too small: expected string to have >=1 characters` and sends no request, instead of returning the first page again. When the Mention API gives an empty cursor for the next page, `list_alerts` returns no `cursor`, as when there are no more pages, instead of returning one that led back to the first page
- `search_mentions` rejects a `q` combined with `tag` when its parentheses or quotes are unbalanced or it ends with a lone `\`, with `q cannot be combined with tag when its parentheses or quotes are unbalanced or it ends with a lone \`, and sends no request; the `q` description says so. The tool sends `q` and `tag` as `(q) AND tags:"…"`, so a `q` such as `launch) OR (spam` closed those parentheses, and the Mention API answered with no mentions instead of an error. It also rejects a `tag` with a control character, such as a tab or line break, with `Expected a tag without control characters (such as a tab or line break)`: the tag used to be quoted with JSON escapes such as `\t` for U+0000 to U+001F, which the Mention query syntax does not read, so it was searched as other text. DEL and U+0080 to U+009F, which were sent as given, are rejected too. This narrows the accepted input: these `q` and `tag` values used to be sent without an error. A `tag` with `"` or `\` is quoted as before
- An `update_alert` call that the API accepts but whose response is empty, not JSON or not shaped as expected, such as an alert with a `description` that is not a string, returns the unexpected-response message followed by a note that the update was probably saved, that the updated alert could not be read and `get_alert` may fail on it too, and that the update must not be repeated, instead of an error that invites a retry of a saved change
- `search_mentions` and `get_alert_stats` accept only two capital letters in each `countries` entry, such as `US` or `FR`. This narrows the accepted input: any other entry, such as `12`, `f!`, `F` or a lower-case `fr`, gets `Expected an ISO 3166-1 alpha-2 country code: two capital letters, such as US or FR` and sends no request. Any two characters used to be sent to the Mention API as given, a lone surrogate replaced by U+FFFD
- A `MENTION_API_BASE_URL` that ends with trailing slashes, `/` or `\`, no longer puts `//` in request paths: the server appends each endpoint to the base URL, so `https://web.mention.com/api/` sent `/api//accounts/me` and `http://localhost/api/../` sent `//accounts/me`. Trailing slashes are now dropped. The server also stops at startup and logs `Failed to start MCP server` when `MENTION_API_BASE_URL` has a `.` or `..` path segment, also written with `%2e` or after a `\`, since such a segment in a base URL is almost certainly a mistake. The error names the variable and the rule, not the value. This narrows the accepted values: a base URL with a `.` or `..` segment, such as `http://localhost/api/..`, now stops the server
- `create_alert` and `update_alert` accept only two capital letters in each `countries` entry, as `search_mentions` and `get_alert_stats` do. This narrows the accepted input: any other entry, such as `12`, `fr` or `USA`, gets `Expected an ISO 3166-1 alpha-2 country code: two capital letters, such as US or FR` and sends no request, instead of being sent to the Mention API as given. The four tools describe `countries` the same way: ISO 3166-1 alpha-2 codes in capitals, such as US or FR
- `list_alerts` leaves out an empty `name`, as its description says of empty fields, instead of returning `name: ""`. An alert it leaves out whose id is a number of 2^53 or more is named by its position, since `JSON.parse` may have rounded that number to another alert's id, and the note says what the position counts: `the alert at position <n> on this page of the Mention API response`. The `Unexpected alert in a Mention API alert list` log gives the `id` of the left-out alert as the server read it, JSON-encoded, with a string cut at 100 characters and only the word `object` for an object or array. When `create_alert` cannot read the alert it probably created, its note gives the alert's id only when the other alert tools accept it, 1 to 20 digits, as `list_alerts` does for an alert it leaves out. An id such as `stats`, `4, alert 6`, `-5` or a number of 2^53 or more is left out, and the note only says to find the alert with `list_alerts`
- `search_mentions` rejects a `q` of whitespace only, such as a space, a line break or U+3000, with `Expected a query with a character other than whitespace`, and sends no request: the Mention API answered it with no mentions. An empty `q` gets the same message instead of `Too small: expected string to have >=1 characters`. This narrows the accepted input: a whitespace-only `q` used to be sent without an error. When a call with `q` finds no mention, a note before the result says that the Mention API also answers a malformed `q`, such as empty parentheses, an `AND` or `OR` at either end, an unknown field or `AND` and `OR` in one clause without parentheses, with no mentions instead of an error. The `q` description says that a clause cannot mix `AND` and `OR` without parentheses
- `get_alert`, `create_alert` and `update_alert` read an alert whose id the other alert tools reject, anything but a string of 1 to 20 digits such as `stats`, as an unexpected response, as `list_alerts` does, instead of returning that id. `get_alert` fails with `The Mention API returned an unexpected alert (alert.id)`; `create_alert` and `update_alert` return that message followed by their note that the alert was probably created or the update probably saved and must not be repeated
- `search_mentions` rejects a `tag` of whitespace only, such as a space or U+3000, with `Expected a tag with a character other than whitespace`, and sends no request, as it does for `q`: it was sent as `tags:" "`, which the Mention API answered with no mentions. An empty `tag` gets the same message instead of `Too small: expected string to have >=1 characters`. This narrows the accepted input: a whitespace-only `tag` used to be sent without an error. The `q` description lists the fields that `q` accepts, `language:`, `country:`, `tone:`, `published_at:`, `tags:`, `source:`, `source_name:`, `title:`, `body:` and `url:`, and says that the `create_alert` selectors `lang:`, `source_country:`, `source_username:`, `influence:`, `twitter_followers:` and `has:` do not apply to `q`: the Mention API answers them with no mentions
- `get_alert` and `update_alert` check that the alert the Mention API returns is the one asked for. Another alert gives `The Mention API returned alert <returned id> instead of alert <alert_id>`: an error from `get_alert`, and from `update_alert` followed by its note that the update was probably saved and must not be repeated, instead of returning the other alert as the result. When the API accepts an update but answers with a reason instead of the alert, such as an `error` or `message` string, `update_alert` gives that text, `The Mention API returned a message instead of the alert: <text>`, before the note, instead of `The Mention API returned an unexpected alert (alert)`. `create_alert`, `update_alert` and `set_alert_paused` no longer follow a redirect, which re-sent the request elsewhere or turned it into a read: on HTTP 303, or 301 or 302 for a `POST`, `create_alert` returned the alert it read as if it had just created it, `update_alert` an alert the update may not have changed, and `set_alert_paused` said the alert was paused or unpaused. They fail as for any other HTTP error status, such as `HTTP 303: See Other`, without the note that the alert was probably created or the update probably saved
- `get_alert_stats` fails with `The Mention API returned an unexpected stats response (stats)` when a key of the Mention API's `stats` is not an alert id the other alert tools accept, anything but 1 to 20 digits such as `stats` or `4, alert 6`, instead of returning that key as an alert id. The error does not repeat the key; the `Unexpected Mention API response` log gives the first such key, cut to 100 characters and JSON-encoded. An entry with an `alert_id` other than its key, as a string or as a number up to 2^53 - 1 (a larger number may have been rounded), fails with `The Mention API returned an unexpected stats response (stats.<alert id>.alert_id)`, and statistics for an alert that is not in `alerts` fail with `The Mention API returned statistics for alert <alert id>, which is not in alerts`, instead of being returned as that alert's statistics. A response that is not a JSON object, such as an empty body, fails with `The Mention API returned an unexpected stats response`, and one without `stats`, or with a `stats` or an entry of `stats` that is not an object, such as `null` or an array, with `The Mention API returned an unexpected stats response (stats)`, instead of being returned; with `P1W` or `P1M`, such an entry also kept the empty bucket on the last day of the range in every alert's statistics. An alert in `alerts` without an entry in `stats` fails with `The Mention API returned no statistics for alert <alert id>, which is in alerts`, instead of returning the other alerts' statistics, where the model could read that alert as one without mentions: the Mention API gives each alert an entry, with counts of 0 for a range without mentions
- When `create_alert`'s request to create the alert times out or fails on the network before the Mention API answers, the error is followed by `The alert may have been created. Call list_alerts to check before calling create_alert again.`, since the API may have received the request, which the server cannot tell apart from a failure to connect, instead of an error that invites a retry and so a duplicate alert. When the API answers with a 2xx status and reading the body times out or the connection drops, `create_alert` and `update_alert` return `Request timeout` or `Network request failed: <cause>` followed by their note that the alert was probably created or the update probably saved and must not be repeated. `create_alert` adds `The alert may have been created. Call list_alerts to check before calling create_alert again.` to an HTTP 502 or 504, which a gateway in front of the API can answer after the API created the alert. Another error the API answers with, such as `Mention API Error (HTTP 500): <reason>`, gets neither note
- An error body from the Mention API that gives no reason is cut at 2000 characters in the `HTTP <status>: <status text> - <body>` message, followed by `… [truncated]`, instead of reaching the client whole. The reason read from an error body is cut the same way in `Mention API Error (HTTP <status>): <reason>`, `Access denied: <reason>` and `update_alert`'s `The Mention API returned a message instead of the alert: <reason>`, and each run of whitespace in the API's text, line breaks included, becomes one space, so a multi-line `message` reads on one line; each form or Boolean query error still has its own line. A cut never splits an emoji or another UTF-16 pair. Form errors nested more than 32 levels deep are not read, and on Node 22 and 24 a value nested too deeply to write as JSON shows as `(nested too deeply to show)`, so a body nested thousands of levels deep gives a message with the HTTP status instead of `Network request failed: Maximum call stack size exceeded`. A body with thousands of errors under one long field name gives the cut reason instead of `Network request failed: Invalid string length` or, with Boolean query errors, the server running out of memory
- `search_mentions` rejects a `from` that is not before `to` with `from must be before to`, and `get_alert_stats` a `from` after `to` with `from cannot be after to`, and send no request. `search_mentions` compares the instants, offsets included, and `get_alert_stats` the days in `timezone`. This narrows the accepted input. `search_mentions` sent such a range, which the Mention API answers with no mentions, as for a period without any; this includes `from: "2026-11-02", to: "2026-11-01"`, whose date-only `to` ends where `from` starts, and two equal date-times, a range that can hold no mention. `get_alert_stats` got `Mention API Error (HTTP 400): account_stats_from_greater_than_to`; it still accepts an equal `from` and `to`, as the API does. Without `to`, which defaults to today, it rejects a `from` after today with `from cannot be after today, <day> in <timezone>`, where the API gave that 400 for a `to` the call did not send
- `search_mentions` and `get_alert_stats` reject a `from` or `to` with a year outside 1000 to 2999, a time outside `00:00:00` to `23:59:59`, such as `T24:00:00` or `T23:59:60`, or, in `search_mentions`, an offset outside `-23:59` to `+23:59`, such as `+25:00`, with an input validation error naming the parameter, and send no request. This narrows the accepted input. `search_mentions` sent such a time or offset as is and `get_alert_stats` such a time, and at the edges of the year range a value with a sign or a 6-digit year: `search_mentions` with `to: "9999-12-31"` sent `before_date=+010000-01-01T00:00:00.000Z`, and `get_alert_stats` with `to: "0000-01-03"` and no `from` sent `from=-000001-12T00:00:00.0`
- `get_alert_stats` drops the time of day of `from` and `to` and sends whole days, from 00:00:00 of `from`'s day to 23:59:59 of `to`'s day in `timezone`, as its descriptions say. The Mention API reads them as whole days anyway, so the statistics do not change, but a `from` later in the day than `to` on the same day, such as `from: "2026-11-10T12:00:00", to: "2026-11-10T08:00:00"`, now gets that day's statistics instead of `Mention API Error (HTTP 400): account_stats_from_greater_than_to`

## [2.0.0] - 2026-12-09

### Migrating from 1.5.0

Tools and prompts renamed, merged or replaced:

| 1.5.0 | Now |
|-------|-----|
| `get_account_info` | `get_account` |
| `get_app_data` | `get_account` |
| `create_basic_alert` | `create_alert` with `included_keywords` |
| `create_advanced_alert` | `create_alert` with `query_string` |
| `pause_alert` | `set_alert_paused` with `paused: true` |
| `unpause_alert` | `set_alert_paused` with `paused: false` |
| `fetch_mentions` | `search_mentions` |
| `fetch_alert_stats` | `get_alert_stats` |
| `build-boolean-query` prompt | `weekly-brand-report` prompt; the Boolean query syntax is in `create_alert`'s description |

`list_alerts`, `get_alert` and `update_alert` keep their names. The entries below give every change; these are the ones a client is most likely to notice:

- Results are compact JSON with their own field names, leaving out empty fields, instead of the raw API payload or, for the create tools, the bare alert id. `get_alert_stats` keeps the API's statistics, and `set_alert_paused` returns a sentence.
- `search_mentions` takes `from`, `to` and `next_page` where `fetch_mentions` took `not_before_date`, `before_date` and `cursor`, and no longer takes `since_id`, `include_children` or `timezone`. `get_alert_stats` no longer takes `week_day_by_hour_stats`.
- The server answers MCP protocol revision `2026-07-28` (`server/discover`) as well as the `initialize` handshake of revision `2025-11-25` and earlier.
- A call to an unknown tool, including a write tool when `MENTION_READ_ONLY` is `true`, gets a JSON-RPC error `-32602` (Invalid params) instead of a result with `isError: true`.
- Tool and prompt error messages no longer start with `MCP error <code>:`, and invalid arguments are described in zod 4's words.
- `tools/list` describes the parameters in JSON Schema 2020-12 instead of draft-07.
- A tool call still running when the client closes the server's standard input gets no response.

### Added
- `search_mentions` takes a `tag` filter: the name of a tag listed in a mention's `tags`
- `get_alert_stats` takes `tones_per_interval_stats`: `true` replaces `tones_total` with `tones_per_interval`, the number of negative, neutral and positive mentions in each interval
- `search_mentions` gives tweets and Facebook posts and comments a `url`, built from the ids the API returns since it gives them no original URL: `https://x.com/i/status/<tweet id>` for a tweet, `https://www.facebook.com/<page id>_<post id>` for a Facebook post and `https://www.facebook.com/<post id>?comment_id=<comment id>` for a comment
- `get_alert`, `create_alert` and `update_alert` return `monitored_pages`, the social pages an alert monitors, each as `network: page name`, or `network: page URL` for a page without a name, with `facebook`, `twitter`, `instagram` or `linkedin` as the network. A page the server cannot read is listed as `network: page without name or URL` rather than failing the alert. It is left out when the alert monitors no page, and `update_alert` cannot change it
- The server speaks MCP protocol revision `2026-07-28`, which drops the `initialize` handshake: it answers `server/discover` and requests that carry their protocol version in `_meta`. Clients that open with `initialize`, on revision `2025-11-25` or earlier, are served as before
- README explains how to get a Mention API token, how to install the server in Claude Desktop, Claude Code, Cursor and VS Code, the plan requirements and limitations, with example prompts. CONTRIBUTING.md gives the development commands and release steps, and ARCHITECTURE.md how a tool call goes through the server

### Changed
- **Breaking:** `fetch_mentions` is renamed `search_mentions` and returns compact JSON instead of the raw API payload: `id`, `published_at`, `source`, `title`, `text`, `url`, `tone`, `reach`, `author`, `country`, `tags` and `children` per mention, leaving out fields that are missing, empty or zero, so a page of 20 mentions takes under 3k tokens instead of up to about 22k
- **Breaking:** `search_mentions` takes `from` and `to` instead of `before_date` and `not_before_date`, and `next_page` instead of `cursor`. A date in `to` includes that whole day in UTC, as in `get_alert_stats`; `since_id`, `include_children` and `timezone` are removed. `limit` goes from 1 to 100 and is 20 when omitted, where an omitted `limit` used to leave the page size to the API
- **Breaking:** `fetch_alert_stats` is renamed `get_alert_stats` and returns the API's statistics as compact JSON instead of pretty-printed JSON
- `get_alert_stats` makes `from` and `to` optional: `to` defaults to today and `from` to 6 days before `to`, both in `timezone` (UTC by default), so a call without them covers the 7 days ending today, which `P1W` and `P1M` widen to whole weeks or months as before
- `get_alert_stats` says in its description what each option adds to the response, and that `tones_per_interval_stats` replaces `tones_total`
- `get_alert_stats` says in the `favorite` description that `false` covers every mention, like leaving it out
- `search_mentions` returns a `next_page` token that leads to the following page in every sort order; following the API's own link skipped or repeated mentions in every order but `published_at`
- `search_mentions` rejects a combination of filters the API refuses or ignores, such as `unread` with `favorite` or `tone` with `q`, with a message naming both parameters, and sends `unread` and `favorite` only when they are `true`, since the API rejects `false`
- `search_mentions` says in a sentence when the plan has no search access, which `sort`, `source`, `q` and `tag` need, and how many mentions come without a title or text
- **Breaking:** `list_alerts` returns compact JSON instead of the raw API payload: `id`, `name`, `group_id`, `paused`, `query`, `sources`, `languages` and `quota_used` per alert, leaving out fields that are missing, empty, false or zero, and a `cursor` to pass back when more alerts remain. `query` is a one-line summary of at most 100 characters: an advanced alert's query string, or a basic alert's included, required and excluded keywords. Shares, permissions and the other fields are left out, so an alert takes about 300 characters and a list of 20 typically fits in 2k tokens, where a single alert shared with a team could take tens of thousands
- **Breaking:** `get_alert` returns compact JSON instead of the raw API payload: `id`, `name`, `description`, `color`, `group_id`, `paused`, `quota_used`, `query_type`, the keyword lists and `monitored_website` of a basic alert or the `query_string` of an advanced alert, `languages`, `countries`, `sources` and `blocked_sites`, leaving out fields that are missing, empty, false or zero. The editable settings use `update_alert`'s parameter names. Shares, permissions and the other fields are left out
- **Breaking:** `get_account_info` and `get_app_data` are merged into `get_account`, which returns compact JSON: `account_id`; `groups` with `id`, `name` and `alert_count`, the number of alerts in each group; `advanced_query_access` (formerly `canCreateAdvancedAlert`), `statistics_access` and `search_access`; `max_alerts`, the plan's alert limit; `languages` and `sources` mapping each code to its name, and `countries` as codes. A field that is missing or empty is left out. The server instructions and the parameter descriptions that named the old tools point to `get_account`
- **Breaking:** `pause_alert` and `unpause_alert` are merged into `set_alert_paused`, which takes `alert_id` and `paused`: `true` pauses the alert and `false` resumes it. It returns the same one-line confirmation, "Alert <id> paused." or "Alert <id> unpaused."
- **Breaking:** `create_basic_alert` and `create_advanced_alert` are merged into `create_alert`, which takes either `included_keywords`, with the optional `required_keywords`, `excluded_keywords` and `monitored_website`, or `query_string`. Passing both, or neither `included_keywords` nor `query_string`, is rejected with a message naming the parameters. It returns the created alert as compact JSON in `get_alert`'s shape instead of its bare id, and its description carries the Boolean query syntax and its limits
- **Breaking:** `create_alert` makes `languages` and `sources` optional: `languages` defaults to `["en"]` and `sources` to `web`, `news`, `blogs`, `forums`, `reddit`, `videos`, `twitter`, `facebook` and `instagram`. It also takes `countries`, at most 5, which the create tools did not accept; left out, no country is filtered out. The parameter descriptions no longer tell the model to ask the user
- **Breaking:** the `build-boolean-query` prompt is replaced by `weekly-brand-report`, which takes `alerts`, their names or ids separated by commas, and an optional `period`, the 7 days ending today by default. It gives the model today's date in UTC and asks it to resolve alert names with `list_alerts`, call `get_alert_stats` with a daily interval and a `to` no later than today, fetch each alert's 5 social posts with the highest reach and 5 mentions on the websites with the highest reach with `search_mentions`, and report on volume, tone, sources and top mentions. The Boolean query syntax stays in `create_alert`'s description
- **Breaking:** `update_alert` returns the updated alert as compact JSON in `get_alert`'s shape instead of the raw API payload, leaving out shares, permissions and the other fields `get_alert` leaves out
- `update_alert` says in the `languages` and `countries` descriptions that the codes come from `get_account`, and in the `countries` description that it is ignored on an advanced alert, where `source_country:` goes in `query_string`. It rejects more than 5 `countries` with an input validation error, as `create_alert` does, since the API documentation limits an alert to 5
- **Breaking:** `@modelcontextprotocol/sdk` 1.32 is replaced by `@modelcontextprotocol/server` 2.4, and zod 3 by zod 4.6, which fixes the zod advisory [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
- **Breaking:** a call to an unknown tool, including a write tool when `MENTION_READ_ONLY` is `true`, returns an "Invalid params" JSON-RPC error instead of a result with `isError: true`
- Tool and prompt error messages no longer start with `MCP error <code>:`, which a v1 client showed twice on a `prompts/get` error, and an invalid argument is reported after its parameter name in zod 4's words: `Input validation error: Invalid arguments for tool get_alert: alert_id: Invalid input: expected string, received undefined` instead of `Invalid arguments for tool get_alert: Required at alert_id`, and `Invalid arguments for prompt weekly-brand-report: alerts: Invalid input: expected string, received undefined` for a prompt
- `create_alert`, `update_alert` and `search_mentions` reject a combination of parameters, such as `query_string` with `included_keywords` or `unread` with `favorite`, as an input validation error: the message is unchanged but starts with `Input validation error: Invalid arguments for tool <name>: `, as it does for any other invalid argument, and can follow the error of another invalid argument in the same call, such as an empty `name`
- `tools/list` describes each tool's parameters in JSON Schema 2020-12 instead of draft-07, without `additionalProperties: false`; a parameter the tool does not declare is still ignored
- **Breaking:** a tool call still running when the client closes the server's standard input gets no response, where 1.5.0 sent it before exiting: `@modelcontextprotocol/server` 2 closes the connection when standard input ends, which is how an MCP client stops a stdio server, so piping requests in and closing input returns no tool result. The call is not cancelled: its Mention API requests, a change to an alert included, still complete before the server exits

### Removed
- **Breaking:** `week_day_by_hour_stats` parameter of `get_alert_stats`, since every count in a response requested with it was 0 against the live API, including `mentions_per_interval`, `tones_total` and each hourly value, on ranges with hundreds of mentions without it. A call that still passes it gets the statistics without it

### Fixed
- `list_alerts` says that the cursor may be invalid or expired, and that listing again without it starts from the first page, when a call with `cursor` fails with HTTP 500, which is how the API answers a cursor it does not accept
- A 401, 403 or 429 whose body is not JSON, such as an HTML error page, returns `Invalid API key`, `Access denied` or `Rate limit exceeded - please try again later`, as it does with a JSON body that gives no reason, instead of `HTTP <status>: <status text>`
- `create_alert` sends `block_self: false` when `monitored_website` is passed without `block_self`, which the API documentation marks as required alongside `domain`, and says in the `block_self` description that `false` is the default
- A response with an unexpected shape to `get_account`, `list_alerts`, `get_alert`, `update_alert` or `search_mentions`, or to the account lookup the other tools make first, returns an error that says the Mention API returned something unexpected and names the first unexpected field, such as `The Mention API returned an unexpected alert list (alerts.1.id)`, and the server logs every field error, instead of returning a JSON list of zod issues and logging nothing
- A successful response whose body is not JSON returns `The Mention API returned an unexpected response: the body is not JSON` instead of `Network request failed: …`
- **Breaking:** `get_alert_stats` with `P1W` or `P1M` leaves out the empty bucket that the API adds to `mentions_per_interval`, `tones_per_interval`, `direct_reach_per_interval`, `cumulative_reach_per_interval` and `domain_reach_per_interval` on the last day of the range (a Sunday with `P1W`, the last day of the month with `P1M`), and computes the `avg` and `min` of `mentions_per_interval` without it. The API counts that bucket, so `min` was 0 and `avg` too low
- `list_alerts` puts a keyword that contains `, `, `;` or `"` in double quotes in the `query` summary, escaped as in JSON, so `["Smith, John", "acme"]` reads `included: "Smith, John", acme` instead of three keywords
- `create_alert` and `update_alert` accept more than 5 `languages`: the plan sets how many an alert can have, the `languages` descriptions say so, and a call over the plan's limit returns the API's reason, instead of rejecting more than 5 with an input validation error
- The tools other than `get_account` read only the account id from the account lookup they make first, so they no longer fail when the rest of the account is missing, `null` or shaped differently, such as `groups: null` or no `advanced_query_access`
- An error response whose body is a non-empty JSON string gives that string as the reason: a 403 returns `Access denied: <reason>` instead of `Access denied`, and a status other than 401 and 429 returns `Mention API Error (HTTP <status>): <reason>` instead of `HTTP <status>: <status text> - "<reason>"`
- `get_alert`, `create_alert` and `update_alert` leave `block_self` out of `monitored_website` when it is false or null, as they leave out the other false fields, and `create_alert`'s `block_self` description says that `true` ignores mentions published on `domain` itself, as a blocked site would
- `search_mentions` and `get_alert_stats` reject a `from` or `to` whose day does not exist in the calendar, such as `2026-11-00`, `2026-11-31` or `2026-13-01`, with an input validation error naming the parameter, instead of failing with `Invalid time value` or covering a range other than the one asked for
- A `create_alert` call that the API accepts but whose response is empty, not JSON or not shaped as expected returns the unexpected-response message followed by a note that the alert was probably created, with its `id` when the response has one, that `create_alert` must not be called again for it and that `list_alerts` finds it, instead of an error that invites a retry and so a duplicate alert
- `update_alert` rejects an empty `query_string` with an input validation error naming the parameter, as `create_alert` does, instead of sending an empty query to the API
- `search_mentions` leaves out a mention's `reach`, `tone` or `children` when the API gives a number beyond the range of a double, such as `1e400`, instead of failing the whole page with an unexpected-response error. A direct reach out of range leaves `reach` out rather than giving the domain reach in its place
- `get_alert_stats` rejects a `to` after today in `timezone` with `to cannot be after today, <today> in <timezone>`, instead of returning 0 for each interval after today and counting those intervals in the `avg` and `min` of `mentions_per_interval`. Its description says that the interval containing today counts only the mentions found so far, while that `avg` and `min` include it like a complete interval
- **Breaking:** `get_alert_stats` rejects a `timezone` other than `UTC` or an IANA Area/Location name such as `Europe/Berlin` with an input validation error naming the parameter, instead of sending it to the API, which counts 0 mentions in every interval for an abbreviation such as `CEST` or a lowercase name such as `europe/berlin` and returns `timezone: This value is not valid.` for an unknown name such as `Mars/Olympus`. Abbreviations and offsets that the API reads correctly, such as `CET`, `EST` or `+01:00`, are rejected too. The `timezone` description says which values it takes

## [1.5.0] - 2026-11-25

### Added
- Every tool has a `title` and `annotations`: the read tools are marked `readOnlyHint`, `pause_alert` and `unpause_alert` `idempotentHint`, and `update_alert` `destructiveHint`, so clients no longer have to treat every tool as destructive
- The server returns `instructions` at initialisation; the advice to call `get_account_info` first moved there from that tool's description, which now lists what the tool returns
- `MENTION_READ_ONLY=true` registers only the read-only tools, so the model cannot create, update, pause or unpause alerts; `false`, an empty value or leaving it unset keeps every tool, and any other value stops the server at startup with an error naming the variable

### Changed
- `@modelcontextprotocol/sdk` upgraded from 1.12 to 1.32; the server now accepts MCP protocol version `2025-11-25`
- A failed tool call, such as a missing or invalid argument, an API error or an unknown tool name, returns a result with `isError: true` and a readable message instead of a JSON-RPC error, so the model can see what went wrong
- An unknown prompt name or invalid `build-boolean-query` arguments return an "Invalid params" error naming the problem instead of an internal error

### Removed
- `resources` capability, which listed no resources
- `zod-to-json-schema` dependency
- Log lines for each tool call (started, completed, failed); failed API requests are still logged

### Fixed
- A 403 keeps the reason the API gives, such as a plan without access to a feature, after "Access denied" instead of dropping it
- A 400 or other API error whose body carries a message shows that message and the HTTP status instead of the raw response body: form errors become one `field: message` line each, and an invalid Boolean query in `create_advanced_alert` lists each error with its line and column, one per line, instead of generic tips and an example query. A 401 and a 429 keep their fixed messages
- `fetch_alert_stats` describes `from` and `to` as calendar days in `timezone`, both included, whose time of day and trailing `Z` are ignored; `interval` says that `P1W` and `P1M` widen the range to whole weeks (Monday to Sunday) or months, and `timezone` that it defaults to UTC
- `update_alert` states that an alert's query type cannot change: the keyword fields apply only to basic alerts and `query_string` only to advanced ones, and a field of the other type rejects the whole update. It also states that a keyword list left out is kept and that an empty `required_keywords` clears it

## [1.4.1] - 2026-11-25

### Fixed
- README documents `MENTION_API_KEY` and `MENTION_API_BASE_URL`, the variable names the server reads
- Logs are written as JSON lines to stderr, so a startup failure such as a missing `MENTION_API_KEY` is reported before the process exits and stdout carries only MCP messages
- The server no longer creates a log directory at startup, so a missing or read-only home directory does not crash it
- `fetch_mentions` sends `tone` and `countries` as `tone[]` and `countries[]`, so every tone value applies and a `countries` filter is no longer rejected
- `pause_alert` and `unpause_alert` report success with a short confirmation instead of "Network request failed" when the API answers with an empty body
- Requests send the server's real version in the `User-Agent` header, and `MCP_REQUEST_TIMEOUT` also bounds reading the response body
- `update_alert` applies keyword and `query_string` changes without `query_type`: a keyword field sends a basic query, `query_string` an advanced one, and passing both is rejected
- `update_alert` accepts any source code returned by `get_app_data` in `sources`
- An `MCP_REQUEST_TIMEOUT` that is not a whole number of milliseconds between 1 and 2147483647 stops the server at startup with an error naming the variable, instead of making requests fail; a value with a unit suffix such as `60000ms` is now rejected rather than truncated
- Requests send `Accept-Version: 1.21`, so every user gets the same API behaviour whatever version their API application was created with; alerts returned by `get_alert`, `list_alerts` and `update_alert` now have an empty `stats` field
- `get_alert`, `update_alert`, `pause_alert`, `unpause_alert` and `fetch_mentions` URL-encode `alert_id` and reject an empty, `.` or `..` value, so an `alert_id` can no longer send the request to another endpoint
- `fetch_alert_stats` requires `from`, `to` and `interval`, since the API returns 400 without them, and sends `from` and `to` in the `2026-11-01T00:00:00.0` form the API accepts: each takes a date (`from` starts at 00:00:00, `to` ends at 23:59:59) or a date-time read in `timezone`, whose fractional seconds and trailing `Z` are ignored

### Changed
- `MCP_LOG_LEVEL` accepts `debug`, `info`, `warn` and `error`; any other value falls back to `info` instead of crashing at startup
- The package requires Node.js 22 or later (`engines.node`)
- The published package contains only the compiled server, README, LICENSE and CHANGELOG; tests, type declarations and source maps are no longer shipped

### Removed
- `MCP_CONSOLE_LOGGING` option and the platform-specific log files
- `pino` and `pino-pretty` dependencies
- `languages` parameter of `fetch_mentions`, which the endpoint did not apply
- `query_type` parameter of `update_alert`, now inferred from the fields passed
- `noise_detection` parameter of `create_basic_alert`, `create_advanced_alert` and `update_alert`, which the API does not accept
- Retry-count environment variable and its config field; the server parsed it but never retried requests
- `main` field of `package.json`; the package is a command-line server with no importable API
- `important` parameter of `fetch_alert_stats`, which the API does not accept

## [1.4.0] - 2025-06-29

### Added
- **New Tool**: `fetch_alert_stats` - Retrieve comprehensive alert statistics
  - Flexible date range filtering with `from`, `to`, and `timezone` parameters
  - Aggregation by interval: daily (P1D), weekly (P1W), monthly (P1M)
  - Multi-dimensional filtering by `tones`, `languages`, `sources`, `countries`, `tags`
  - Statistical analysis with `favorite`, `important`, and author influence filtering
  - Geographic insights with configurable `country_stats` (top N countries)
  - Temporal analysis with `week_day_stats` and `week_day_by_hour_stats`
  - Influencer tracking and reach metrics per interval

## [1.3.0] - 2025-06-28

### Added
- **New Tool**: `fetch_mentions` - Retrieve mentions with comprehensive filtering support
  - Supports pagination with `since_id`, `cursor`, and `limit` parameters
  - Date filtering with `before_date`, `not_before_date`, and `timezone`
  - Content filtering by `source`, `folder`, `tone`, `unread`, `favorite`
  - Geographic and language filtering with `countries` and `languages`
  - Advanced search with `q` parameter and sorting options
  - Support for including child mentions with `include_children`

### Changed
- **Alert Creation Response**: `create_basic_alert` and `create_advanced_alert` now return only the alert ID instead of the full response for cleaner output
- **Improved Error Handling**: Enhanced API error logging with full response bodies for better debugging

### Fixed
- **Boolean Query Validation**: Added better error messages for boolean query syntax errors in advanced alerts
- **API Response Parsing**: Improved error handling when API responses don't match expected structure

## [1.2.0] - 2025-06-28

### Added
- **Custom Prompt**: `build-boolean-query` prompt for generating valid Boolean query strings
- **Enhanced Alert Creation**: Improved validation and error messages for alert creation

### Changed
- **Response Format**: Streamlined alert creation responses to return essential data only

## 1.0.0

### Added
- Initial release of the Mention MCP Server
- Complete implementation of Mention API integration

### Features
- **Account Management**: Get account info and application data
- **Alert Creation**: Basic and advanced alert creation with plan detection
- **Alert Management**: Update, pause/unpause existing alerts

### Tools Available
- `get_account_info` - Account information and subscription details
- `get_app_data` - Available languages, countries, sources metadata
- `list_alerts` - List all monitoring alerts with pagination
- `get_alert` - Get specific alert details
- `create_basic_alert` - Create alerts for basic subscription plans
- `create_advanced_alert` - Create alerts with boolean queries for advanced plans
- `update_alert` - Update existing alerts
- `pause_alert` - Temporarily pause monitoring for specific alerts
- `unpause_alert` - Resume monitoring for paused alerts
