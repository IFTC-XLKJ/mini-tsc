import * as ts from "typescript";
import * as path from "path";
import * as fs from "fs";
import { execSync } from "child_process";
import { parseTypeScript } from "../parser/ts-parser.js";
import { TypeMapper } from "../types/type-mapper.js";
import { ModuleResolver, type ModuleGraph, type ModuleInfo } from "../modules/module-resolver.js";
import { ModuleInitializer } from "../modules/module-init.js";
import { SymbolMangler } from "../modules/symbol-mangler.js";
import { AstVisitor, type VisitorContext, type IScopeStack } from "../visitor/ast-visitor.js";
import { CEmitter, type EmitFile, type CNode, type TranspilationUnit } from "../codegen/c-emitter.js";
import { StatementEmitter } from "../codegen/statement-emitter.js";
import { getBuiltinModule, type BuiltinModule } from "../builtins/registry.js";
import {
  analyzeFeatureUsage,
  generateFeaturesHeader,
  wrapFunctionsWithFeatureGuards,
  allBuiltinCNames,
  type FeatureUsage,
} from "./feature-usage.js";
import {
  collectFfiBindings,
  ffiShimNeeded,
  generateFfiShimC,
  generateFfiWrapper,
  FFI_RUNTIME_SUFFIX,
  type FfiBinding,
  type FfiRuntime,
  type FfiSkipped,
} from "../codegen/ffi-bindings.js";

/** Optional binary metadata from app.json `build` (name, icon, version info, …). */
export interface AppBuildMetadata {
  /** Display / product name (FileDescription ProductName). */
  name?: string;
  /** Output binary base name without extension. */
  productName?: string;
  /** Absolute or project-relative path to .ico (Windows). */
  icon?: string;
  description?: string;
  author?: string;
  company?: string;
  copyright?: string;
  version?: string;
  /** Directory containing app.json (for resolving relative icon paths). */
  appDir?: string;
  /** Static assets directory to bundle next to the executable. */
  assetsDir?: string;
  /** Hide the terminal / console window (Windows GUI subsystem). */
  gui?: boolean;
}

export interface CompilerOptions {
  entry: string;
  output?: string;
  outDir?: string;
  target?: "windows" | "linux";
  shared?: boolean;
  runtime?: boolean;
  verbose?: boolean;
  keepC?: boolean;
  clangArgs?: string[];
  projectRoot?: string;
  /** From app.json `build` — embedded into the native binary when supported. */
  appBuild?: AppBuildMetadata;
  /** Compile a zip archive of the build output after linking. */
  zip?: boolean;
  /** Generate TypeScript binding wrappers for these runtimes (shared libraries only). */
  ffiTargets?: FfiRuntime[];
}

export interface CompilerResult {
  success: boolean;
  files: EmitFile[];
  diagnostics: string[];
  verbose: string[];
  outputPath?: string;
  zipPath?: string;
  /** Generated libxxx-<runtime>.ts wrapper paths, when FFI targets were requested. */
  wrapperPaths?: string[];
}

/** Simple scope stack for variable resolution */
class ScopeStack implements IScopeStack {
  private scopes: Map<string, any>[] = [new Map()];

  push(): void {
    this.scopes.push(new Map());
  }

  pop(): void {
    this.scopes.pop();
  }

  declare(name: string, type: any): void {
    const current = this.scopes[this.scopes.length - 1];
    current.set(name, type);
  }

  lookup(name: string): any {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const val = this.scopes[i].get(name);
      if (val !== undefined) return val;
    }
    return undefined;
  }
}

export class CompilerDriver {
  private mangler = new SymbolMangler();

  async compile(options: CompilerOptions): Promise<CompilerResult> {
    const diagnostics: string[] = [];
    const verbose: string[] = [];
    const projectRoot = options.projectRoot || process.cwd();

    // 1. Parse TypeScript
    const entryPath = path.resolve(options.entry);
    const { program, checker, sourceFiles, diagnostics: parseDiags } =
      parseTypeScript(entryPath);

    for (const diag of parseDiags) {
      diagnostics.push(ts.flattenDiagnosticMessageText(diag.messageText, "\n"));
    }

    if (diagnostics.length > 0) {
      return { success: false, files: [], diagnostics, verbose: [] };
    }

    // 2. Build module graph
    const moduleResolver = new ModuleResolver();
    const graph = moduleResolver.buildGraph(sourceFiles, checker);

    // 3. Initialize components
    const typeMapper = new TypeMapper(checker);
    const moduleInit = new ModuleInitializer();
    const cEmitter = new CEmitter();

    // 4. Visit AST for each source file (emit after usage analysis)
    const allFiles: EmitFile[] = [];
    const allUnits: TranspilationUnit[] = [];
    const usedBuiltins = new Set<string>();
    const unitModuleInfos: { unit: TranspilationUnit; moduleInfo: ModuleInfo }[] = [];

    for (const filePath of graph.sortedOrder) {
      const sourceFile = sourceFiles.find(
        sf => sf.fileName === filePath || sf.fileName.endsWith(filePath)
      );
      if (!sourceFile) continue;

      if (options.verbose) {
        verbose.push(`Transpiling: ${filePath}`);
      }

      // Visit AST
      const visitorCtx: VisitorContext = {
        checker,
        program,
        typeMapper,
        moduleResolver: graph,
        mangler: this.mangler,
        currentFile: filePath,
        scope: new ScopeStack(),
        output: [],
      };

      const visitor = new AstVisitor(visitorCtx);
      const unit = visitor.visitSourceFile(sourceFile);
      allUnits.push(unit);

      // Track used builtins (import-based + global identifier usage like process.stdout)
      const moduleNode = graph.nodes.get(filePath);
      if (moduleNode) {
        for (const builtin of moduleNode.usedBuiltins) {
          usedBuiltins.add(builtin);
        }
      }
      const globalBuiltins = ["fs", "path", "process", "os", "http", "net", "child_process", "events", "readline", "assert", "crypto", "worker_threads", "chalk", "sqlite", "ffi", "webview", "uuid", "ctype", "mouse", "quickjs", "7zip", "ffmpeg"];
      for (const builtin of globalBuiltins) {
        if (cEmitter.unitUsesBuiltin(unit, builtin)) {
          usedBuiltins.add(builtin);
        }
      }

      // Build module info
      const exports = moduleNode?.exports || [];

      // If this is the entry file and has a main function, ensure it's exported
      const isEntryFile = filePath === graph.sortedOrder[graph.sortedOrder.length - 1] ||
                          !graph.sortedOrder.some(f => {
                            const node = graph.nodes.get(f);
                            return node?.imports.includes(filePath);
                          });

      if (isEntryFile) {
        // Check if main function exists and is not already exported
        const hasMainExport = exports.some(e => e.name === "main");
        if (!hasMainExport) {
          // Add entry to exports (renamed from main to avoid conflict with C's main)
          const moduleName = this.filePathToModuleName(filePath);
          exports.push({
            name: "entry",
            isDefault: false,
            isType: false,
            mangledName: `${moduleName}_entry`,
          });
        }
      }

      const moduleInfo: ModuleInfo = {
        filePath,
        exports,
        imports: moduleNode?.imports.map(i => ({
          filePath: i,
          symbols: [],
        })) || [],
      };

      unitModuleInfos.push({ unit, moduleInfo });
    }

    // 4b. Tree-shake: analyze which modules/methods/features are actually used
    // Always include `process` so main() can call node_process_set_argv.
    usedBuiltins.add("process");
    const featureUsage = analyzeFeatureUsage(allUnits, usedBuiltins);
    // Merge import-based modules into usage
    for (const b of usedBuiltins) featureUsage.modules.add(b);

    // webview.c uses ts_value_is_promise from promise.c — ensure feature flag is set
    if (featureUsage.modules.has("webview")) {
      featureUsage.features.add("promise");
    }

    if (options.verbose) {
      verbose.push(
        `Tree-shake modules: ${[...featureUsage.modules].sort().join(", ") || "(none)"}`,
      );
      verbose.push(
        `Tree-shake features: ${[...featureUsage.features].sort().join(", ") || "(none)"}`,
      );
      verbose.push(
        `Tree-shake methods: ${featureUsage.methods.size} symbol(s)`,
      );
    }

    // Emit C only after we know which builtin headers to include
    cEmitter.setUsedBuiltinModules(featureUsage.modules);
    const sharedWin =
      (options.target || process.platform) === "win32" || options.target === "windows";
    cEmitter.setShared(!!options.shared, sharedWin);
    for (const { unit, moduleInfo } of unitModuleInfos) {
      allFiles.push(...cEmitter.emitUnit(unit, moduleInfo));
    }

    // 5. Generate runtime header + per-program feature flags
    allFiles.push(...this.generateRuntimeFiles(featureUsage));

    // 6. Generate builtin C files for used Node modules only (method-level guards).
    // Special-case: if `process` is only needed for set_argv (main always calls it),
    // emit a 3-line stub instead of the full node_process.c unit.
    const processOnlyArgv =
      featureUsage.modules.has("process") &&
      [...featureUsage.methods].every(
        m => m === "node_process_set_argv" || !m.startsWith("node_process_"),
      ) &&
      featureUsage.methods.has("node_process_set_argv") &&
      ![...featureUsage.methods].some(
        m => m.startsWith("node_process_") && m !== "node_process_set_argv",
      );

    for (const builtinName of featureUsage.modules) {
      if (builtinName === "process" && processOnlyArgv) {
        allFiles.push({
          path: "node_process_stub.c",
          content: [
            '#include "runtime.h"',
            "void node_process_set_argv(int argc, char** argv) { (void)argc; (void)argv; }",
            "",
          ].join("\n"),
          kind: "c",
        });
        continue;
      }
      const builtin = getBuiltinModule(builtinName);
      if (builtin) {
        allFiles.push(...this.generateBuiltinFiles(builtin, featureUsage, projectRoot, options));
      }
    }

    // 7. Generate module init code
    const initCode = moduleInit.generateInitSequence(graph);
    allFiles.push({
      path: "module_init.c",
      content: initCode,
      kind: "c",
    });

    // 8. Generate main.c
    // Find the entry unit for try/catch detection
    const entryFilePath = graph.sortedOrder[graph.sortedOrder.length - 1];
    const entryUnit = allUnits.find(u => u.filePath === entryFilePath);
    const mainCode = this.generateMainC(graph, options, entryUnit, featureUsage);
    allFiles.push({
      path: "main.c",
      content: mainCode,
      kind: "c",
    });

    // 8b. Collect FFI bindings for runtime wrappers (--node/--deno/--bun with --shared)
    const ffiTargets: FfiRuntime[] = options.shared ? options.ffiTargets ?? [] : [];
    let ffiBindings: FfiBinding[] = [];
    let ffiSkipped: FfiSkipped[] = [];
    if (ffiTargets.length > 0) {
      const entrySourceFile = sourceFiles.find(
        sf => sf.fileName === entryFilePath || sf.fileName.endsWith(entryFilePath)
      );
      const entryInfo = unitModuleInfos.find(u => u.unit.filePath === entryFilePath);
      if (entrySourceFile && entryInfo) {
        const collected = collectFfiBindings(
          entrySourceFile,
          checker,
          entryInfo.moduleInfo.exports,
          entryUnit
        );
        ffiBindings = collected.bindings;
        ffiSkipped = collected.skipped;
        for (const s of ffiSkipped) {
          verbose.push(`FFI wrapper: skipped ${s.name} (${s.reason})`);
        }
        if (ffiShimNeeded(ffiBindings)) {
          allFiles.push({ path: "ffi_shim.c", content: generateFfiShimC(), kind: "c" });
        }
      } else {
        verbose.push("FFI wrapper: entry module not found; no bindings generated");
      }
    }

    // 9. Write files and invoke clang if output path specified
    const wrapperPaths: string[] = [];
    if (options.output) {
      try {
        await this.writeAndCompile(allFiles, options, featureUsage);
        if (ffiTargets.length > 0) {
          const initSymbol = `${this.filePathToModuleName(entryFilePath)}_init_library`;
          wrapperPaths.push(
            ...this.writeFfiWrappers(options, ffiTargets, ffiBindings, ffiSkipped, initSymbol)
          );
        }
      } catch (e: any) {
        diagnostics.push(`clang error: ${e.message || e}`);
      }
    }

    // Compute output executable path
    let outputPath: string | undefined;
    const outBase = options.output
      ? (options.appBuild?.productName && (options.output === "output")
        ? options.appBuild.productName
        : options.output)
      : undefined;
    const outDir = options.outDir || "./out";
    const isWindows = (options.target || process.platform) === "win32" || options.target === "windows";
    const outExt = options.shared
      ? (isWindows ? ".dll" : ".so")
      : (isWindows ? ".exe" : "");
    if (outBase) {
      if (path.isAbsolute(outBase)) {
        outputPath = outBase + outExt;
      } else {
        outputPath = path.join(outDir, outBase + outExt);
      }
    }

    // 10. Optionally zip the build output
    let zipPath: string | undefined;
    if (options.zip && outputPath) {
      const outDirAbs = path.resolve(outDir);
      zipPath = path.join(path.dirname(outDirAbs), (outBase || "output") + ".zip");
      // Remove stale zip so tools don't fail with "file in use"
      if (fs.existsSync(zipPath)) {
        try {
          fs.unlinkSync(zipPath);
        } catch {
          // Ignore — zip tool may overwrite; failing here is non-fatal
        }
      }
      try {
        this.zipDirectory(outDirAbs, zipPath);
      } catch (e: any) {
        diagnostics.push(`zip error: ${e.message || e}`);
      }
    }

    return { success: diagnostics.length === 0, files: allFiles, diagnostics, verbose, outputPath, zipPath, wrapperPaths };
  }

