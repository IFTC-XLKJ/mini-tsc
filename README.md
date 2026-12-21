# mini-tsc

https://iftc.koyeb.app/mini-tsc

A simple TypeScript compiler. It can compile TypeScript code to Executable files.

Supported Platform: Windows/Linux(include Termux)

Not Supported Platform: MacOS

## Usage

```bash
npm install
npm run build
node dist/cli/index.js compile <input_ts_file> -o <output_exec_file>
# Compile to shared library (.dll on Windows, .so on Linux)
node dist/cli/index.js compile <input_ts_file> -o <output_exec_file> --shared
# Generate TypeScript file that can be easily invoked from Node,js, Deno, and Bun. (`--node` default use `koffi` lib, so you can use `--node-ffi` to use `node:ffi`)
node dist/cli/index.js compile <input_ts_file> -o <output_exec_file> --shared --node --deno --bun
```

## Example

```bash
node dist/cli/index.js compile test/all.ts -o all
```

## License

[MIT](LICENSE)
