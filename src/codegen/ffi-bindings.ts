import * as ts from "typescript";
import type { TranspilationUnit } from "./c-emitter.js";
import type { ExportEntry } from "../modules/module-resolver.js";

/**
 * Runtime binding targets for `--shared` libraries.
 *
 * - `node-ffi`  → Node.js built-in experimental `node:ffi`
 * - `node-koffi`→ third-party `koffi` package (`--node` defaults to this)
 * - `deno`      → `Deno.dlopen`
 * - `bun`       → `bun:ffi`
 */
export type FfiRuntime = "node-ffi" | "node-koffi" | "deno" | "bun";

/** File-name suffix used for each runtime: libxxx-<suffix>.ts */
export const FFI_RUNTIME_SUFFIX: Record<FfiRuntime, string> = {
  "node-ffi": "node",
  "node-koffi": "node",
  deno: "deno",
  bun: "bun",
};

export type FfiKind =
  | "void"
  | "number"
  | "boolean"
  | "string"
  | "pointer"
  | "unsupported";

export interface FfiParam {
  /** TypeScript parameter name (used in generated wrappers). */
  name: string;
  kind: FfiKind;
  /** C type emitted by the transpiler (e.g. "double", "int", "TSString*"). */
  cType: string;
  /** TypeScript type from the source declaration (best effort). */
  tsType: string;
}

export interface FfiReturn {
  kind: FfiKind;
  cType: string;
  tsType: string;
}

export interface FfiBinding {
  /** Exported TypeScript name (object key in the generated module). */
  name: string;
  /** Exported C symbol inside the .dll/.so. */
  symbol: string;
  params: FfiParam[];
  ret: FfiReturn;
}

export interface FfiSkipped {
  name: string;
  reason: string;
}

export interface FfiBindResult {
  bindings: FfiBinding[];
  skipped: FfiSkipped[];
}

export interface FfiWrapperOptions {
  /** Entry file stem, e.g. "math" for test/math.ts. */
  stem: string;
  /** Library file name next to the wrapper, e.g. "math.dll". */
  libraryFile: string;
  /** Exported runtime init function, e.g. "test_math_init_library". */
  initSymbol: string;
  /** Original source path shown in the file header. */
  sourceLabel: string;
  bindings: FfiBinding[];
  /** Exports that were detected but cannot be bound automatically. */
  skipped?: FfiSkipped[];
}

interface SignatureInfo {
  params: { name: string; tsType: string }[];
  retTsType: string;
}

/** Classify a C type (paired with its TypeScript type) into an FFI kind. */
function classifyType(cType: string, tsType: string): FfiKind {
  const ct = (cType || "").trim();
  if (ct === "void") return "void";
  if (ct === "double" || ct === "float") return "number";
  if (ct === "TSString*" || ct.endsWith("TSString*")) return "string";
  if (ct.endsWith("*")) return "pointer";
  if (/^(bool|_Bool)$/.test(ct)) return "boolean";
  if (
    /^(signed |unsigned )?(char|short|int|long|int8_t|int16_t|int32_t|int64_t|uint8_t|uint16_t|uint32_t|uint64_t|size_t|ssize_t)/.test(
      ct
    )
  ) {
    const t = (tsType || "").trim().replace(/\s+/g, " ");
    return t === "boolean" || t === "true | false" || t === "false | true"
      ? "boolean"
      : "number";
  }
  return "unsupported";
}

/** Collect `export { a, b as c }` aliases: exported name → local name. */
function collectExportAliases(sf: ts.SourceFile): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        const exported = el.name.text;
        const local = el.propertyName ? el.propertyName.text : exported;
        aliases.set(exported, local);
      }
    }
  }
  return aliases;
}