  private generateRuntimeFiles(usage: FeatureUsage): EmitFile[] {
    return [
      {
        path: "runtime.h",
        content: this.getRuntimeHeader(usage),
        kind: "h",
      },
      {
        path: "ts_features.h",
        content: generateFeaturesHeader(usage),
        kind: "h",
      },
    ];
  }

  private getRuntimeHeader(_usage?: FeatureUsage): string {
    // Declarations for optional features stay present (cheap); bodies in
    // runtime.c / builtins.c are gated via TS_NEED_* from ts_features.h.
    return `#ifndef TS_RUNTIME_H
#define TS_RUNTIME_H

#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>
#include <setjmp.h>

/* CommonJS module globals (defined in generated main.c) */
extern char* __ts_dirname;
extern char* __ts_filename;

/* Value type — tagged union */
typedef enum {
  TAG_NUMBER, TAG_STRING, TAG_BOOLEAN, TAG_NULL,
  TAG_OBJECT, TAG_ARRAY, TAG_FUNCTION, TAG_SYMBOL
} ValueTag;

typedef struct Value {
  ValueTag tag;
  union {
    double number;
    int boolean;
    struct TSString* string;
    void* object;
    struct TSArray* array;
    void* function;
    int symbol;
  } as;
} Value;

/* TSString */
typedef struct TSString {
  int32_t refcount;
  int32_t length;
  char* data;
} TSString;

TSString* ts_string_new(const char* cstr);
TSString* ts_string_new_len(const char* data, int32_t len);
TSString* ts_string_concat(TSString* a, TSString* b);
TSString* ts_string_append(TSString* a, TSString* b);
TSString* ts_string_append_char(TSString* a, char c);
int ts_string_equals(TSString* a, TSString* b);
TSString* ts_number_to_string(double n);
char ts_string_char_at(TSString* s, int32_t index);
void ts_string_free(TSString* s);
int ts_string_index_of(TSString* haystack, TSString* needle);
TSString* ts_string_substring(TSString* s, int32_t start, int32_t end);
TSString* ts_string_to_lower(TSString* s);
TSString* ts_string_to_upper(TSString* s);
TSString* ts_string_trim(TSString* s);
int ts_string_starts_with(TSString* s, TSString* prefix);
int ts_string_ends_with(TSString* s, TSString* suffix);
int ts_string_includes(TSString* haystack, TSString* needle);
TSString* ts_string_replace(TSString* s, TSString* search, TSString* replacement);

/* TSArray */
typedef struct TSArray {
  int32_t refcount;
  int32_t length;
  int32_t capacity;
  Value* items;
} TSArray;

TSArray* ts_array_new(void);
TSArray* ts_array_from_values(Value* values, int32_t count);
void ts_array_push(TSArray* arr, Value val);
Value ts_array_get(TSArray* arr, int32_t index);
void ts_array_set(TSArray* arr, int32_t index, Value val);
int32_t ts_array_index_of(TSArray* arr, Value val);
void ts_array_free(TSArray* arr);
TSArray* ts_array_filter(TSArray* arr, int (*predicate)(Value));
TSArray* ts_array_map(TSArray* arr, Value (*fn)(Value));
TSString* ts_array_join(TSArray* arr, TSString* separator);
Value ts_array_reduce(TSArray* arr, Value (*fn)(Value, Value), Value init);
void ts_array_foreach(TSArray* arr, void (*callback)(Value));
int ts_array_some(TSArray* arr, int (*predicate)(Value));
int ts_array_every(TSArray* arr, int (*predicate)(Value));
Value ts_array_find(TSArray* arr, int (*predicate)(Value));
TSArray* ts_string_split(TSString* s, TSString* separator);

/* TSHashMap */
typedef struct HashEntry {
  TSString* key;
  Value value;
  int occupied;
} HashEntry;

struct TSHashMap {
  int32_t refcount;
  int32_t size;
  int32_t capacity;
  HashEntry* entries;
};

typedef struct TSHashMap TSHashMap;
TSHashMap* ts_hashmap_new(void);
void ts_hashmap_set(TSHashMap* map, TSString* key, Value val);
Value ts_hashmap_get(TSHashMap* map, TSString* key);
int ts_hashmap_has(TSHashMap* map, TSString* key);
TSString* ts_hashmap_to_string(TSHashMap* map);
void ts_hashmap_for_each(TSHashMap* map, void (*callback)(TSString* key, Value value, void* ctx), void* ctx);
int32_t ts_hashmap_count(TSHashMap* map);
void ts_hashmap_free(TSHashMap* map);

/* Closure */
typedef struct Closure {
  void* function_ptr;
  Value* captured_vars;
  int32_t captured_count;
} Closure;

Closure* ts_closure_new(void* fn, Value* captures, int32_t count);
Value ts_closure_call(Closure* closure, Value* args, int32_t arg_count);
void ts_closure_free(Closure* closure);

/* Garbage collector — automatic mark-sweep + refcount immediate free */
typedef enum {
  GC_KIND_RAW = 0,
  GC_KIND_STRING,
  GC_KIND_ARRAY,
  GC_KIND_HASHMAP,
  GC_KIND_CLOSURE,
  GC_KIND_PROMISE
} GcKind;

void  ts_gc_init(void);
void  ts_gc_set_stack_bottom(void* bottom);
void  ts_gc_set_threshold(size_t bytes);
void* ts_gc_alloc(size_t size);
void* ts_gc_alloc_kind(size_t size, GcKind kind);
void  ts_gc_free_object(void* ptr);
int   ts_gc_is_managed(void* ptr);
void  ts_gc_collect(void);
void  ts_gc_maybe_collect(void);
void  ts_gc_maybe_collect_idle(void);
void  ts_gc_add_root(void** slot);
void  ts_gc_remove_root(void** slot);
size_t ts_gc_allocated_bytes(void);
size_t ts_gc_object_count(void);
size_t ts_gc_collect_count(void);

/* Value constructors */
Value ts_value_number(double n);
Value ts_value_string(TSString* s);
Value ts_value_boolean(int b);
Value ts_value_null(void);
Value ts_value_undefined(void);
Value ts_value_array(TSArray* arr);
Value ts_value_object(void* obj);
Value ts_value_function(void* fn);

/* Type coercion */
double ts_to_number(Value val);
TSString* ts_to_string(Value val);
int ts_to_boolean(Value val);
TSString* ts_inspect(Value val);

/* Builtin functions */
void ts_console_log(Value val);
void ts_console_info(Value val);
void ts_console_warn(Value val);
void ts_console_error(Value val);
void ts_console_time(TSString* label);
void ts_console_time_end(TSString* label);

/* Timers */
double ts_set_timeout(Value callback, Value delayMs, Value* args, int argc);
double ts_set_interval(Value callback, Value delayMs, Value* args, int argc);
void ts_clear_timeout(Value id);
void ts_clear_interval(Value id);
void ts_timers_run(void);
int ts_timers_pending(void);
int ts_timers_poll(void);

/* Browser-like dialogs */
void ts_alert(Value message);
int ts_confirm(Value message);
Value ts_prompt(Value message);

Value ts_typeof(Value val);
void ts_throw(Value val);

/* Error */
Value ts_error_new(TSString* message);

/* Promise + async I/O */
#define PROMISE_TAG 0x50524F4D

typedef enum {
  PROMISE_PENDING = 0,
  PROMISE_FULFILLED = 1,
  PROMISE_REJECTED = 2
} PromiseState;

typedef struct TSPromise {
  int32_t type_tag;
  int32_t refcount;
  PromiseState state;
  Value result;
  Value onFulfilled;
  Value onRejected;
  Value onFinally;
  struct TSPromise* then_promise;
} TSPromise;

#define PROMISE_RESOLVE_TAG 0x50525356
typedef struct {
  int32_t type_tag;
  TSPromise* promise;
  int is_reject;
} PromiseResolver;

Value ts_promise_new(void);
Value ts_promise_resolve(Value p, Value v);
Value ts_promise_reject(Value p, Value err);
Value ts_promise_then(Value p, Value onFulfilled, Value onRejected);
Value ts_promise_catch(Value p, Value onRejected);
Value ts_promise_finally(Value p, Value onFinally);
Value ts_await(Value p);
int ts_value_is_promise(Value v);
Value Promise_constructor(Value executor);

typedef void (*TsJobFn)(void* userdata);
typedef struct TsJob {
  TsJobFn work;
  TsJobFn complete;
  void* userdata;
  struct TsJob* next;
} TsJob;

void ts_thread_pool_init(void);
void ts_thread_pool_submit(TsJob* job);
void ts_thread_pool_shutdown(void);
int ts_jobs_pending(void);
int ts_completion_poll(void);
void ts_completion_wait(int timeout_ms);
void ts_async_run(void);
int ts_async_pending(void);

/* Math builtins */
double ts_math_random(void);
double ts_math_floor(double x);
double ts_math_ceil(double x);
double ts_math_round(double x);
double ts_math_abs(double x);
double ts_math_sqrt(double x);
double ts_math_pow(double base, double exp);
double ts_math_max(double a, double b);
double ts_math_min(double a, double b);
double ts_math_log(double x);
double ts_math_log2(double x);
double ts_math_log10(double x);
double ts_math_sin(double x);
double ts_math_cos(double x);
double ts_math_tan(double x);
double ts_math_asin(double x);
double ts_math_acos(double x);
double ts_math_atan(double x);
double ts_math_atan2(double y, double x);

/* Date */
typedef struct {
  double timestamp;
} Date;

double date_now_ts(void);

/* Buffer */
typedef struct {
  int32_t type_tag;  /* 0x42554646 = 'BUFF' */
  uint8_t* data;
  int32_t length;
  int32_t capacity;
} Buffer;

#define BUFFER_TAG 0x42554646

Value ts_buffer_new(int32_t size);
Value ts_buffer_from_string(TSString* str);
Value ts_buffer_from_array(TSArray* arr);
Value ts_buffer_alloc(int32_t size);
Value ts_buffer_allocUnsafe(int32_t size);
Value ts_buffer_concat(Value* buffers, int32_t count);
int32_t ts_buffer_length(Value buf);
uint8_t ts_buffer_readUInt8(Value buf, int32_t offset);
void ts_buffer_writeUInt8(Value buf, int32_t offset, uint8_t value);
Value ts_buffer_slice(Value buf, int32_t start, int32_t end);
TSString* ts_buffer_toString_utf8(Value buf);
TSString* ts_buffer_toString_hex(Value buf);
TSString* ts_buffer_toString_base64(Value buf);
int ts_buffer_isBuffer(Value val);
double date_parse_ts(TSString* str);
int32_t date_getFullYear_ts(double ts);
int32_t date_getMonth_ts(double ts);
int32_t date_getDate_ts(double ts);
int32_t date_getDay_ts(double ts);
int32_t date_getHours_ts(double ts);
int32_t date_getMinutes_ts(double ts);
int32_t date_getSeconds_ts(double ts);
int32_t date_getMilliseconds_ts(double ts);
double date_getTime_ts(double ts);
TSString* date_toISOString_ts(double ts);
TSString* date_toDateString_ts(double ts);
TSString* date_toTimeString_ts(double ts);
TSString* date_toLocaleString_ts(double ts);
double ts_date_now(void);

/* Number parsing */
double ts_parse_int(TSString* str, int radix);
double ts_parse_float(TSString* str);

/* Base conversion */
TSString* ts_convert_base(TSString* value, int fromBase, int toBase);

/* Utility */
int ts_is_nan(double x);
int ts_is_finite(double x);

/* JSON */
Value ts_json_parse(TSString* json);
TSString* ts_json_stringify(Value val);
TSString* ts_json_stringify_indent(Value val, int indent);
int ts_json_is_raw_json(Value val);
Value ts_json_raw_json(TSString* raw);

/* Fetch Request options */
typedef struct {
  TSString* method;
  TSHashMap* headers;
  TSString* body;
} FetchRequest;

/* Fetch Response object */
typedef struct {
  int32_t type_tag;  /* 0x46455443 = 'FETCH' */
  int32_t status;
  TSString* statusText;
  TSString* body;
  TSHashMap* headers;
  TSString* url;
  void* stream;
  int body_complete;
} FetchResponse;

#define FETCH_RESPONSE_TAG 0x46455443
#define FETCH_STREAM_TAG   0x5354524D
#define FETCH_READER_TAG   0x52445252

/* Fetch functions */
Value ts_fetch(TSString* url, Value options);
Value ts_fetch_response(Value response);
Value ts_fetch_clone(Value response);
TSString* ts_fetch_text(Value response);
Value ts_fetch_json(Value response);
double ts_fetch_response_status(Value response);
TSString* ts_fetch_response_statusText(Value response);
TSString* ts_fetch_response_url(Value response);
Value ts_fetch_response_headers(Value response);
Value ts_fetch_response_body(Value response);
Value ts_fetch_body_get_reader(Value body);
Value ts_fetch_reader_read(Value reader);

/* Web Response constructor + streaming body (server chunked responses) */
#define STREAM_BODY_TAG 0x53424F44
typedef struct StreamBody {
  int32_t type_tag;
  TSArray* chunks;
  int delay_ms;
} StreamBody;
Value ts_response_new(Value body, Value init);
int  ts_response_is_stream(Value response);
StreamBody* ts_response_stream_body(Value response);
Value ts_writable_stream_new(void);
Value ts_writable_stream_get_writer(Value stream);
Value ts_writable_stream_write(Value writer, Value chunk);
Value ts_writable_stream_close(Value writer);
Value ts_value_call0(Value v);

/* WebSocket / WebSocketServer */
#define WEBSOCKET_TAG        0x57534F43
#define WEBSOCKET_SERVER_TAG 0x57535356
#define WS_CONNECTING 0
#define WS_OPEN       1
#define WS_CLOSING    2
#define WS_CLOSED     3
typedef struct WebSocket {
  int32_t type_tag;
  int fd;
  int readyState;
  int is_server;
  Value onopen;
  Value onmessage;
  Value onerror;
  Value onclose;
  TSHashMap* listeners;
  TSString* url;
  char* recv_buf;
  int recv_len;
  int recv_cap;
  int handshake_done;
  struct WebSocket* next;
} WebSocket;
Value ts_websocket_new(TSString* url);
Value ts_websocket_server_new(void);
int  ts_websocket_is(Value v);
int  ts_websocket_server_is(Value v);
WebSocket* ts_websocket_from_value(Value v);
Value ts_websocket_send(Value ws, Value data);
Value ts_websocket_close(Value ws, Value code, Value reason);
double ts_websocket_readyState(Value ws);
Value ts_websocket_set_handler(Value ws, TSString* name, Value fn);
Value ts_websocket_get_handler(Value ws, TSString* name);
Value ts_websocket_add_event_listener(Value ws, TSString* type, Value fn);
Value ts_websocket_remove_event_listener(Value ws, TSString* type, Value fn);
void ts_websocket_http_upgrade(int client_fd, FetchResponse* fr,
                               const char* initial_req, int initial_len);
int  ts_websocket_pending(void);
void ts_websocket_poll(void);
#define BOUND_FN_TAG 0x42464E00
typedef struct {
  int32_t type_tag;
  void* fn;
  Value caps[4];
  int ncaps;
} BoundFn;
Value ts_bind_function(void* fn, Value* caps, int ncaps);
Value ts_value_call(Value callee, Value* args, int argc);

/* Headers constructor */
Value ts_headers(void);
Value ts_headers_from_object(TSHashMap* obj);
void ts_headers_set(Value headers, TSString* key, TSString* value);

/* Blob */
typedef struct {
  int32_t type_tag;  /* 0x424C4F42 = 'BLOB' */
  TSString* data;
  TSString* type;
} Blob;

#define BLOB_TAG 0x424C4F42

Value ts_blob_new(void);
Value ts_blob_from_string(TSString* data, TSString* type);
TSString* ts_blob_text(Value blob);
double ts_blob_size(Value blob);
TSString* ts_blob_type(Value blob);

/* URL */
typedef struct {
  int32_t type_tag;  /* 0x55524C20 = 'URL ' */
  TSString* href;
  TSString* protocol;
  TSString* host;
  TSString* hostname;
  TSString* port;
  TSString* pathname;
  TSString* search;
  TSString* hash;
  TSString* origin;
} Url;

#define URL_TAG 0x55524C20

Value ts_url_new(TSString* urlStr);
TSString* ts_url_href(Value url);
TSString* ts_url_protocol(Value url);
TSString* ts_url_host(Value url);
TSString* ts_url_hostname(Value url);
TSString* ts_url_port(Value url);
TSString* ts_url_pathname(Value url);
TSString* ts_url_search(Value url);
TSString* ts_url_hash(Value url);
TSString* ts_url_toString(Value url);

/* Type extraction helpers */
#define TS_EXTRACT_STRING(val) ((val).tag == TAG_STRING ? (val).as.string : ts_to_string(val))
#define TS_EXTRACT_NUMBER(val) ((val).tag == TAG_NUMBER ? (val).as.number : ts_to_number(val))
#define TS_EXTRACT_BOOLEAN(val) ((val).tag == TAG_BOOLEAN ? (val).as.boolean : ts_to_boolean(val))

/* Error handling (setjmp/longjmp) */
typedef struct {
  jmp_buf jump_buffer;
  Value error_value;
} TsErrorContext;

extern TsErrorContext _ts_current_error;

#define TS_TRY if (setjmp(_ts_current_error.jump_buffer) == 0)
#define TS_CATCH else
#define TS_THROW(val) do { _ts_current_error.error_value = val; longjmp(_ts_current_error.jump_buffer, 1); } while(0)

#endif /* TS_RUNTIME_H */
`;
  }

