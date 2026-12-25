import { execFileSync } from "node:child_process";
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { SourceTextModule } from "node:vm";

const DECLARING_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];
const DECLARATION = /\.d\.[cm]?ts$/;
const TYPESCRIPT = /\.[cm]?ts$/;
const JAVASCRIPT = /\.m?js$/;
// Emitters put module statements at the start of a line; JSDoc examples are
// prefixed with " * " and stay out.
const STATEMENT =
  /^(?:import|export)\b(?<type>\s+type\b)?(?:[^;"'=]*?\bfrom)?\s*["'](?<specifier>[^"'\n]+)["']/gm;
const INLINE_TYPE = /\bimport\(\s*["'](?<specifier>[^"'\n]+)["']/g;
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;

const packageName = (specifier) =>
  specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

const typesPackage = (name) =>
  `@types/${name.startsWith("@") ? name.slice(1).replace("/", "__") : name}`;

const isExternal = (specifier) =>
  !/^[./#]/.test(specifier) && !/^[a-z][a-z\d+.-]*:/i.test(specifier) &&
  specifier !== "bun" && !isBuiltin(specifier);

/**
 * Static imports, as V8 parses them; the module is never linked or evaluated.
 * CommonJS files contribute nothing: a guarded `require` of an absent platform
 * binding is legitimate, while a static import always has to resolve.
 */
const runtimeImports = (source, file, moduleType) => {
  let module;
  try {
    module = new SourceTextModule(source.replace(/^#!.*/, ""), { identifier: file });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    if (file.endsWith(".js") && moduleType !== "module") return [];
    throw new Error(`${file} is not a valid ES module: ${error.message}`, { cause: error });
  }
  return module.moduleRequests?.map(({ specifier }) => specifier) ??
    module.dependencySpecifiers;
};

const typescriptImports = (source, file) => {
  const declaration = DECLARATION.test(file);
  const statements = [...source.matchAll(STATEMENT)].map(({ groups }) => ({
    specifier: groups.specifier,
    types: declaration || groups.type !== undefined,
  }));
  if (!declaration) return statements;
  const inline = source.replace(BLOCK_COMMENT, "").matchAll(INLINE_TYPE);
  return [...statements, ...[...inline].map(({ groups }) => ({
    specifier: groups.specifier, types: true,
  }))];
};

const targets = (value) =>
  typeof value === "string"
    ? [value]
    : value !== null && typeof value === "object"
      ? Object.values(value).flatMap(targets)
      : [];

export const findUndeclaredImports = (directory) => {
  const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  const declared = new Set([
    manifest.name,
    ...DECLARING_FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {})),
  ]);
  const findings = new Set();
  const check = (file, imports) => {
    for (const { specifier, types } of imports) {
      if (!isExternal(specifier)) continue;
      const name = packageName(specifier);
      if (declared.has(name) || (types && declared.has(typesPackage(name)))) continue;
      findings.add(`${manifest.name}: ${file} imports ${specifier}, but package.json does not declare ${name}`);
    }
  };
  const runtime = (specifiers) => specifiers.map((specifier) => ({ specifier, types: false }));
  check('package.json "imports"', runtime(targets(manifest.imports)));
  for (const file of readdirSync(directory, { recursive: true }).toSorted()) {
    if (file.split(/[\\/]/).includes("node_modules")) continue;
    const isTypescript = TYPESCRIPT.test(file);
    if (!isTypescript && !JAVASCRIPT.test(file)) continue;
    const path = join(directory, file);
    if (!statSync(path).isFile()) continue;
    const source = readFileSync(path, "utf8");
    check(file, isTypescript
      ? typescriptImports(source, file)
      : runtime(runtimeImports(source, file, manifest.type)));
  }
  return [...findings];
};

/** Accepts a tarball or a package directory, which is packed first. */
export const checkPackage = (input) => {
  const scratch = mkdtempSync(join(tmpdir(), "npm-declared-imports-"));
  try {
    let tarball = resolve(input);
    if (statSync(tarball).isDirectory()) {
      execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", scratch], {
        cwd: tarball, stdio: ["ignore", "ignore", "inherit"], timeout: 120_000,
      });
      const packed = readdirSync(scratch).filter((file) => file.endsWith(".tgz"));
      if (packed.length !== 1) throw new Error(`npm pack produced ${packed.length} tarballs for ${basename(tarball)}.`);
      tarball = join(scratch, packed[0]);
    }
    const contents = join(scratch, "contents");
    mkdirSync(contents);
    execFileSync("tar", ["-xzf", tarball, "-C", contents], { timeout: 120_000 });
    return findUndeclaredImports(join(contents, "package"));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};
