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
| `npm run lint` | Lint with Biome |
| `npm run lint:fix` | Lint with Biome and apply the safe fixes |
| `npm run format` | Format with Biome |
| `npm run check` | Check linting, formatting and import order with Biome, then type-check with `tsc --noEmit`. Biome warnings fail it like errors; an explicit `any` is reported without failing it |
| `npm run check:fix` | Apply Biome's safe lint fixes, formatting and import order |
| `npm run ci` | `check`, `build` and `test:run`, as CI runs them |

To try a local build in an MCP client, run `npm run build` and point the client at `node` with the absolute path of `dist/index.js` as argument, instead of `npx`.

The CI workflow (`.github/workflows/ci.yml`) runs `npm ci` and `npm run ci` on every pull request to `main` and every push to `main`, then checks that `dist/index.js` exists and that the package would not contain tests, type declarations or source maps.

### Editor setup

TypeScript 7 no longer ships `tsserver`, so an editor that loads the project's TypeScript through it reports false errors such as "Cannot find name 'Promise'". Configure the editor to start `npx tsc --lsp --stdio` from the repository root as its TypeScript language server instead: it runs the project's TypeScript 7. The equivalent VS Code setting has not been checked.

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