  private generateBuiltinFiles(
    builtin: BuiltinModule,
    usage: FeatureUsage,
    projectRoot: string,
    options?: CompilerOptions,
  ): EmitFile[] {
    const files: EmitFile[] = [];

    // webview: Windows uses WebView2 (node_webview.c), Linux uses WebKitGTK (node_webkit.c).
    // Emit paths stay node_webview.* so generated #include "node_webview.h" keeps working.
    let cSourceFile = builtin.cSourceFile;
    let headerFile = builtin.headerFile;
    const emitCPath = builtin.cSourceFile;
    const emitHPath = builtin.headerFile;
    if (builtin.name === "webview") {
      const isWindows =
        (options?.target || process.platform) === "win32" ||
        options?.target === "windows";
      if (!isWindows) {
        cSourceFile = "node_webkit.c";
        headerFile = "node_webkit.h";
      }
    }

    // Read the pre-written C source file
    const srcPath = path.join(projectRoot, "runtime", "src", "builtins", cSourceFile);
    const headerPath = path.join(projectRoot, "runtime", "src", "builtins", headerFile);

    try {
      const srcExists = fs.existsSync(srcPath);
      const headerExists = fs.existsSync(headerPath);

      if (srcExists) {
        let content = fs.readFileSync(srcPath, "utf-8") as string;
        // Linux webkit backend includes node_webkit.h; rewrite so emit path matches.
        if (cSourceFile === "node_webkit.c") {
          content = content.replace(
            /#include\s+"node_webkit\.h"/,
            '#include "node_webview.h"',
          );
        }
        // Ensure ts_features.h is included for method-level guards
        if (!content.includes("ts_features.h")) {
          content = content.replace(
            /#include\s+"node_[^"]+\.h"/,
            (m) => `${m}\n#include "ts_features.h"`,
          );
        }
        // Wrap each known builtin function with #if TS_NEED_<cName>
        content = wrapFunctionsWithFeatureGuards(content, allBuiltinCNames());
        files.push({
          path: emitCPath,
          content,
          kind: "c",
        });
      } else {
        // Generate stubs when source file doesn't exist (e.g. running from subdirectory)
        files.push({
          path: emitCPath,
          content: this.generateBuiltinStub(builtin, usage),
          kind: "c",
        });
      }
      if (headerExists) {
        // Header: only declare methods that are used (smaller + clearer)
        const original = fs.readFileSync(headerPath, "utf-8") as string;
        files.push({
          path: emitHPath,
          content: this.filterBuiltinHeader(original, builtin, usage),
          kind: "h",
        });
      } else {
        // Generate header stub when header doesn't exist
        files.push({
          path: emitHPath,
          content: this.generateBuiltinHeaderStub(builtin, usage),
          kind: "h",
        });
      }
    } catch {
      // If files don't exist, generate stubs for used methods only
      files.push({
        path: emitCPath,
        content: this.generateBuiltinStub(builtin, usage),
        kind: "c",
      });
      files.push({
        path: emitHPath,
        content: this.generateBuiltinHeaderStub(builtin, usage),
        kind: "h",
      });
    }

    return files;
  }

