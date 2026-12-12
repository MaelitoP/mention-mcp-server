# Contributing

[ARCHITECTURE.md](ARCHITECTURE.md) explains how the server is structured and how to add a tool.

## Development

The project needs Node.js 22 or later. CI runs on Node.js 22 and 24.

```bash
npm install
```

| Command | What it does |
|---------|--------------|
| `npm run dev` | Run the server from `src/index.ts` with `tsx`; it reads the [environment variables](README.md#environment-variables), so set `MENTION_API_KEY` first |
| `npm run build` | Delete `dist` and compile `src` to `dist`, without the tests |
| `npm start` | Run the compiled server, `dist/index.js` |
| `npm test` | Run the tests with Vitest, in watch mode in a terminal |
| `npm run test:run` | Run the tests once |
| `npm run lint` | Lint with Biome. As in `check`, warnings fail it like errors |
| `npm run lint:fix` | Lint with Biome and apply the safe fixes |
| `npm run format` | Format with Biome |
| `npm run check` | Check linting, formatting and import order with Biome, then type-check with `tsc --noEmit`. Biome warnings fail it like errors; an explicit `any` is reported without failing it |
| `npm run check:fix` | Apply Biome's safe lint fixes, formatting and import order |
| `npm run ci` | `check`, `build` and `test:run`, as CI runs them |

To try a local build in an MCP client, run `npm run build` and point the client at `node` with the absolute path of `dist/index.js` as argument, instead of `npx`.

The CI workflow (`.github/workflows/ci.yml`) runs `npm ci` and `npm run ci` on every pull request to `main` and every push to `main`, then checks that `dist/index.js` exists and that the package would not contain tests, type declarations or source maps.

### Editor setup

TypeScript 7 no longer ships `tsserver`, so an editor that loads the project's TypeScript through it reports false errors such as "Cannot find name 'Promise'". Configure the editor to start `node_modules/.bin/tsc --lsp --stdio` from the repository root as its TypeScript language server instead: it runs the project's TypeScript 7, which `npm install` puts there. Do not start it with `npx tsc`: without `node_modules`, `npx` downloads the unrelated npm package `tsc`, and does not ask first when an editor starts it. The equivalent VS Code setting has not been checked.

### Upgrading Biome

After upgrading `@biomejs/biome`, first run `node_modules/.bin/biome migrate --write` from the repository root. It updates `biome.json` for the new version, including the version in its `$schema` URL and deprecated options. `npm run check` and CI do not catch either one left behind: a `$schema` that names an older version or a deprecated option only gives an info diagnostic, such as "The configuration schema version does not match the CLI version". When the migration changes more than the URL, it can indent `biome.json` with tabs, which `npm run check` then reports: run `npm run format` afterwards.

`npm run lint` and `npm run check` fail on Biome errors and warnings, not on infos. A recommended rule whose default severity is info fails them only once `biome.json` sets it to `"error"`, and a Biome release can add such rules. After `biome migrate`, run this from the repository root. It takes the rule names from `node_modules/@biomejs/biome/configuration_schema.json`, runs `biome explain <rule>` on each (about half a minute in all), and prints the rules outside the nursery group that it shows as "This rule is recommended" with "Default severity: info" and that `biome.json` does not configure yet. It fails when no rule matches, which means the wording of `biome explain` changed:

```bash
node -e '
const { execFileSync } = require("node:child_process");
const { $defs } = require("./node_modules/@biomejs/biome/configuration_schema.json");
const { rules } = require("./biome.json").linter;
let matched = 0;
for (const group of Object.keys($defs.Rules.properties)) {
  if (["nursery", "preset", "recommended"].includes(group)) continue;
  for (const rule of Object.keys($defs[group[0].toUpperCase() + group.slice(1)].properties)) {
    if (rule === "preset" || rule === "recommended") continue;
    const text = execFileSync("node_modules/.bin/biome", ["explain", rule], { encoding: "utf8" });
    if (!text.includes("Default severity: info") || !text.includes("This rule is recommended")) continue;
    matched++;
    if (!rules[group]?.[rule]) console.log(`${group}.${rule}`);
  }
}
if (matched === 0) throw new Error("No rule matched: check the output of biome explain");
'
```

Set each printed rule to `"error"` under its group in `linter.rules` of `biome.json`, then run `npm run check` and fix what it reports. Nursery rules are left out: `biome explain` marks some of them as recommended, but the `recommended` preset does not turn them on. Do not give a whole group a severity, such as `"style": "error"`: that also turns on the group's rules that are not recommended.

## Releasing

1. On an up-to-date `main`, move the `## [Unreleased]` entries of `CHANGELOG.md` under a `## [<version>] - <YYYY-MM-DD>` heading for the new version and commit.
2. Bump the version, commit it and create the `v<version>` tag:
   ```bash
   npm version patch -m "chore(release): %s"   # or minor, major
   ```
3. Check, build and test the tagged commit:
   ```bash
   npm run ci
   ```
4. Push the commit and the tag:
   ```bash
   git push origin main --follow-tags
   ```

Pushing a `v*` tag runs the Publish workflow (`.github/workflows/publish.yml`): it runs `npm ci` and `npm run ci`, publishes the package to npm with trusted publishing, which authenticates with the workflow's OIDC token instead of an npm token, and creates the GitHub release with generated notes.