/** Resolve an exported name to a top-level function declaration. */
function resolveFunctionDecl(
  sf: ts.SourceFile,
  exportName: string,
  aliases: Map<string, string>
): ts.FunctionDeclaration | undefined {
  let local = aliases.get(exportName);

  if (!local) {
    if (exportName === "default") {
      // `export default function foo() {}`
      for (const st of sf.statements) {
        if (
          ts.isFunctionDeclaration(st) &&
          st.name &&
          st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
        ) {
          return st;
        }
      }
      // `export default foo;` where foo is a hoisted function
      for (const st of sf.statements) {
        if (
          ts.isExportAssignment(st) &&
          !st.isExportEquals &&
          ts.isIdentifier(st.expression)
        ) {
          local = st.expression.text;
          break;
        }
      }
      if (!local) return undefined;
    } else {
      local = exportName;
    }
  }

  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.name.text === local) {
      return st;
    }
  }
  return undefined;
}

function readSignature(checker: ts.TypeChecker, decl: ts.FunctionDeclaration): SignatureInfo | null {
  const sig = checker.getTypeAtLocation(decl).getCallSignatures()[0];
  if (!sig) return null;
  const params = sig.parameters.map((p) => {
    const decl2 = p.valueDeclaration;
    const t = decl2 ? checker.getTypeOfSymbolAtLocation(p, decl2) : checker.getTypeOfSymbolAtLocation(p, decl);
    return { name: p.getName(), tsType: checker.typeToString(t) };
  });
  return {
    params,
    retTsType: checker.typeToString(checker.getReturnTypeOfSignature(sig)),
  };
}

/**
 * Collect the callable exports of the entry module.
 *
 * Only functions that are actually emitted as shared-library exports (their
 * mangled name exists as a `function_decl` in the entry unit) are considered.
 * Constants, classes, re-exports and struct-by-value signatures are reported
 * as skipped so the generated wrapper stays honest.
 */