  /** Keep only used function declarations in a node_*.h header. */
  private filterBuiltinHeader(header: string, builtin: BuiltinModule, usage: FeatureUsage): string {
    const lines = header.split(/\r?\n/);
    const out: string[] = [];
    for (const line of lines) {
      // Match declarations like: Value node_fs_readFileSync(...);
      const m = line.match(/\b(node_[a-zA-Z0-9_]+)\s*\(/);
      if (m) {
        const cName = m[1];
        // Always keep if method is needed; also keep if we fell back to whole module
        if (usage.methods.has(cName)) {
          out.push(line);
        }
        // Keep sync counterpart when async wrapper is used (async calls sync internally)
        else if (cName.endsWith("Sync")) {
          const asyncName = cName.replace(/Sync$/, "");
          if (usage.methods.has(asyncName)) {
            out.push(line);
          }
        }
        // drop unused declaration
        continue;
      }
      out.push(line);
    }
    return out.join("\n");
  }

  private generateBuiltinStub(builtin: BuiltinModule, usage?: FeatureUsage): string {
    const lines: string[] = [`#include "${builtin.headerFile}"`, `#include "ts_features.h"`];
    for (const fn of builtin.functions) {
      if (usage && !usage.methods.has(fn.cName)) continue;
      lines.push('');
      lines.push(`${fn.signature} {`);
      lines.push(`  /* Stub: ${builtin.name}.${fn.tsName} */`);
      lines.push(`  return ts_value_undefined();`);
      lines.push(`}`);
    }
    return lines.join('\n');
  }

  private generateBuiltinHeaderStub(builtin: BuiltinModule, usage?: FeatureUsage): string {
    const guard = builtin.headerFile.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    const lines: string[] = [
      `#ifndef ${guard}`,
      `#define ${guard}`,
      '',
      '#include "runtime.h"',
      '',
    ];
    for (const fn of builtin.functions) {
      if (usage && !usage.methods.has(fn.cName)) continue;
      lines.push(`${fn.signature};`);
    }
    lines.push('');
    lines.push(`#endif /* ${guard} */`);
    return lines.join('\n');
  }

  /**
   * Write the generated libxxx-<runtime>.ts binding wrappers next to the
   * compiled shared library. Called only after a successful link.
   */
  private writeFfiWrappers(
    options: CompilerOptions,
    targets: FfiRuntime[],
    bindings: FfiBinding[],
    skipped: FfiSkipped[],
    initSymbol: string
  ): string[] {
    const outDir = options.outDir || "./out";
    let outputDir = outDir;
    let outputName = options.output || "output";
    if (path.isAbsolute(outputName)) {
      outputDir = path.dirname(outputName);
      outputName = path.basename(outputName);
    }
    if (options.appBuild?.productName && (options.output === "output" || !options.output)) {
      outputName = options.appBuild.productName;
    }
    const isWindows = (options.target || process.platform) === "win32" || options.target === "windows";
    const ext = isWindows ? ".dll" : ".so";
    const stem = path.basename(path.resolve(options.entry), path.extname(options.entry));

    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    const written: string[] = [];
    for (const runtime of targets) {
      const fileName = `lib${stem}-${FFI_RUNTIME_SUFFIX[runtime]}.ts`;
      const content = generateFfiWrapper(runtime, {
        stem,
        libraryFile: `${outputName}${ext}`,
        initSymbol,
        sourceLabel: options.entry,
        bindings,
        skipped,
      });
      const filePath = path.join(outputDir, fileName);
      fs.writeFileSync(filePath, content, "utf-8");
      written.push(filePath);
    }
    return written;
  }

  /** Convert absolute path to relative path from project root, then mangle for C */
  private filePathToModuleName(filePath: string): string {
    if (!filePath) return "unknown";
    const normalized = filePath.replace(/\\/g, "/");
    const markers = ["test/fixtures/", "src/", "test/"];
    let relative = normalized;
    for (const marker of markers) {
      const idx = normalized.lastIndexOf(marker);
      if (idx >= 0) {
        relative = normalized.substring(idx);
        break;
      }
    }
    // Remove extension, replace path separators AND all non-alphanumeric chars with underscore
    return relative
      .replace(/\.(ts|tsx|js|jsx)$/, "")
      .replace(/[/\\]/g, "_")
      .replace(/[^a-zA-Z0-9_]/g, "_");
  }

  private generateMainC(
    graph: ModuleGraph,
    options: CompilerOptions,
    entryUnit?: TranspilationUnit,
    usage?: FeatureUsage,
  ): string {
    const lines: string[] = [];
    lines.push('#include "runtime.h"');
    if (usage?.features.has("websocket")) {
      lines.push('#ifdef _WIN32');
      lines.push('#include <windows.h>');
      lines.push('#else');
      lines.push('#include <unistd.h>');
      lines.push('#endif');
    }
    lines.push('');

    // Include all module headers
    for (const filePath of graph.sortedOrder) {
      const baseName = this.filePathToModuleName(filePath);
      lines.push(`#include "${baseName}.h"`);
    }
    lines.push('');

    // Declare init functions
    for (const filePath of graph.sortedOrder) {
      const moduleName = this.filePathToModuleName(filePath);
      const initFn = this.mangler.mangleInit(moduleName);
      lines.push(`extern void ${initFn}(void);`);
    }
    lines.push('');

    // Find entry point (the file that's not imported by anyone)
    const imported = new Set<string>();
    for (const node of graph.nodes.values()) {
      for (const imp of node.imports) {
        // Normalize path for comparison
        imported.add(imp.replace(/\\/g, "/"));
      }
    }

    let entryFile = graph.sortedOrder[graph.sortedOrder.length - 1];
    for (const filePath of graph.sortedOrder) {
      const normalizedPath = filePath.replace(/\\/g, "/");
      if (!imported.has(normalizedPath)) {
        entryFile = filePath;
        break;
      }
    }

    const entryBase = this.filePathToModuleName(entryFile);

    // Top-level try/catch in the entry unit (outside main()) — wrap entry call
    // and emit the real catch body when present.
    const topLevelTry =
      entryUnit?.nodes.find(n => n.kind === "try_statement") as
        | { kind: string; tryBlock?: any; catchClause?: { errorVar?: string; body?: any[] } }
        | undefined;

    lines.push('/* process.argv capture (Unix/Android); no-op storage on Windows */');
    lines.push('extern void node_process_set_argv(int argc, char** argv);');
    const needWorkers = usage?.modules.has("worker_threads") ?? false;
    if (needWorkers) {
      lines.push('extern void node_worker_threads_set_entry(void (*fn)(void));');
      lines.push('extern int ts_worker_pending(void);');
      lines.push('extern int ts_worker_poll(void);');
    }
    const needHttp = usage?.modules.has("http") ?? false;
    if (needHttp) {
      lines.push('extern void node_http_server_poll(void);');
    }
    lines.push('');
    // CommonJS __dirname / __filename — runtime-resolved exe paths
    lines.push('/* CommonJS module globals (runtime-resolved exe paths) */');
    lines.push('char* __ts_dirname;');
    lines.push('char* __ts_filename;');
    lines.push('#ifdef _WIN32');
    lines.push('#include <windows.h>');
    lines.push('#endif');
    lines.push('static void __ts_init_paths(void) {');
    lines.push('#ifdef _WIN32');
    lines.push('  wchar_t wbuf[MAX_PATH];');
    lines.push('  DWORD n = GetModuleFileNameW(NULL, wbuf, MAX_PATH);');
    lines.push('  if (n > 0 && n < MAX_PATH) {');
    lines.push('    static char buf[MAX_PATH];');
    lines.push('    WideCharToMultiByte(CP_UTF8, 0, wbuf, -1, buf, MAX_PATH, NULL, NULL);');
    lines.push('    __ts_filename = strdup(buf);');
    lines.push('    { char* p = buf; char* last = NULL; while (*p) { if (*p == \'\\\\\' || *p == \'/\') last = p; p++; }');
    lines.push('      if (last) *last = \'\\0\'; }');
    lines.push('    __ts_dirname = strdup(buf);');
    lines.push('  } else { __ts_dirname = strdup("."); __ts_filename = strdup(""); }');
    lines.push('#else');
    lines.push('  char buf[4096];');
    lines.push('  ssize_t n = readlink("/proc/self/exe", buf, sizeof(buf) - 1);');
    lines.push('  if (n > 0) {');
    lines.push('    buf[n] = \'\\0\';');
    lines.push('    __ts_filename = strdup(buf);');
    lines.push('    { char* p = buf; char* last = NULL; while (*p) { if (*p == \'/\' || *p == \'\\\\\') last = p; p++; }');
    lines.push('      if (last) *last = \'\\0\'; }');
    lines.push('    __ts_dirname = strdup(buf);');
    lines.push('  } else { __ts_dirname = strdup("."); __ts_filename = strdup(""); }');
    lines.push('#endif');
    lines.push('}');
    lines.push('');

    // Shared library mode: export init + entry functions, no main()
    if (options.shared) {
      const isWin = (options.target || process.platform) === "win32" || options.target === "windows";
      const dllexport = isWin ? '__declspec(dllexport) ' : '__attribute__((visibility("default"))) ';
      lines.push(`/* Shared library mode: exported init function */`);
      lines.push(`${dllexport}void ${entryBase}_init_library(int argc, char** argv) {`);
      lines.push('  node_process_set_argv(argc, argv);');
      lines.push('  ts_gc_init();');
      lines.push('  ts_gc_set_stack_bottom((void*)&argc);');
      if (needWorkers) {
        lines.push(`  node_worker_threads_set_entry(${entryBase}_entry);`);
      }
      lines.push('  /* Initialize modules */');
      for (const filePath of graph.sortedOrder) {
        const moduleName = this.filePathToModuleName(filePath);
        const initFn = this.mangler.mangleInit(moduleName);
        lines.push(`  ${initFn}();`);
      }
      lines.push('}');
      lines.push('');
      lines.push(`/* Shared library mode: exported entry function */`);
      lines.push(`${dllexport}void ${entryBase}_call_entry(void) {`);
      if (topLevelTry) {
        const errorVar = topLevelTry.catchClause?.errorVar || "error";
        let catchBodyC = "";
        if (topLevelTry.catchClause?.body && topLevelTry.catchClause.body.length > 0) {
          const se = new StatementEmitter();
          se.declareVar(errorVar, "Value");
          catchBodyC = topLevelTry.catchClause.body
            .map((s: any) => se.emit(s))
            .filter((s: string) => s && s.trim())
            .map((s: string) => "    " + s)
            .join("\n");
        }
        lines.push('  TS_TRY {');
        lines.push(`    ${entryBase}_entry();`);
        lines.push('  } TS_CATCH {');
        lines.push(`    Value ${errorVar} = _ts_current_error.error_value;`);
        if (catchBodyC) {
          lines.push(catchBodyC);
        } else {
          lines.push(`    ts_console_log(${errorVar});`);
        }
        lines.push('  }');
      } else {
        lines.push(`  ${entryBase}_entry();`);
      }
      lines.push('}');
      lines.push('');
      return lines.join('\n');
    }

    lines.push('int main(int argc, char* argv[]) {');
    lines.push('  node_process_set_argv(argc, argv);');
    lines.push('  __ts_init_paths();');
    lines.push('  /* GC: stack bottom for conservative mark + init */');
    lines.push('  ts_gc_init();');
    lines.push('  ts_gc_set_stack_bottom((void*)&argc);');
    if (needWorkers) {
      lines.push(`  node_worker_threads_set_entry(${entryBase}_entry);`);
    }
    lines.push('  /* Initialize modules */');
    for (const filePath of graph.sortedOrder) {
      const moduleName = this.filePathToModuleName(filePath);
      const initFn = this.mangler.mangleInit(moduleName);
      lines.push(`  ${initFn}();`);
    }
    lines.push('');
    lines.push('  /* Run entry point */');
    if (topLevelTry) {
      const errorVar = topLevelTry.catchClause?.errorVar || "error";
      // Emit catch body from the IR when available (console.log(error.message), etc.)
      let catchBodyC = "";
      if (topLevelTry.catchClause?.body && topLevelTry.catchClause.body.length > 0) {
        const se = new StatementEmitter();
        // Register error var as Value so property access / console.log wrap correctly
        se.declareVar(errorVar, "Value");
        catchBodyC = topLevelTry.catchClause.body
          .map((s: any) => se.emit(s))
          .filter((s: string) => s && s.trim())
          .map((s: string) => "    " + s)
          .join("\n");
      }
      lines.push('  TS_TRY {');
      lines.push(`    ${entryBase}_entry();`);
      lines.push('  } TS_CATCH {');
      lines.push(`    Value ${errorVar} = _ts_current_error.error_value;`);
      if (catchBodyC) {
        lines.push(catchBodyC);
      } else {
        lines.push(`    ts_console_log(${errorVar});`);
      }
      lines.push('  }');
    } else {
      lines.push(`  ${entryBase}_entry();`);
    }
    lines.push('');
    // Drain async work (promises / thread-pool jobs), timers, WebSockets, workers
    const needPromise = usage?.features.has("promise") ?? false;
    const needTimers = usage?.features.has("timers") ?? false;
    const needWebsocket = usage?.features.has("websocket") ?? false;
    if (needPromise || needTimers || needWebsocket || needWorkers || needHttp) {
      lines.push('  /* Event loop: drain async I/O + timers + websockets + workers + HTTP */');
      if (needHttp) {
        // HTTP server present: infinite loop (server has no natural "done" state)
        lines.push('  for (;;) {');
        if (needWebsocket) lines.push('    ts_websocket_poll();');
        if (needWorkers) lines.push('    ts_worker_poll();');
        lines.push('    node_http_server_poll();');
        if (needTimers) lines.push('    if (ts_timers_pending()) ts_timers_poll();');
        if (needPromise) lines.push('    ts_completion_poll();');
        lines.push('#ifdef _WIN32');
        lines.push('    Sleep(10);');
        lines.push('#else');
        lines.push('    usleep(10000);');
        lines.push('#endif');
        lines.push('  }');
      } else if (needWebsocket || needWorkers) {
        lines.push('  while (0');
        if (needWebsocket) lines.push('      || ts_websocket_pending()');
        if (needWorkers) lines.push('      || ts_worker_pending()');
        if (needTimers) lines.push('      || ts_timers_pending()');
        if (needPromise) lines.push('      || ts_async_pending()');
        lines.push('  ) {');
        if (needWebsocket) lines.push('    ts_websocket_poll();');
        if (needWorkers) lines.push('    ts_worker_poll();');
        if (needTimers) lines.push('    if (ts_timers_pending()) ts_timers_poll();');
        if (needPromise) lines.push('    ts_completion_poll();');
        lines.push('#ifdef _WIN32');
        lines.push('    Sleep(10);');
        lines.push('#else');
        lines.push('    usleep(10000);');
        lines.push('#endif');
        lines.push('  }');
        lines.push('  ts_gc_maybe_collect_idle();');
      } else if (needPromise) {
        lines.push('  ts_async_run();');
      } else {
        lines.push('  ts_timers_run();');
        lines.push('  ts_gc_maybe_collect_idle();');
      }
      lines.push('');
    } else {
      lines.push('  /* Final opportunistic GC before exit */');
      lines.push('  ts_gc_maybe_collect_idle();');
      lines.push('');
    }
    lines.push('  return 0;');
    lines.push('}');

    return lines.join('\n');
  }

  private async writeAndCompile(
    files: EmitFile[],
    options: CompilerOptions,
    usage?: FeatureUsage,
    projectRoot?: string,
  ): Promise<void> {
    const outDir = options.outDir || "./out";
    const outputFile = options.output || "output";
    const resolvedProjectRoot = projectRoot || options.projectRoot || process.cwd();

    // Handle absolute output path - extract directory and filename
    let outputDir = outDir;
    let outputName = outputFile;
    if (path.isAbsolute(outputFile)) {
      outputDir = path.dirname(outputFile);
      outputName = path.basename(outputFile);
    }
    // app.json build.productName overrides default output name when still "output"
    if (options.appBuild?.productName && (outputFile === "output" || !options.output)) {
      outputName = options.appBuild.productName;
    }

    // Write all C files to outDir
    if (!fs.existsSync(outDir)) {
      fs.mkdirSync(outDir, { recursive: true });
    }

    for (const file of files) {
      const filePath = path.join(outDir, file.path);
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(filePath, file.content, "utf-8");
    }

    // Ensure output directory exists
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    // Core runtime always linked; optional units only when feature analysis needs them.
    // Feature-heavy code in runtime.c / builtins.c is also gated via TS_NEED_*.
    const runtimeSrcFiles: string[] = [];
    const runtimeDir = path.join(resolvedProjectRoot, "runtime/src");
    // Scan ALL emitted C (user + node_* builtins) for runtime deps.
    // Feature analysis can miss internal calls inside node_fs.c etc.
    const allC = files.filter(f => f.kind === "c").map(f => f.content).join("\n");
    const needArray =
      (usage?.features.has("array") ?? false) ||
      /\bts_array_/.test(allC) ||
      /\bts_string_split\b/.test(allC);
    const needHashmap =
      (usage?.features.has("hashmap") ?? false) ||
      /\bts_hashmap_/.test(allC) ||
      /\bts_object_to_string\b/.test(allC);
    const needClosure =
      (usage?.features.has("closure") ?? false) ||
      /\bts_closure_/.test(allC);
    const needBuiltins = !!(
      usage?.features.has("math") ||
      usage?.features.has("date") ||
      usage?.features.has("parse") ||
      usage?.features.has("convert_base") ||
      usage?.features.has("console_time") ||
      usage?.features.has("timers") ||
      usage?.features.has("dialogs") ||
      usage?.features.has("promise") ||
      /\bts_math_|\bts_date_now\b|\bts_parse_|\bts_convert_base\b|\bts_set_timeout\b|\bts_set_interval\b|\bts_alert\b|\bts_confirm\b|\bts_prompt\b/.test(allC)
    );
    // Pure console.log("literal") → puts() programs need zero runtime objects.
    const needsStringOps = /\bts_string_/.test(allC);
    const needsTsRuntime =
      /\bts_/.test(allC) ||
      (usage?.features.size ?? 0) > 0 ||
      needArray || needHashmap || needClosure || needBuiltins ||
      needsStringOps ||
      [...(usage?.methods ?? [])].some(m => m !== "node_process_set_argv");

    const needPromise = usage?.features.has("promise") ?? false;
    const needWebsocket =
      (usage?.features.has("websocket") ?? false) ||
      /\bts_websocket_/.test(allC);
    const needWorkerThreads = usage?.modules.has("worker_threads") ?? false;
    const needSqlite = usage?.modules.has("sqlite") ?? false;
    const needFfi = usage?.modules.has("ffi") ?? false;
    const needWebview = usage?.modules.has("webview") ?? false;
    const needQuickjs = usage?.modules.has("quickjs") ?? false;
    const need7zip = usage?.modules.has("7zip") ?? false;
    const coreRuntime: string[] = [];
    if (needsTsRuntime) {
      // string_ops holds core strings + indexOf/substring/replace/… (linker GC drops unused)
      coreRuntime.push("runtime.c", "string_ops.c");
      // runtime.c internally references hashmap/array symbols; always link them
      if (!needArray) coreRuntime.push("array_ops.c");
      if (!needHashmap) coreRuntime.push("hashmap.c");
      if (needBuiltins) coreRuntime.push("builtins.c");
      if (needArray) coreRuntime.push("array_ops.c");
      if (needHashmap) coreRuntime.push("hashmap.c");
      if (needClosure) coreRuntime.push("closure.c");
      if (needPromise || needWebview) {
        coreRuntime.push("promise.c", "thread_pool.c");
      }
      if (needWebsocket) {
        coreRuntime.push("websocket.c");
      }
      if (needWorkerThreads) {
        coreRuntime.push("node_worker_threads.c");
      }
      if (needSqlite) {
        // Amalgamation lives under runtime/src/sqlite/ (not builtins/)
        const sqliteAmalg = path.join(runtimeDir, "sqlite", "sqlite3.c");
        if (fs.existsSync(sqliteAmalg)) runtimeSrcFiles.push(sqliteAmalg);
      }
      if (needFfi) {
        coreRuntime.push("node_ffi.c");
      }
      if (needQuickjs) {
        // QuickJS engine sources live under runtime/src/quickjs/ (not builtins/);
        // node_quickjs.c wrapper is emitted via generateBuiltinFiles.
        const qjsDir = path.join(runtimeDir, "quickjs");
        // Core engine only — quickjs-libc.c (os/std modules) pulls in heavy POSIX
        // deps and is not used by the node_quickjs.c wrapper.
        for (const qjs of ["quickjs.c", "cutils.c", "dtoa.c", "libregexp.c", "libunicode.c"]) {
          const p = path.join(qjsDir, qjs);
          if (fs.existsSync(p)) runtimeSrcFiles.push(p);
        }
      }
      if (need7zip) {
        // 7-Zip decoder lives under runtime/src/7zip/ (decode-only subset).
        // 7zMain.c is intentionally excluded: it defines main().
        const z7Dir = path.join(runtimeDir, "7zip");
        for (const f of [
          "7zAlloc.c", "7zArcIn.c", "7zBuf.c", "7zBuf2.c", "7zCrc.c",
          "7zCrcOpt.c", "7zDec.c", "7zFile.c", "7zStream.c",
          "CpuArch.c", "Delta.c", "Bcj2.c", "Bra.c", "Bra86.c",
          "BraIA64.c", "LzmaDec.c", "Lzma2Dec.c", "Ppmd7.c", "Ppmd7Dec.c", "Ppmd7Enc.c",
          /* 7zAES decryption (AES-256-CBC + SHA-256 KDF) */
          "7zAesDec.c", "Aes.c", "AesOpt.c", "Sha256.c", "Sha256Opt.c",
          /* 7zAES encryption + 7z container writer (LZMA2 + copy + PPMd) */
          "7zAesEnc.c", "7zEnc.c", "LzmaEnc.c", "Lzma2Enc.c",
          "LzFind.c", "LzFindOpt.c", "LzFindMt.c", "Threads.c", "MtCoder.c", "MtDec.c",
          "Sort.c", "SwapBytes.c",
          "Xxh64.c", "Blake2s.c", "HuffEnc.c",
        ]) {
          const p = path.join(z7Dir, f);
          if (fs.existsSync(p)) runtimeSrcFiles.push(p);
        }
      }
      // node_webview.c is emitted via generateBuiltinFiles (featureUsage.modules)
    }
    // Automatic GC is always linked: main() always calls ts_gc_init / set_stack_bottom
    coreRuntime.push("gc.c");
    for (const entry of coreRuntime) {
      const p = path.join(runtimeDir, entry);
      if (fs.existsSync(p)) runtimeSrcFiles.push(p);
    }

    // Build clang command
    const cFiles = files
      .filter(f => f.kind === "c")
      .map(f => path.join(outDir, f.path));

    const includeDir = path.resolve(outDir);
    const runtimeInclude = path.join(resolvedProjectRoot, "runtime/include");
    const builtinInclude = path.join(resolvedProjectRoot, "runtime/src/builtins");
    const sqliteInclude = path.join(resolvedProjectRoot, "runtime/src/sqlite");
    const quickjsInclude = path.join(resolvedProjectRoot, "runtime/src/quickjs");
    const z7Include = path.join(resolvedProjectRoot, "runtime/src/7zip");
    // QuickJS references CONFIG_VERSION at compile time (quickjs.c); read it from VERSION.
    let quickjsVersion = "unknown";
    if (needQuickjs) {
      try {
        quickjsVersion = fs.readFileSync(path.join(quickjsInclude, "VERSION"), "utf-8").trim() || "unknown";
      } catch {
        /* keep default */
      }
    }

    const isWindows = (options.target || process.platform) === "win32" || options.target === "windows";
    // Android/Termux reports process.platform === "android" (or linux) — not win32
    const isUnix = !isWindows;

    const needFetch = usage?.features.has("fetch") ?? false;
    const needNet = !!(usage?.modules.has("http") || usage?.modules.has("net") || needFetch || needWebsocket);
    // shell32 only for process.argv (CommandLineToArgvW) and process.openUrl (ShellExecuteA) on Windows
    const needShell32 = !!(usage?.methods.has("node_process_argv") || usage?.methods.has("node_process_openUrl"));
    const needOs = usage?.modules.has("os") ?? false;
    const needMathLib = usage?.features.has("math") ?? false;
    const needMouse = usage?.modules.has("mouse") ?? false;

    // Size-oriented flags: optimize for size; COMDAT sections + GC drop unused funcs.
    // -Oz is more aggressive than -Os; LTO (when lld available) enables cross-TU DCE.
    // NOTE: do NOT use -fno-asynchronous-unwind-tables on Windows MSVC ABI —
    // it breaks setjmp/longjmp (TS_TRY/TS_THROW) and crashes on throw.
    const sizeFlags = [
      "-Oz",
      "-ffunction-sections",
      "-fdata-sections",
      "-fmerge-all-constants",
    ];
    // MSVC/lld-link: /OPT:REF (+ ICF); GNU: --gc-sections
    const gcFlags = options.shared
      ? []
      : isWindows
        ? ["-Wl,/OPT:REF", "-Wl,/OPT:ICF"]
        : ["-Wl,--gc-sections", "-Wl,--as-needed"];

    // Windows GUI subsystem: hide console window when gui=true
    // MSVC target: use /SUBSYSTEM:WINDOWS linker flag (not -mwindows)
    const guiFlags = isWindows && !options.shared && options.appBuild?.gui
      ? ["-Wl,/SUBSYSTEM:WINDOWS", "-Wl,/ENTRY:mainCRTStartup"]
      : [];

    const outExe = options.shared
      ? path.join(outputDir, outputName + (isWindows ? ".dll" : ".so"))
      : path.join(outputDir, outputName + (isWindows ? ".exe" : ""));
    const { execSync, execFileSync } = await import("child_process");

    // Prefer lld when available (better /OPT:REF + ICF on Windows)
    let useLld = false;
    if (CompilerDriver._lldCached !== undefined) {
      useLld = CompilerDriver._lldCached;
    } else {
      try {
        execFileSync("lld-link", ["--version"], { stdio: "pipe" });
        useLld = true;
      } catch {
        try {
          execFileSync("ld.lld", ["--version"], { stdio: "pipe" });
          useLld = true;
        } catch {
          useLld = false;
        }
      }
      CompilerDriver._lldCached = useLld;
    }
    // LTO needs lld on this toolchain; enables cross-file dead-code elimination.
    // NOTE: we deliberately do NOT pass -flto here. Whole-program LTO lets the
    // optimizer keep GC-managed object pointers (e.g. TSString*) in registers
    // instead of on the stack, so the runtime's conservative mark-sweep GC
    // (which scans the raw stack memory range in gc.c) fails to see live objects
    // and collects them prematurely -> use-after-free / heap corruption
    // (observed as 0xC0000005 or 0xC0000374 on Windows). Section dead-code
    // stripping (-Wl,/OPT:REF,/OPT:ICF below) still removes unused code without
    // requiring -flto. Users who really want LTO can opt in via --clang -flto.
    const lldFlags = useLld ? ["-fuse-ld=lld"] : [];

    // Windows: clang + lld-link does not auto-link compiler-rt builtins on this
    // toolchain, so 128-bit integer helpers (__udivti3/__divti3 — emitted by
    // BigInt code, e.g. inside the vendored QuickJS engine) fail to resolve.
    // Locate the builtins archive via the resource dir and link it explicitly.
    let clangBuiltinsLib: string | undefined;
    if (isWindows) {
      try {
        const resDir = execSync("clang -print-resource-dir", { encoding: "utf-8" }).trim();
        for (const arch of ["x86_64", "aarch64", "i686"]) {
          const candidate = path.join(resDir, "lib", "windows", `clang_rt.builtins-${arch}.lib`);
          if (fs.existsSync(candidate)) {
            clangBuiltinsLib = candidate;
            break;
          }
        }
      } catch {
        /* no clang resource dir; skip (builtins may be linked by other means) */
      }
    }

    // Windows: embed VERSIONINFO (+ optional icon) from app.json build metadata
    let resourceObj: string | undefined;
    if (isWindows && !options.shared && options.appBuild) {
      resourceObj = this.compileWindowsResources(outDir, outputName, options.appBuild, execFileSync);
    }

    const cmd = [
      "clang",
      ...sizeFlags,
      ...lldFlags,
      ...(options.shared ? (isWindows ? ["-Wl,/DLL"] : ["-shared"]) : []),
      ...(options.shared && isUnix ? ["-fPIC"] : []),
      ...cFiles,
      ...runtimeSrcFiles,
      ...(resourceObj ? [resourceObj] : []),
      `-I${includeDir}`,
      `-I${runtimeInclude}`,
      `-I${builtinInclude}`,
      ...(needSqlite ? [`-I${sqliteInclude}`] : []),
      ...(need7zip ? [`-I${z7Include}`, "-DZ7_PPMD_SUPPORT", "-DZ7_NO_LARGE_PAGES", "-DZ7_NO_LONG_PATH", "-DZ7ENC_MT_THREADS=256", "-DTHREADS"] : []),
      ...(needQuickjs
        ? [
            `-I${quickjsInclude}`,
            // Windows: MSVC-target clang has no POSIX/MingW sysroot, so the
            // vendored QuickJS engine (<sys/time.h>, <pthread.h>) is built
            // against a local compat shim. On Unix the real headers are used.
            ...(isWindows ? [`-I${path.join(quickjsInclude, "compat")}`] : []),
            // Backslash-escaped quotes survive the shell string join so clang
            // sees a string literal: #define CONFIG_VERSION "2026-06-04".
            `-DCONFIG_VERSION=\\"${quickjsVersion}\\"`,
          ]
        : []),
      ...(needWebview && isWindows
        ? [`-I${path.join(resolvedProjectRoot, "runtime/third_party/webview2_sdk/build/native/include")}`]
        : []),
      `-o${outExe}`,
      // Math/pthread only when needed on Unix
      ...(isUnix && needMathLib ? ["-lm"] : []),
      ...(isUnix ? ["-lpthread"] : []),
      ...(isUnix && needFetch ? ["-lcurl"] : []),
      ...(isWindows && needNet ? ["-lws2_32"] : []),
      ...(isWindows && needShell32 ? ["-lshell32"] : []),
      ...(isWindows && needOs ? ["-ladvapi32"] : []),
      ...(isWindows && needFetch ? ["-lwinhttp"] : []),
      // mouse: needs user32 (Win) / X11 + XInput2 (Linux)
      ...(isWindows && needMouse ? ["-luser32"] : []),
      ...(isUnix && needMouse ? ["-lX11", "-lXi"] : []),
      // sqlite amalgamation needs math on some platforms
      ...(needSqlite && isUnix ? ["-lm"] : []),
      // ffi needs dl library on Unix
      ...(needFfi && isUnix ? ["-ldl"] : []),
      // quickjs: dtoa/libregexp need libm on Unix; pthread already linked above
      ...(needQuickjs && isUnix ? ["-lm"] : []),
      // Windows: explicit compiler-rt builtins (128-bit int helpers, e.g. BigInt).
      // Quoted because the resource dir often contains spaces ("C:\Program Files\…").
      ...(clangBuiltinsLib ? [`"${clangBuiltinsLib}"`] : []),
      // webview: WebView2 loader + system libs (Win) / WebKitGTK (Linux)
      ...(needWebview && isWindows
        ? [
            path.join(
              resolvedProjectRoot,
              "runtime/third_party/webview2_sdk/build/native/x64/WebView2Loader.dll.lib",
            ),
            "-lole32",
            "-loleaut32",
            "-luser32",
            "-lgdi32",
            "-lshell32",
            "-lshlwapi",
            "-ladvapi32",
            "-luuid",
            "-lcomdlg32",
          ]
        : []),
      ...(needWebview && isUnix
        ? (() => {
            try {
              const flags = execSync(
                "pkg-config --cflags --libs webkit2gtk-4.1 2>/dev/null || pkg-config --cflags --libs webkit2gtk-4.0",
                { encoding: "utf-8" },
              ).trim();
              return flags ? flags.split(/\s+/).filter(Boolean) : ["-lwebkit2gtk-4.0", "-lgtk-3", "-lgobject-2.0"];
            } catch {
              return ["-lwebkit2gtk-4.0", "-lgtk-3", "-lgobject-2.0"];
            }
          })()
        : []),
      // GnuTLS for TLS WebSocket bridge (optional — avoids mixed-content on HTTPS pages)
      ...(needWebview && isUnix
        ? (() => {
            try {
              // Only add -lgnutls if the shared library actually exists on this system
              execSync(
                "test -f /usr/lib/x86_64-linux-gnu/libgnutls.so || test -f /usr/lib/libgnutls.so || test -f /usr/lib64/libgnutls.so || ldconfig -p 2>/dev/null | grep -q libgnutls.so",
                { encoding: "utf-8", stdio: "pipe" },
              );
              const flags = execSync(
                "pkg-config --cflags --libs gnutls 2>/dev/null",
                { encoding: "utf-8" },
              ).trim();
              return flags
                ? [...flags.split(/\s+/).filter(Boolean), "-DHAS_GNUTLS=1"]
                : ["-lgnutls", "-DHAS_GNUTLS=1"];
            } catch {
              return [];
            }
          })()
        : []),
      ...gcFlags,
      ...guiFlags,
      "-Wno-implicit-function-declaration",
      "-Wno-deprecated-non-prototype",
      ...(options.clangArgs || []),
    ].join(" ");

    // Pre-flight: check that required system libraries are installed
    const depErrors = CompilerDriver.checkDeps(
      usage?.modules ?? new Set(), usage?.features ?? new Set(), isUnix, execSync,
    );
    if (depErrors.length > 0) {
      throw new Error(
        `Missing system dependencies for linking:\n${depErrors.join("\n")}\n` +
        `Install the missing packages above, then re-run the compile command.`,
      );
    }

    try {
      
      const args = (cmd.match(/"[^"]*"|\S+/g) ?? [cmd]).map(t =>
        t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t
      );
      execFileSync(args[0], args.slice(1), { stdio: "pipe", cwd: process.cwd() });
    } catch (e: any) {
      throw new Error(`clang failed: ${e.stderr?.toString() || e.message}`);
    }

    // WebView2: copy loader DLL next to the exe
    if (needWebview && isWindows) {
      const dllSrc = path.join(
        resolvedProjectRoot,
        "runtime/third_party/webview2_sdk/build/native/x64/WebView2Loader.dll",
      );
      const dllDst = path.join(path.dirname(outExe), "WebView2Loader.dll");
      try {
        if (fs.existsSync(dllSrc)) fs.copyFileSync(dllSrc, dllDst);
      } catch {
        /* ignore copy failures */
      }
    }

    // Copy static assets directory next to the executable
    if (options.appBuild?.assetsDir) {
      const srcDir = path.isAbsolute(options.appBuild.assetsDir)
        ? options.appBuild.assetsDir
        : path.resolve(options.appBuild.appDir || process.cwd(), options.appBuild.assetsDir);
      if (fs.existsSync(srcDir)) {
        const dstDir = path.join(path.dirname(outExe), path.basename(srcDir));
        try {
          if (typeof (fs as any).cpSync === "function") {
            (fs as any).cpSync(srcDir, dstDir, { recursive: true, force: true });
          } else {
            this.copyDirSync(srcDir, dstDir);
          }
        } catch (e: any) {
          console.warn(`Warning: failed to copy assetsDir: ${e.message || e}`);
        }
      } else {
        console.warn(`Warning: assetsDir not found: ${srcDir}`);
      }
    }

    // Copy icon next to the executable so relative paths resolve at runtime
    if (options.appBuild?.icon) {
      const iconSrc = path.isAbsolute(options.appBuild.icon)
        ? options.appBuild.icon
        : path.resolve(options.appBuild.appDir || process.cwd(), options.appBuild.icon);
      if (fs.existsSync(iconSrc)) {
        const iconDst = path.join(path.dirname(outExe), path.basename(options.appBuild.icon));
        try {
          fs.copyFileSync(iconSrc, iconDst);
        } catch (e: any) {
          console.warn(`Warning: failed to copy icon to output: ${e.message || e}`);
        }
      }
    }

    // Strip unneeded symbols when a strip tool is available (skip for shared libraries)
    if (!options.shared) {
      for (const tool of ["llvm-strip", "strip"]) {
        try {
          execFileSync(tool, ["--strip-unneeded", outExe], { stdio: "pipe" });
          break;
        } catch {
          // try next
        }
      }
    }
  }

  /**
   * Generate a Windows .rc (VERSIONINFO + optional ICON) and compile via
   * llvm-rc / windres. Returns a path to link (.res or .o), or undefined.
   */
  private compileWindowsResources(
    outDir: string,
    outputName: string,
    meta: AppBuildMetadata,
    execFileSync: typeof import("child_process").execFileSync,
  ): string | undefined {
    const esc = (s: string) =>
      String(s || "")
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"');

    const version = meta.version || "1.0.0";
    const parts = version.replace(/^v/i, "").split(/[.\-]/).map(p => parseInt(p, 10) || 0);
    const [v0, v1, v2, v3] = [parts[0] || 0, parts[1] || 0, parts[2] || 0, parts[3] || 0];
    const fileVer = `${v0},${v1},${v2},${v3}`;
    const displayName = meta.name || outputName;
    const description = meta.description || displayName;
    const company = meta.company || meta.author || "";
    const copyright = meta.copyright || (meta.author ? `Copyright (c) ${meta.author}` : "");
    const productName = meta.productName || displayName;

    let iconLine = "";
    // icon must be a string path (CLI resolves platform map → string)
    const iconSpec = typeof meta.icon === "string" ? meta.icon.trim() : "";
    if (iconSpec) {
      const iconPath = path.isAbsolute(iconSpec)
        ? iconSpec
        : path.resolve(meta.appDir || process.cwd(), iconSpec);
      if (fs.existsSync(iconPath)) {
        const rcIcon = iconPath.replace(/\\/g, "/");
        iconLine = `1 ICON "${rcIcon}"\n`;
      }
    }

    const rcContent = `${iconLine}1 VERSIONINFO
FILEVERSION ${fileVer}
PRODUCTVERSION ${fileVer}
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS 0x40004L
FILETYPE 0x1L
FILESUBTYPE 0x0L
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "CompanyName", "${esc(company)}"
      VALUE "FileDescription", "${esc(description)}"
      VALUE "FileVersion", "${esc(version)}"
      VALUE "InternalName", "${esc(outputName)}"
      VALUE "LegalCopyright", "${esc(copyright)}"
      VALUE "OriginalFilename", "${esc(outputName)}.exe"
      VALUE "ProductName", "${esc(productName)}"
      VALUE "ProductVersion", "${esc(version)}"
      VALUE "Author", "${esc(meta.author || company)}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
`;

    const rcPath = path.join(outDir, `${outputName}_app.rc`);
    const resPath = path.join(outDir, `${outputName}_app.res`);
    const objPath = path.join(outDir, `${outputName}_app_res.o`);
    try {
      fs.writeFileSync(rcPath, rcContent, "utf-8");
    } catch {
      return undefined;
    }

    // Prefer llvm-rc (.res links directly with clang+lld on Windows), then windres (.o)
    const attempts: Array<() => string | undefined> = [
      () => {
        execFileSync("llvm-rc", ["/fo", resPath, rcPath], { stdio: "pipe" });
        return fs.existsSync(resPath) ? resPath : undefined;
      },
      () => {
        execFileSync("llvm-rc", [rcPath, `/fo${resPath}`], { stdio: "pipe" });
        return fs.existsSync(resPath) ? resPath : undefined;
      },
      () => {
        execFileSync(
          "windres",
          ["-i", rcPath, "-o", objPath, "--input-format=rc", "--output-format=coff"],
          { stdio: "pipe" },
        );
        return fs.existsSync(objPath) ? objPath : undefined;
      },
    ];

    for (const attempt of attempts) {
      try {
        const result = attempt();
        if (typeof result === "string" && result.length > 0) return result;
      } catch {
        // try next tool
      }
    }
    return undefined;
  }

  /** Recursively copy a directory tree (fallback when fs.cpSync is unavailable). */
  private copyDirSync(src: string, dst: string): void {
    if (!fs.existsSync(dst)) fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const srcPath = path.join(src, entry.name);
      const dstPath = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        this.copyDirSync(srcPath, dstPath);
      } else {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
  }

  /**
   * Check that required system libraries are available before attempting to link.
   * Returns an array of human-readable error messages for missing dependencies.
   */
  private static checkDeps(
    modules: Set<string>,
    features: Set<string>,
    isUnix: boolean,
    execSync: typeof import("child_process").execSync,
  ): string[] {
    if (!isUnix) return []; // Windows system libs are always present

    const missing: string[] = [];
    const checked = new Set<string>();

    /** Run a shell command; returns true if it exits 0. */
    const cmdOk = (cmd: string): boolean => {
      try { execSync(cmd, { stdio: "pipe" }); return true; } catch { return false; }
    };

    /** Check pkg-config package; if absent, fall back to ldconfig / header probe. */
    const requireLib = (
      pkgName: string,
      pkgConfigName: string,
      header: string,
      installHint: string,
    ) => {
      if (checked.has(pkgName)) return;
      checked.add(pkgName);
      const hasPkg = cmdOk(`pkg-config --exists ${pkgConfigName} 2>/dev/null`);
      const hasHeader = cmdOk(`test -f /usr/include/${header}`);
      const hasSo = cmdOk(`ldconfig -p 2>/dev/null | grep -q lib${pkgName}.so`);
      if (!hasPkg && !hasHeader && !hasSo) {
        missing.push(`  - ${pkgName}  →  ${installHint}`);
      }
    };

    // fetch / http / net / websocket → libcurl
    if (features.has("fetch") || modules.has("http") || modules.has("net") || features.has("websocket")) {
      requireLib("curl", "libcurl", "curl/curl.h",
        "sudo apt install libcurl4-openssl-dev   # Debian/Ubuntu\n" +
        "      sudo dnf install libcurl-devel       # Fedora/RHEL\n" +
        "      sudo pacman -S curl                  # Arch");
    }

    // mouse → libX11, libXi
    if (modules.has("mouse")) {
      requireLib("X11", "x11", "X11/Xlib.h",
        "sudo apt install libx11-dev   # Debian/Ubuntu\n" +
        "      sudo dnf install libX11-devel # Fedora/RHEL\n" +
        "      sudo pacman -S libx11        # Arch");
      requireLib("Xi", "xi", "X11/extensions/XInput2.h",
        "sudo apt install libxi-dev    # Debian/Ubuntu\n" +
        "      sudo dnf install libXi-devel   # Fedora/RHEL\n" +
        "      sudo pacman -S libxi           # Arch");
    }

    // webview → webkit2gtk + gtk3
    if (modules.has("webview")) {
      const hasWk = cmdOk("pkg-config --exists webkit2gtk-4.1 2>/dev/null") ||
                    cmdOk("pkg-config --exists webkit2gtk-4.0 2>/dev/null");
      if (!hasWk) {
        missing.push("  - webkit2gtk  →  sudo apt install libwebkit2gtk-4.0-dev   # Debian/Ubuntu\n" +
                     "                       sudo dnf install webkit2gtk4.0-devel  # Fedora/RHEL\n" +
                     "                       sudo pacman -S webkit2gtk              # Arch");
      }
      const hasGtk = cmdOk("pkg-config --exists gtk+-3.0 2>/dev/null");
      if (!hasGtk) {
        missing.push("  - gtk3        →  sudo apt install libgtk-3-dev     # Debian/Ubuntu\n" +
                     "                       sudo dnf install gtk3-devel        # Fedora/RHEL\n" +
                     "                       sudo pacman -S gtk3                # Arch");
      }
    }

    return missing;
  }

  /** Create a zip archive of `sourceDir` at `zipFile` using system tools,
   *  excluding generated .c / .h source files and WebView2 runtime dirs. */
  private zipDirectory(sourceDir: string, zipFile: string): void {
    // 1. Try `zip` command (common on Unix and MSYS on Windows)
    try {
      execSync(
        `zip -r "${zipFile}" . -x "*.c" "*.h" "*.WebView2/*"`,
        { cwd: sourceDir, stdio: "pipe" },
      );
      return;
    } catch { /* ignore — zip not available */ }

    // 2. Try `tar` with zip auto-detection (available on Windows 10+ and Unix)
    try {
      execSync(
        `tar -caf "${zipFile}" --exclude="*.c" --exclude="*.h" --exclude="*.WebView2/*" -C "${sourceDir}" .`,
        { stdio: "pipe" },
      );
      return;
    } catch { /* ignore */ }

    // 3. PowerShell Compress-Archive fallback
    if (process.platform === "win32") {
      const psScript =
        `Compress-Archive -Path (Get-ChildItem -Path '${sourceDir}' -Exclude '*.c','*.h' | ` +
        `Where-Object { $_.Name -notlike '*.WebView2' } | ` +
        `Select-Object -ExpandProperty FullName) ` +
        `-DestinationPath '${zipFile}' -Force`;
      for (const shell of ["pwsh", "powershell"]) {
        try {
          execSync(`${shell} -NoProfile -Command "${psScript}"`, { stdio: "pipe" });
          return;
        } catch { /* ignore — try next shell */ }
      }
    }

    throw new Error(
      "No zip tool available. Install `zip` (Unix), `tar` (Windows 10+), or ensure PowerShell is available (Windows).",
    );
  }

  private static _lldCached: boolean | undefined;
}
