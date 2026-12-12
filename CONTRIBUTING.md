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
| `npm run check` | Check linting, formatting and import order with Biome, type-check `src` with `tsc --noEmit` and `scripts` with `tsc -p scripts`, then fail on [unused exports](#unused-exports). Biome warnings fail it like errors; an explicit `any` is reported without failing it |
| `npm run check:fix` | Apply Biome's safe lint fixes, formatting and import order |
| `npm run ci` | `check`, `build` and `test:run`, as CI runs them |

The tests of the built entry point run `dist/index.js`, so rebuild with `npm run build` after changing `src`, or run `npm run ci`, which builds first. They are skipped when `dist` does not exist, except in CI, where they fail.

To try a local build in an MCP client, run `npm run build` and point the client at `node` with the absolute path of `dist/index.js` as argument, instead of `npx`.

The CI workflow (`.github/workflows/ci.yml`) runs `npm ci` and `npm run ci` on every pull request to `main` and every push to `main`, then checks that `dist/index.js` exists and that the package would not contain tests, type declarations or source maps.

### Unused exports

`npm run check` ends with `scripts/check-unused-exports.mjs`, which reads `tsconfig.build.json` in the working directory, the repository root under `npm run`, and fails on an export of a file under `src` that no other file under `src`, outside `src/__tests__`, imports. Tests under `src/__tests__` do not count as importers: `tsconfig.build.json` leaves them out. So do not export a function only so that a test can call it: test it through the exported function that uses it, and drop the `export` of anything that only its own file uses.

The script counts default, named and type imports. An import of a local alias, such as `g` from `export { f as g }` or the default from `export default f`, counts for the alias, not for the export `f`. A namespace import, `import * as name`, counts as importing every export of the module. An import through a re-export, `export { name } from` or `export * from`, counts for the re-export and for the export it names, so a re-export that nothing imports is reported, and an unused export that `export *` passes on is reported in both files. A dynamic `import()`, an `import()` type, with or without `typeof`, `import name = require()` and an import through `export * as name from` do not count: an export used only that way is reported.

### Dependency install scripts

npm reads the `allowScripts` field of `package.json` from version 11.16 on. A dependency's install script runs when its entry is `true` and is skipped when it is `false`. Without an entry, npm 11 runs it and ends `npm install` and `npm ci` with a warning that lists it, and npm 12 skips it. npm 10, which Node.js 22 bundles, ignores the field and runs every script.

Both packages are denied:

- `esbuild`, a dependency of `tsx`: its `postinstall` script downloads esbuild's binary when the platform package, such as `@esbuild/linux-x64`, is missing, but npm installs that package as an optional dependency, so do not omit optional dependencies. On macOS and Linux the script also puts the binary in place of the `esbuild` command's JavaScript wrapper, and nothing in the project runs that command: `tsx` goes through esbuild's JavaScript API, which finds the binary and checks its version itself.
- `fsevents`, an optional macOS dependency of `tsx` and `vite`: version 2.3.3 has no install script and ships its compiled binary, but the lockfile marks it as having one, so npm lists it on macOS. npm installs it only on macOS, so `npm install-scripts prune` run elsewhere removes this entry: keep it.

A `false` entry covers every version of the package, so npm never lists it again, even if a later version needs its script. To approve such a package, delete its entry first: `npm approve-scripts` leaves a denied package unchanged.

When the warning lists a new package, read its install script. If the project works without it, run `npm deny-scripts <package>`, which writes `"<package>": false`. If it needs it, run `npm approve-scripts <package>`, which writes `"<package>@<version>": true` for the installed version only: after an upgrade, npm 11 lists the package again and npm 12 skips its script until it is approved again and `npm rebuild` runs.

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

### Upgrading TypeScript

`scripts/check-unused-exports.mjs` uses `typescript/unstable/sync` and `typescript/unstable/ast/is`, the programmatic API of TypeScript 7, which can change in any TypeScript release. `npm run check` type-checks the script against the installed declarations with `tsc -p scripts`, so a member that a release renames or removes fails it, and `src/__tests__/check-unused-exports.test.ts` runs the script on a small project, so a release after which it stops reporting an unused export fails `npm run test:run`. The test covers named, type, default and namespace imports, an `export { name }` list and local aliases: after an upgrade that changes the API, also check the re-exports described under [Unused exports](#unused-exports).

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
