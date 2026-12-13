# Mention MCP Server

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![NPM Version](https://img.shields.io/npm/v/@maelitop/mention-mcp-server.svg)](https://www.npmjs.com/package/@maelitop/mention-mcp-server)
[![NPM Downloads](https://img.shields.io/npm/dm/@maelitop/mention-mcp-server.svg)](https://www.npmjs.com/package/@maelitop/mention-mcp-server)

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io/introduction) server for [Mention](https://mention.com), the media monitoring service. It lets an AI assistant such as Claude read your Mention alerts, search their mentions and get mention statistics, triage mentions, and create, update, pause or resume alerts, through the [Mention API](https://dev.mention.com).

## Requirements

- A Mention account and an API access token for it (see below)
- Node.js 22 or later: the clients below start the server with `npx`

## Get a Mention API access token

1. Sign in to the Mention developer site with your Mention account and create an application at https://dev.mention.com/apps/create.
2. Open the application from https://dev.mention.com/apps. Its access token is at the bottom of the page.

The token gives full access to your Mention account, as the [API documentation](https://dev.mention.com/current/src/index.html) says: anyone who has it can do anything the API allows on the account. Keep it out of shared files and version control.

This server uses part of that access: it has no tool that deletes anything. `update_mentions` can move a mention to the trash folder, and back out of it. With `MENTION_READ_ONLY=true` it registers only the tools that read, so a model cannot create, update, pause or resume alerts or change mentions through it. The token itself keeps full access.

## Install

Replace `your_api_key` with the access token in the configuration of your client.

### Claude Desktop

Open Settings > Developer > Edit Config, or the file directly: `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows. Add the server under `mcpServers`, then quit and restart Claude Desktop:

```json
{
  "mcpServers": {
    "mention": {
      "command": "npx",
      "args": ["-y", "@maelitop/mention-mcp-server"],
      "env": {
        "MENTION_API_KEY": "your_api_key"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add --env MENTION_API_KEY=your_api_key --transport stdio mention -- npx -y @maelitop/mention-mcp-server
```

This adds the server for you in the current project. Add `--scope user` before `--` to use it in every project.

### Cursor

Add the server to `~/.cursor/mcp.json` to use it in every project, or to `.cursor/mcp.json` in one project:

```json
{
  "mcpServers": {
    "mention": {
      "command": "npx",
      "args": ["-y", "@maelitop/mention-mcp-server"],
      "env": {
        "MENTION_API_KEY": "your_api_key"
      }
    }
  }
}
```

### VS Code

Add the server to `~/.copilot/mcp-config.json` (`$COPILOT_HOME/mcp-config.json` when `COPILOT_HOME` is set), the personal MCP configuration of VS Code's Copilot agent:

```json
{
  "mcpServers": {
    "mention": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@maelitop/mention-mcp-server"],
      "env": {
        "MENTION_API_KEY": "${MENTION_API_KEY}"
      },
      "tools": ["*"]
    }
  }
}
```

`${MENTION_API_KEY}` is read from the environment VS Code runs in, so set `MENTION_API_KEY` there, for example in your shell profile before starting VS Code with `code`. See the [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

### First question

Ask "Which Mention alerts do I have?". The assistant calls `list_alerts` to answer.

## Tools

| Tool | Changes data | Description |
|------|--------------|-------------|
| `get_account` | No | Get the account's groups and plan limits, and the language, source and country codes alerts accept |
| `list_alerts` | No | List alerts as compact records with a one-line query summary, and a cursor when more remain |
| `get_alert` | No | Get an alert's query and settings, named as `update_alert`'s parameters, and the social pages it monitors |
| `create_alert` | Yes | Create an alert from keywords or a Boolean query and return it as `get_alert` does; with `dry_run`, check it without creating it |
| `update_alert` | Yes | Change an alert's name, description, color, keywords or query, languages, countries, sources or blocked sites, and return it as `get_alert` does; with `dry_run`, return the alert as the update would leave it without saving it |
| `set_alert_paused` | Yes | Pause or resume monitoring for an alert |
| `update_mentions` | Yes | Mark up to 50 mentions of an alert read or unread, favorite or not, move them to a folder, or set their tone or tags, one mention at a time; on a failure, say which mentions changed, which failed and which were not sent |
| `search_mentions` | No | Search an alert's mentions by date, tone, source, country, folder, tag or search query, returned as compact records with a next-page token |
| `get_alert_stats` | No | Get mention, tone, reach, country and influencer statistics per day, week or month for alerts, over the last 7 days by default |

With `MENTION_READ_ONLY=true`, the four tools that change data are not registered, so their dry runs are not available either.

The server also has one prompt, `weekly-brand-report`. It takes `alerts`, the names or ids of the alerts separated by commas, and an optional `period`, the 7 days ending today by default, and asks the model for a report on mentions per day, tone, sources and the mentions with the highest reach.

## Example prompts

- Which Mention alerts do I have, and which ones are paused?
- Show me the 10 latest negative mentions of my Acme alert.
- How many mentions did my Acme alert get per day over the last 7 days, and what share was negative?
- Which social posts about Acme had the highest reach in November?
- Create an alert named "Acme launch" that tracks "Acme Rocket" in English and French news and blogs.
- Add "jobs" to the excluded keywords of my Acme alert.
- Archive this week's mentions of my Acme alert that are not about the company, and mark the others read.

## Plan limits

`get_account` returns the limits of the account's Mention plan when the Mention API gives them: `max_alerts`, how many alerts the account can have, and `max_languages_per_alert`, how many languages an alert can have. A limit it leaves out is unknown, not unlimited. When the Mention API refuses a request with HTTP 403, for a plan limit or another reason, the tool returns `Access denied`, followed by the reason the API gives when there is one, or by ` (timed out reading the error details)` when reading that reason timed out; a retry can return it. When the API's error flags the alert limit as reached (`max_alerts_reached`) and gives no other reason, the tool error says `The account has reached its alert limit (get_account's max_alerts)`.

## Limitations

- The Mention API does not return the text of every mention. According to its [guides](https://dev.mention.com/current/src/guides/index.html), it leaves out the text of tweets, the title and description of Facebook, Instagram and LinkedIn posts, and the title and description of YouTube videos. `search_mentions` returns these mentions with the `url` the API gives, or a link built from their ids for tweets and Facebook posts and comments, and says how many mentions of the page have no title or text.
- `search_mentions` sorted by anything but `published_at` pages through the first 1000 mentions only. Narrow the search with `from` and `to` to reach the others.
- The Mention API answers a malformed `q` of `search_mentions`, such as one with empty parentheses or an `AND` or `OR` at either end, with no mentions instead of an error. `search_mentions` says so when a search with `q` finds no mention, and rejects a `q` or `tag` of whitespace only. `q` accepts the fields `language:`, `country:`, `tone:`, `published_at:`, `tags:`, `source:`, `source_name:`, `title:`, `body:` and `url:`; the `create_alert` selectors `lang:`, `source_country:`, `source_username:`, `influence:`, `twitter_followers:` and `has:` do not apply to `q` and match no mention.
- In `get_alert_stats`, the interval that contains today counts only the mentions found so far, and neither `from` nor `to` can be after today.
- A `create_alert` dry run returns the errors of an alert that has some, such as a Boolean query error, with its line and column when the API gives them, but the Mention API answers an alert without errors with HTTP 500 instead of the alert as it would be created. Nothing is created either way, and the error says so.
- `update_alert` cannot change an alert's query type, basic or advanced, its monitored website or the social pages it monitors.
- No tool deletes an alert or creates a tag. `update_mentions` gives mentions only tags their alert already has, by name, and its `tags` replaces each mention's tags.

## Environment variables

| Variable | Description | Default |
|----------|-------------|---------|
| `MENTION_API_KEY` | Your Mention API access token (required), in printable ASCII characters. Without it, or with a line break, tab, other control character or non-ASCII character in it, the server stops at startup | - |
| `MENTION_API_BASE_URL` | Custom API base URL, an `https` URL of visible ASCII characters, with no spaces, user name, password, query (`?`), fragment (`#`), `.` or `..` path segment, also written with `%2e` or after a `\`, encoded `/` or `\` (`%2f` or `%5c`) in its path, empty path segment (two `/` or `\` in a row) other than trailing slashes, or host name that starts with a dot or has two dots in a row; trailing slashes, `/` or `\`, are dropped, and an empty value uses the default. `http` sends the API key unencrypted, so it is accepted only for a test server on your machine, at `localhost` (which your system resolves), `[::1]` or an address in `127.0.0.0/8`. Any other value stops the server at startup | `https://api.mention.net/api` |
| `MCP_LOG_LEVEL` | Logging level (`debug`, `info`, `warn`, `error`); any other value is read as `info`. Logs are JSON lines on standard error | `info` |
| `MCP_REQUEST_TIMEOUT` | Request timeout in milliseconds, a whole number from `1` to `2147483647`; an empty value uses the default. Any other value stops the server at startup | `30000` |
| `MENTION_READ_ONLY` | `true` registers only the read-only tools (`get_account`, `list_alerts`, `get_alert`, `search_mentions`, `get_alert_stats`), so alerts cannot be created, updated, paused or unpaused and mentions cannot be changed; `false`, an empty value or leaving it unset registers every tool. Any other value stops the server at startup | `false` |

## Shutdown

The server exits when the client closes its standard input, which is how MCP clients stop a stdio server. A tool call still running at that moment gets no response: its pending Mention API requests are aborted and it sends no new ones. A client that needs the result keeps standard input open until it arrives.

A `notifications/cancelled` for a running tool call stops its Mention API requests the same way, except a lookup of the account id that other tool calls may be waiting for. In both cases, a change to an alert that the API had already received may still be applied: check with `get_alert` or `list_alerts` before retrying a call that changes an alert. An `update_mentions` call stops at the mention it was updating, and the mentions it updated before stay changed: repeating the call is safe.

## Upgrading from 1.x

Version 2.0 renames or merges most tools, returns compact JSON instead of the raw API payloads, and replaces the `build-boolean-query` prompt with `weekly-brand-report`. See [Migrating from 1.5.0](CHANGELOG.md#migrating-from-150) in the changelog for the old and new tool names and the other changes a client can notice.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) gives the development commands and the release steps, and [ARCHITECTURE.md](ARCHITECTURE.md) explains how the server handles a tool call.

## License

This project is licensed under the [MIT License](LICENSE).
