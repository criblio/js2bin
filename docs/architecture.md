# js2bin Architecture

js2bin produces a standalone native executable from a JavaScript application by embedding JS source directly into a custom-compiled Node.js binary. No external files are needed at runtime.

There are two build phases: a slow one-time compile (`--ci`), and a fast binary-stamping step (`--build`).

## Build Time

### Phase 1: `--ci` — Compile a patched Node.js from source

Downloads the Node.js source tarball, patches it, and compiles a custom `node` binary. Only runs once per Node version/platform/architecture.

**The C++ patch** (`src/patch/<version>/node.cc.patch`) modifies Node's `StartExecution()` — the C++ entry point that decides what JavaScript to run when the process boots. Normally it enters the "run the file the user passed on the command line" path. The patch inserts a single check before that decision:

```cpp
if (env->builtin_loader()->Exists("_third_party_main")) {
    return StartExecution(env, "internal/main/run_third_party_main");
}
```

If a built-in module named `_third_party_main` exists in this binary, run that instead of the normal main-module flow. This one `if` statement is the entire hook.

**The bootstrap JS patch** (`src/patch/<version>/run_third_party_main.js.patch`) adds `lib/internal/main/run_third_party_main.js` to Node's source tree:

```js
prepareMainThreadExecution();
markBootstrapComplete();
process.nextTick(() => {
    require('_third_party_main');
});
```

These are Node internal setup routines that initialize the event loop, timers, the module system, process signals, etc. After setup, it `require()`s `_third_party_main` on the next tick, letting the event loop spin up first.

**Placeholder files.** Before compiling, js2bin writes files into Node's `lib/` directory (`NodeBuilder.js:310-343`):

- `lib/_third_party_main.js` — the runtime loader (from `src/_third_party_main.js`)
- `lib/_js2bin_app_main.js` — a placeholder filled with a repeating sentinel pattern (`~N~o~D~e~o~N~e~`) sized to 2MB, 4MB, etc.
- For overlay builds: similar sentinel-filled placeholders for signing key, encryption key, and compat string

Node's build system bakes every file in `lib/` into the binary as a "native module" — the JS source becomes a string constant in the compiled executable. This is exactly how Node bundles its own standard library (`fs`, `path`, `http`, etc.). The `node.gyp.patch` ensures the new files are included in the build manifest.

The result: a native executable containing the placeholder sentinel bytes at a known location in its binary image.

### Phase 2: `--build` — Stamp the user's app into the binary

Pure binary surgery, no compilation (`NodeBuilder.js:465-567`).

1. **Read the user's JS, brotli-compress it, base64-encode it.** Format: `base64(appName)\nbase64(brotli(source))`.
2. **Read the entire pre-compiled binary into a buffer.**
3. **`Buffer.indexOf()` to find the sentinel pattern** (`~N~o~D~e~o~N~e~`).
4. **Overwrite in-place:** zero out the placeholder region, write the compressed+encoded app at that offset. Remaining zeros act as a null terminator.
5. **Write the modified buffer to disk** as the final executable.

**Why brotli + base64:** V8 stores source strings as UTF-16 for anything containing non-ASCII bytes, doubling the size. Base64 keeps everything ASCII (1 byte per char internally). Brotli compression shrinks the payload before that encoding.

## Run Time

When the resulting binary launches:

1. **OS loads the executable** — a standard native binary (the Node.js runtime).
2. **Node's C++ `main()` starts** — initializes V8 (JS engine), libuv (event loop), the heap, etc.
3. **`StartExecution()` hits the patched `if`.** `_third_party_main` exists as a native module, so it dispatches to `internal/main/run_third_party_main`.
4. **`run_third_party_main.js` runs** — calls `prepareMainThreadExecution()`, marks bootstrap complete, then `require('_third_party_main')`.
5. **`_third_party_main.js` (the loader) runs:**
   - Reads the embedded app via `process.binding('natives')._js2bin_app_main` — the same C++ API Node uses to load its own `fs.js`, `http.js`, etc.
   - Checks for placeholder — if the string starts with `~`, no app was embedded; print a message and exit.
   - Strips null padding (finds first `\0`, truncates).
   - Splits on `\n` — `parts[0]` is the base64 app name, `parts[1]` is the base64 brotli-compressed source.
   - Creates a `Module` object configured as if loaded from `<binaryDir>/<appName>.js`, so relative `require()` calls resolve from the binary's location on disk.
   - Calls `mod._compile()` — Node's internal function that wraps source in the CommonJS function wrapper (`function(exports, require, module, __filename, __dirname) { ... }`), compiles with V8, and runs it. The source is `brotliDecompressSync(Buffer.from(parts[1], 'base64'))`.

At this point V8 parses and executes the user's JavaScript exactly as if `node app.js` had been run.

## Node Internals Glossary

| Concept | What it means |
|---|---|
| **Native modules / `process.binding('natives')`** | Node's stdlib isn't loaded from `.js` files on disk — source strings are compiled into the binary at build time. `process.binding('natives')` is a C++ binding returning `{moduleName: sourceString}`. js2bin stores the user's app via this same mechanism. |
| **`Module._compile(source, filename)`** | Executes a JS string as a module — wraps it in the CommonJS function wrapper, compiles with V8, runs it. This is what `require()` does under the hood after reading a file from disk. |
| **`node.gyp`** | Node's build config (GYP = Generate Your Projects). Lists every `lib/*.js` file to bake into the binary. The patch adds js2bin's files to this list. |
| **V8** | Google's JavaScript engine — the C++ library that parses and runs JS. |
| **libuv** | The C library providing Node's event loop, async I/O, timers, etc. |

## The Overlay System

Overlay-enabled builds (`src/_third_party_main_overlay.js`) add a hot-update mechanism. At startup, before decompressing the embedded app, the loader:

1. Checks `<binaryDir>/overlay/current/` for `bundle.js` + `bundle.js.sig`
2. Verifies an ECDSA P-256 signature against a public key embedded in the binary
3. Verifies a compat string match
4. If valid, runs the overlay JS instead of the embedded JS
5. Falls back to the embedded app on any failure

This lets you ship JS updates without rebuilding the binary. The overlay bundle uses the same brotli+base64 format.