export function collectFfiBindings(
  sourceFile: ts.SourceFile,
  checker: ts.TypeChecker,
  exports: ExportEntry[],
  entryUnit: TranspilationUnit | undefined
): FfiBindResult {
  const bindings: FfiBinding[] = [];
  const skipped: FfiSkipped[] = [];
  const aliases = collectExportAliases(sourceFile);
  const seenSymbols = new Set<string>();

  const build = (
    name: string,
    symbol: string,
    decl: ts.FunctionDeclaration
  ): void => {
    if (seenSymbols.has(symbol)) return;

    const fnNode = entryUnit?.nodes.find(
      (n) => n.kind === "function_decl" && n.name === symbol
    );
    if (!fnNode || fnNode.kind !== "function_decl") {
      skipped.push({
        name,
        reason: "no matching shared-library export found",
      });
      return;
    }

    const sig = readSignature(checker, decl);
    if (!sig) {
      skipped.push({ name, reason: "could not resolve function signature" });
      return;
    }

    const cParams: { name: string; type: string }[] = fnNode.params ?? [];
    const params: FfiParam[] = cParams.map((cp, i) => {
      const sp = sig.params[i];
      return {
        name: sp && sp.name ? sp.name : cp.name || `a${i}`,
        cType: cp.type,
        tsType: sp ? sp.tsType : "",
        kind: classifyType(cp.type, sp ? sp.tsType : ""),
      };
    });

    const retTs = sig.retTsType;
    const retKind = classifyType(fnNode.returnType || "void", retTs);

    if (params.some((p) => p.kind === "unsupported") || retKind === "unsupported") {
      skipped.push({
        name,
        reason: "uses struct/by-value types that cannot cross the FFI boundary",
      });
      return;
    }

    seenSymbols.add(symbol);
    bindings.push({
      name,
      symbol,
      params,
      ret: { kind: retKind, cType: fnNode.returnType || "void", tsType: retTs },
    });
  };

  // 1. Explicitly exported functions (`export function add`, `export { add }`,
  //    `export default function add`).
  for (const exp of exports) {
    if (exp.isType) continue;
    if (exp.name === "entry") continue; // synthetic program entry (main)

    if (exp.isConstant) {
      skipped.push({ name: exp.name, reason: "exported constants are not bound" });
      continue;
    }

    const decl = resolveFunctionDecl(sourceFile, exp.name, aliases);
    if (!decl) {
      skipped.push({ name: exp.name, reason: "not an exported entry-module function" });
      continue;
    }
    build(exp.name, exp.mangledName, decl);
  }

  // 2. Top-level functions without `export`: the transpiler still emits them as
  //    shared-library exports (they are part of the DLL/ELF symbol table), so
  //    they are part of the library surface too.
  for (const st of sourceFile.statements) {
    if (!ts.isFunctionDeclaration(st) || !st.name) continue;
    const hasExport = st.modifiers?.some(
      (m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword
    );
    if (hasExport) continue;
    const name = st.name.text;
    if (name === "main" || name.startsWith("__")) continue;
    build(name, name, st);
  }

  return { bindings, skipped };
}

/** True when at least one binding needs the string marshalling shim. */
export function ffiShimNeeded(bindings: FfiBinding[]): boolean {
  return bindings.some(
    (b) =>
      b.ret.kind === "string" || b.params.some((p) => p.kind === "string")
  );
}

/** C shim exposing string helpers through the shared library boundary. */
export function generateFfiShimC(): string {
  return `/* Generated by mini-tsc: string marshalling helpers for FFI wrappers. */
#include "runtime.h"

#ifdef _WIN32
#define MINI_TS_FFI_EXPORT __declspec(dllexport)
#else
#define MINI_TS_FFI_EXPORT __attribute__((visibility("default")))
#endif

MINI_TS_FFI_EXPORT TSString* __mini_ts_string_new(const char* s) {
  return ts_string_new(s);
}

MINI_TS_FFI_EXPORT void __mini_ts_string_free(TSString* s) {
  if (s) ts_string_free(s);
}

MINI_TS_FFI_EXPORT const char* __mini_ts_string_data(TSString* s) {
  return s ? s->data : "";
}

MINI_TS_FFI_EXPORT int __mini_ts_ptr_eq(const void* a, const void* b) {
  return a == b;
}
`;
}

// ---------------------------------------------------------------------------
// Wrapper generation
// ---------------------------------------------------------------------------

function sanitizeIdentifier(name: string): string {
  let out = name.replace(/[^A-Za-z0-9_$]/g, "_");
  if (out.length === 0) out = "_";
  if (/^[0-9]/.test(out)) out = "_" + out;
  return out;
}

function capitalize(name: string): string {
  const id = sanitizeIdentifier(name);
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function tsTypeFor(kind: FfiKind): string {
  switch (kind) {
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "string":
      return "string";
    case "pointer":
      return "any"; // opaque native pointer; representation depends on the runtime
    case "void":
      return "void";
    default:
      return "unknown";
  }
}

function isDoubleCType(cType: string): boolean {
  return /(^|\W)(double|float)(\W|$)/.test(cType);
}

export function generateFfiWrapper(runtime: FfiRuntime, opts: FfiWrapperOptions): string {
  switch (runtime) {
    case "node-koffi":
      return generateNodeKoffi(opts);
    case "node-ffi":
      return generateNodeFfi(opts);
    case "deno":
      return generateDeno(opts);
    case "bun":
      return generateBun(opts);
  }
}

function urlExpression(opts: FfiWrapperOptions): string {
  const target = encodeURIComponent(opts.libraryFile);
  return `new URL("./${target}", import.meta.url)`;
}

function header(opts: FfiWrapperOptions, runtime: FfiRuntime): string[] {
  const usage = [
    "// Usage:",
    `//   import ${sanitizeIdentifier(opts.stem)} from "./lib${opts.stem}-${FFI_RUNTIME_SUFFIX[runtime]}.ts";`,
  ];
  switch (runtime) {
    case "node-koffi":
      return [
        `// AUTO-GENERATED by mini-tsc from "${opts.sourceLabel}" — do not edit.`,
        `// Runtime: Node.js via koffi (third-party). Requires: npm install koffi`,
        "//",
        ...usage,
        "",
      ];
    case "node-ffi":
      return [
        `// AUTO-GENERATED by mini-tsc from "${opts.sourceLabel}" — do not edit.`,
        "// Runtime: Node.js built-in node:ffi (experimental).",
        `// Run with: node --experimental-ffi lib${opts.stem}-node.ts`,
        "//",
        ...usage,
        "",
      ];
    case "deno":
      return [
        `// AUTO-GENERATED by mini-tsc from "${opts.sourceLabel}" — do not edit.`,
        "// Runtime: Deno (Deno.dlopen).",
        "//",
        ...usage,
        "",
      ];
    case "bun":
      return [
        `// AUTO-GENERATED by mini-tsc from "${opts.sourceLabel}" — do not edit.`,
        "// Runtime: Bun (bun:ffi).",
        "//",
        ...usage,
        "",
      ];
  }
}

/** Shared method-emission plan for every runtime. */
function planMethod(
  index: number,
  b: FfiBinding,
  nativeRef: string
): { constLine?: string; property: string } {
  const paramTypes = b.params.map((p) => tsTypeFor(p.kind));
  const paramNames = b.params.map((p, i) => (p.name ? p.name : `a${i}`));
  const signature = b.params
    .map((p, i) => `${paramNames[i]}: ${paramTypes[i]}`)
    .join(", ");
  const returnType = tsTypeFor(b.ret.kind);

  const hasStringParam = b.params.some((p) => p.kind === "string");

  const simpleEnough =
    !hasStringParam &&
    !b.params.some((p) => p.kind === "boolean") &&
    b.ret.kind !== "boolean" &&
    b.ret.kind !== "string";

  if (simpleEnough) {
    return { property: `${b.name}: ${nativeRef}` };
  }

  const needsConst = hasStringParam;
  const callRef = needsConst ? `_ffi_fn_${index}` : nativeRef;
  const head = `${b.name}: (${signature}): ${returnType} => {`;

  const temps: string[] = [];
  const decls: string[] = [];
  b.params.forEach((p, i) => {
    if (p.kind === "string") {
      const tmp = `p${i}`;
      temps.push(tmp);
      decls.push(`  const ${tmp} = _ffi_strToPtr(${paramNames[i]});`);
    }
  });

  const callArgs = b.params
    .map((p, i) => (p.kind === "string" ? `p${i}` : p.kind === "boolean" ? `${paramNames[i]} ? 1 : 0` : paramNames[i]))
    .join(", ");
  const innerCall = `${callRef}(${callArgs})`;

  const body: string[] = [...decls];
  if (temps.length > 0) {
    body.push("  try {");
    body.push(...indent(retStatement(innerCall, b.ret.kind, temps), 2));
    body.push("  } finally {");
    for (const t of temps) body.push(`    _ffi_freeString(${t});`);
    body.push("  }");
  } else {
    for (const l of indent(retStatement(innerCall, b.ret.kind, temps), 1)) body.push(l);
  }

  return {
    constLine: needsConst ? `const _ffi_fn_${index} = ${nativeRef};` : undefined,
    property: [head, ...body, "}"].join("\n"),
  };
}

/** Emit the `const api = { ... } as unknown as XApi;` block with proper commas. */
function apiObjectLines(
  planned: { property: string }[],
  interfaceName: string
): string[] {
  const out = ["const api = {"];
  for (const p of planned) {
    const blockLines = p.property.split("\n");
    blockLines.forEach((l, i) => {
      const suffix = i === blockLines.length - 1 ? "," : "";
      out.push(`  ${l}${suffix}`);
    });
  }
  out.push(`} as unknown as ${interfaceName};`);
  out.push("");
  return out;
}

function indent(text: string, level: number): string[] {
  const pad = "  ".repeat(level);
  return text.split("\n").map((l) => (l.trim().length > 0 ? pad + l : l));
}

function retStatement(callExpr: string, kind: FfiKind, ownedTemps: string[] = []): string {
  switch (kind) {
    case "void":
      return `${callExpr};`;
    case "boolean":
      return `return (${callExpr}) !== 0;`;
    case "string":
      // The callee may hand back one of the string arguments we created (e.g.
      // an identity function). Releasing it here would double-free once the
      // finally block releases the temporaries, so let the helper compare
      // pointers and skip release for any argument we still own.
      const owned = ownedTemps.length > 0 ? ", " + ownedTemps.join(", ") : "";
      return `return _ffi_ptrToStr(${callExpr}${owned});`;
    default:
      return `return ${callExpr};`;
  }
}

function skippedLines(opts: FfiWrapperOptions): string[] {
  const skipped = opts.skipped ?? [];
  if (skipped.length === 0) return [];
  return [
    "// Skipped exports (not callable through this wrapper):",
    ...skipped.map((s) => `//   - ${s.name}: ${s.reason}`),
    "",
  ];
}

function interfaceBlock(opts: FfiWrapperOptions, name: string): string[] {
  const lines = [`export interface ${name} {`];
  if (opts.bindings.length === 0) {
    lines.push("  // (no bindable exports)");
  }
  for (const b of opts.bindings) {
    const ps = b.params.map((p) => `${p.name ? p.name : "a"}: ${tsTypeFor(p.kind)}`).join(", ");
    lines.push(`  ${b.name}(${ps}): ${tsTypeFor(b.ret.kind)};`);
  }
  lines.push("}");
  lines.push("");
  return lines;
}

// --- Node.js + koffi -------------------------------------------------------

function koffiType(kind: FfiKind, cType: string): string {
  switch (kind) {
    case "number":
      return isDoubleCType(cType) ? "double" : "int";
    case "boolean":
      return "int";
    case "string":
    case "pointer":
      return "void *";
    case "void":
      return "void";
    default:
      return "void *";
  }
}

function generateNodeKoffi(opts: FfiWrapperOptions): string {
  const lines: string[] = [];
  lines.push(...header(opts, "node-koffi"));
  lines.push(...skippedLines(opts));
  lines.push(`import koffi from "koffi";`);
  lines.push(`import { fileURLToPath } from "node:url";`);
  lines.push("");
  lines.push(`const libPath = fileURLToPath(${urlExpression(opts)});`);
  lines.push(`const lib = koffi.load(libPath);`);
  lines.push("");

  const useStrings = opts.bindings.some(
    (b) => b.ret.kind === "string" || b.params.some((p) => p.kind === "string")
  );

  const planned = opts.bindings.map((b, i) => {
    const paramStr = b.params
      .map((p) => `${koffiType(p.kind, p.cType)} ${p.name || "a"}`)
      .join(", ");
    const retType = koffiType(b.ret.kind, b.ret.cType);
    const sig = `${retType} ${b.symbol}(${paramStr})`;
    return planMethod(i, b, `lib.func(${JSON.stringify(sig)})`);
  });

  if (useStrings) {
    lines.push(`const _ffi_newString = lib.func("void *__mini_ts_string_new(const char *s)");`);
    lines.push(`const _ffi_freeString = lib.func("void __mini_ts_string_free(void *s)");`);
    lines.push(`const _ffi_stringData = lib.func("char *__mini_ts_string_data(void *s)");`);
    lines.push(`const _ffi_ptrEq = lib.func("int __mini_ts_ptr_eq(void *a, void *b)");`);
    lines.push("");
    lines.push(`function _ffi_strToPtr(s: string): unknown {`);
    lines.push(`  return _ffi_newString(s);`);
    lines.push(`}`);
    lines.push("");
    lines.push(`function _ffi_ptrToStr(p: unknown, ...owned: unknown[]): string {`);
    lines.push(`  const value = _ffi_stringData(p) as string;`);
    lines.push(`  for (const t of owned) if (_ffi_ptrEq(p, t)) return value;`);
    lines.push(`  _ffi_freeString(p);`);
    lines.push(`  return value;`);
    lines.push(`}`);
    lines.push("");
  }

  for (const c of planned.map((p) => p.constLine).filter((x): x is string => !!x)) {
    lines.push(c);
  }
  if (planned.some((p) => p.constLine)) lines.push("");

  lines.push(...interfaceBlock(opts, `${capitalize(opts.stem)}Api`));
  lines.push(...apiObjectLines(planned, `${capitalize(opts.stem)}Api`));
  lines.push(`// Initialize the mini-tsc runtime inside the shared library (once).`);
  lines.push(`(lib.func("void ${opts.initSymbol}(int argc, char **argv)") as unknown as (argc: number, argv: unknown) => void)(0, null);`);
  lines.push("");
  lines.push(`export default api;`);
  lines.push("");
  return lines.join("\n");
}

// --- Node.js built-in node:ffi ---------------------------------------------

function nodeFfiType(kind: FfiKind, cType: string): string {
  switch (kind) {
    case "number":
      return isDoubleCType(cType) ? "float64" : "int32";
    case "boolean":
      return "int32";
    case "string":
    case "pointer":
      return "pointer";
    case "void":
      return "void";
    default:
      return "pointer";
  }
}

function generateNodeFfi(opts: FfiWrapperOptions): string {
  const lines: string[] = [];
  lines.push(...header(opts, "node-ffi"));
  lines.push(...skippedLines(opts));
  // `toString` converts a raw char* pointer (bigint) to a JS string.
  lines.push(`import { dlopen, toString as ffiToString } from "node:ffi";`);
  lines.push(`import { fileURLToPath } from "node:url";`);
  lines.push("");
  lines.push(`const libPath = fileURLToPath(${urlExpression(opts)});`);

  const defs: string[] = [];
  const useStrings = opts.bindings.some(
    (b) => b.ret.kind === "string" || b.params.some((p) => p.kind === "string")
  );

  for (const b of opts.bindings) {
    const args = b.params.map((p) => JSON.stringify(nodeFfiType(p.kind, p.cType)));
    defs.push(
      `  ${b.symbol}: { arguments: [${args.join(", ")}], return: ${JSON.stringify(nodeFfiType(b.ret.kind, b.ret.cType))} },`
    );
  }
  defs.push(`  ${opts.initSymbol}: { arguments: ["int32", "pointer"], return: "void" },`);
  if (useStrings) {
    defs.push(`  __mini_ts_string_new: { arguments: ["string"], return: "pointer" },`);
    defs.push(`  __mini_ts_string_free: { arguments: ["pointer"], return: "void" },`);
    defs.push(`  __mini_ts_string_data: { arguments: ["pointer"], return: "pointer" },`);
    defs.push(`  __mini_ts_ptr_eq: { arguments: ["pointer", "pointer"], return: "int32" },`);
  }

  lines.push("");
  lines.push(`const { functions } = dlopen(libPath, {`);
  lines.push(...defs);
  lines.push(`});`);
  lines.push("");

  if (useStrings) {
    lines.push(`function _ffi_strToPtr(s: string): bigint {`);
    lines.push(`  return functions.__mini_ts_string_new(s);`);
    lines.push(`}`);
    lines.push("");
    lines.push(`function _ffi_freeString(p: bigint): void {`);
    lines.push(`  functions.__mini_ts_string_free(p);`);
    lines.push(`}`);
    lines.push("");
    lines.push(`function _ffi_ptrToStr(p: bigint, ...owned: bigint[]): string {`);
    lines.push(`  const value = ffiToString(functions.__mini_ts_string_data(p));`);
    lines.push(`  for (const t of owned) if (functions.__mini_ts_ptr_eq(p, t)) return value;`);
    lines.push(`  functions.__mini_ts_string_free(p);`);
    lines.push(`  return value;`);
    lines.push(`}`);
    lines.push("");
  }

  const planned = opts.bindings.map((b, i) =>
    planMethod(i, b, `functions[${JSON.stringify(b.symbol)}]`)
  );

  for (const c of planned.map((p) => p.constLine).filter((x): x is string => !!x)) {
    lines.push(c);
  }
  if (planned.some((p) => p.constLine)) lines.push("");

  lines.push(...interfaceBlock(opts, `${capitalize(opts.stem)}Api`));
  lines.push(...apiObjectLines(planned, `${capitalize(opts.stem)}Api`));
  lines.push(`// Initialize the mini-tsc runtime inside the shared library (once).`);
  lines.push(`functions[${JSON.stringify(opts.initSymbol)}](0, null);`);
  lines.push("");
  lines.push(`export default api;`);
  lines.push("");
  return lines.join("\n");
}

// --- Deno ------------------------------------------------------------------

function denoType(kind: FfiKind, cType: string): string {
  switch (kind) {
    case "number":
      return isDoubleCType(cType) ? "f64" : "i32";
    case "boolean":
      return "i32";
    case "string":
    case "pointer":
      return "pointer";
    case "void":
      return "void";
    default:
      return "pointer";
  }
}

function generateDeno(opts: FfiWrapperOptions): string {
  const lines: string[] = [];
  lines.push(...header(opts, "deno"));
  lines.push(...skippedLines(opts));
  // Deno.dlopen on Windows rejects file:// URLs, so resolve a plain filesystem
  // path via node:url (supported by Deno).
  lines.push(`import { fileURLToPath } from "node:url";`);
  lines.push("");
  lines.push(`const libPath = fileURLToPath(${urlExpression(opts)});`);
  lines.push("");

  const defs: string[] = [];
  const useStrings = opts.bindings.some(
    (b) => b.ret.kind === "string" || b.params.some((p) => p.kind === "string")
  );

  for (const b of opts.bindings) {
    const args = b.params.map((p) => JSON.stringify(denoType(p.kind, p.cType)));
    defs.push(
      `  ${b.symbol}: { parameters: [${args.join(", ")}], result: ${JSON.stringify(denoType(b.ret.kind, b.ret.cType))} },`
    );
  }
  defs.push(`  ${opts.initSymbol}: { parameters: ["i32", "pointer"], result: "void" },`);
  if (useStrings) {
    defs.push(`  __mini_ts_string_new: { parameters: ["buffer"], result: "pointer" },`);
    defs.push(`  __mini_ts_string_free: { parameters: ["pointer"], result: "void" },`);
    defs.push(`  __mini_ts_string_data: { parameters: ["pointer"], result: "pointer" },`);
    defs.push(`  __mini_ts_ptr_eq: { parameters: ["pointer", "pointer"], result: "i32" },`);
  }

  lines.push(`const lib = Deno.dlopen(libPath, {`);
  lines.push(...defs);
  lines.push(`});`);
  lines.push("");

  if (useStrings) {
    lines.push(`const _ffi_encoder = new TextEncoder();`);
    lines.push("");
    lines.push(`function _ffi_strToPtr(s: string): Deno.PointerObject {`);
    lines.push(`  return lib.symbols.__mini_ts_string_new(_ffi_encoder.encode(s + "\\0"));`);
    lines.push(`}`);
    lines.push("");
    lines.push(`function _ffi_freeString(p: Deno.PointerObject): void {`);
    lines.push(`  lib.symbols.__mini_ts_string_free(p);`);
    lines.push(`}`);
    lines.push("");
    lines.push(`function _ffi_ptrToStr(p: Deno.PointerObject, ...owned: Deno.PointerObject[]): string {`);
    lines.push(`  const value = new Deno.UnsafePointerView(lib.symbols.__mini_ts_string_data(p)).getCString();`);
    lines.push(`  for (const t of owned) if (lib.symbols.__mini_ts_ptr_eq(p, t)) return value;`);
    lines.push(`  lib.symbols.__mini_ts_string_free(p);`);
    lines.push(`  return value;`);
    lines.push(`}`);
    lines.push("");
  }

  const planned = opts.bindings.map((b, i) =>
    planMethod(i, b, `lib.symbols[${JSON.stringify(b.symbol)}]`)
  );

  for (const c of planned.map((p) => p.constLine).filter((x): x is string => !!x)) {
    lines.push(c);
  }
  if (planned.some((p) => p.constLine)) lines.push("");

  lines.push(...interfaceBlock(opts, `${capitalize(opts.stem)}Api`));
  lines.push(...apiObjectLines(planned, `${capitalize(opts.stem)}Api`));
  lines.push(`// Initialize the mini-tsc runtime inside the shared library (once).`);
  lines.push(`lib.symbols[${JSON.stringify(opts.initSymbol)}](0, null);`);
  lines.push("");
  lines.push(`export default api;`);
  lines.push("");
  return lines.join("\n");
}

// --- Bun -------------------------------------------------------------------

function bunType(kind: FfiKind, cType: string): string {
  switch (kind) {
    case "number":
      return isDoubleCType(cType) ? "f64" : "i32";
    case "boolean":
      return "i32";
    case "string":
    case "pointer":
      return "ptr";
    case "void":
      return "void";
    default:
      return "ptr";
  }
}

function generateBun(opts: FfiWrapperOptions): string {
  const lines: string[] = [];
  lines.push(...header(opts, "bun"));
  lines.push(...skippedLines(opts));
  lines.push(`import { dlopen, FFIType } from "bun:ffi";`);
  lines.push(`import { fileURLToPath } from "node:url";`);
  lines.push("");
  lines.push(`const libPath = fileURLToPath(${urlExpression(opts)});`);
  lines.push("");

  const defs: string[] = [];
  const useStrings = opts.bindings.some(
    (b) => b.ret.kind === "string" || b.params.some((p) => p.kind === "string")
  );

  for (const b of opts.bindings) {
    const args = b.params.map((p) => `FFIType.${bunType(p.kind, p.cType)}`);
    defs.push(
      `  ${b.symbol}: { args: [${args.join(", ")}], returns: FFIType.${bunType(b.ret.kind, b.ret.cType)} },`
    );
  }
  defs.push(`  ${opts.initSymbol}: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.void },`);
  if (useStrings) {
    defs.push(`  __mini_ts_string_new: { args: [FFIType.cstring], returns: FFIType.ptr },`);
    defs.push(`  __mini_ts_string_free: { args: [FFIType.ptr], returns: FFIType.void },`);
    defs.push(`  __mini_ts_string_data: { args: [FFIType.ptr], returns: FFIType.cstring },`);
    defs.push(`  __mini_ts_ptr_eq: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },`);
  }

  lines.push(`const lib = dlopen(libPath, {`);
  lines.push(...defs);
  lines.push(`});`);
  lines.push("");

  if (useStrings) {
    lines.push(`function _ffi_strToPtr(s: string): number {`);
    lines.push(`  return lib.symbols.__mini_ts_string_new(s) as number;`);
    lines.push(`}`);
    lines.push("");
    lines.push(`function _ffi_freeString(p: number): void {`);
    lines.push(`  lib.symbols.__mini_ts_string_free(p);`);
    lines.push(`}`);
    lines.push("");
    lines.push(`function _ffi_ptrToStr(p: number, ...owned: number[]): string {`);
    lines.push(`  const value = lib.symbols.__mini_ts_string_data(p) as string;`);
    lines.push(`  for (const t of owned) if (lib.symbols.__mini_ts_ptr_eq(p, t)) return value;`);
    lines.push(`  lib.symbols.__mini_ts_string_free(p);`);
    lines.push(`  return value;`);
    lines.push(`}`);
    lines.push("");
  }

  const planned = opts.bindings.map((b, i) =>
    planMethod(i, b, `lib.symbols[${JSON.stringify(b.symbol)}]`)
  );

  for (const c of planned.map((p) => p.constLine).filter((x): x is string => !!x)) {
    lines.push(c);
  }
  if (planned.some((p) => p.constLine)) lines.push("");

  lines.push(...interfaceBlock(opts, `${capitalize(opts.stem)}Api`));
  lines.push(...apiObjectLines(planned, `${capitalize(opts.stem)}Api`));
  lines.push(`// Initialize the mini-tsc runtime inside the shared library (once).`);
  lines.push(`lib.symbols[${JSON.stringify(opts.initSymbol)}](0, 0);`);
  lines.push("");
  lines.push(`export default api;`);
  lines.push("");
  return lines.join("\n");
}
