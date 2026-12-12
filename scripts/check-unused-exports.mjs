import { relative } from "node:path";
import { isImportDeclaration, isNamespaceImport } from "typescript/unstable/ast/is";
import { API, SymbolFlags } from "typescript/unstable/sync";

const configFile = "tsconfig.build.json";
const api = new API();
try {
  const [project] = api.updateSnapshot({ openProjects: [configFile] }).getProjects();
  if (!project) throw new Error(`TypeScript opened no project for ${configFile}`);
  const { program, checker } = project;
  if (program.getConfigFileParsingDiagnostics().length > 0) {
    throw new Error(`${configFile} has errors: run npm run build to see them`);
  }
  const sourceFiles = project.rootFiles.map((file) => {
    const sourceFile = program.getSourceFile(file);
    if (!sourceFile) throw new Error(`${file} is not in the program of ${configFile}`);
    return sourceFile;
  });
  /** @type {Set<number>} */
  const importedSymbolIds = new Set();
  /** @param {import("typescript/unstable/sync").Symbol | undefined} symbol */
  const markImported = (symbol) => {
    let s = symbol;
    while (s && !importedSymbolIds.has(s.id)) {
      importedSymbolIds.add(s.id);
      if (!(s.flags & SymbolFlags.Alias)) return;
      const target = checker.getImmediateAliasedSymbol(s);
      const isLocalDeclaration =
        target &&
        !(target.flags & SymbolFlags.Alias) &&
        target.declarations[0]?.path === s.declarations[0]?.path;
      // An import of `g` from `export { f as g }` or `export default f` is not an import of the export `f`.
      if (isLocalDeclaration) return;
      s = target;
    }
  };
  for (const sourceFile of sourceFiles) {
    for (const statement of sourceFile.statements) {
      if (!isImportDeclaration(statement) || !statement.importClause) continue;
      const { name: defaultImport, namedBindings } = statement.importClause;
      const localNames = defaultImport ? [defaultImport] : [];
      if (namedBindings && isNamespaceImport(namedBindings)) {
        const importedModuleSymbol = checker.getSymbolAtLocation(statement.moduleSpecifier);
        if (importedModuleSymbol) {
          for (const symbol of checker.getExportsOfModule(importedModuleSymbol)) {
            markImported(symbol);
          }
        }
      } else if (namedBindings) {
        localNames.push(...namedBindings.elements.map((specifier) => specifier.name));
      }
      for (const localName of localNames) markImported(checker.getSymbolAtLocation(localName));
    }
  }
  let exportCount = 0;
  for (const sourceFile of sourceFiles) {
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
    if (!moduleSymbol) continue;
    for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
      exportCount++;
      if (importedSymbolIds.has(symbol.id)) continue;
      console.error(
        `${relative(process.cwd(), sourceFile.fileName)}: ${symbol.name} is exported, but no file outside src/__tests__ imports it`
      );
      process.exitCode = 1;
    }
  }
  if (exportCount === 0) {
    throw new Error(
      `Found no export in the files of ${configFile}: if they have exports, the typescript/unstable API may have changed`
    );
  }
} finally {
  api.close();
}
