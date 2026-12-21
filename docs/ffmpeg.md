# ffmpeg 模块 - 音视频处理（系统 ffmpeg/ffprobe 封装）

## 概述

`ffmpeg` 模块是对系统已安装的 [FFmpeg](https://ffmpeg.org/) / `ffprobe` 可执行文件的薄封装，方便在 mini-tsc 编译出的原生程序中进行音视频转码、裁剪、提取流、探测媒体信息等操作。

> **注意**：本模块不内嵌 ffmpeg 库实现，而是通过子进程调用本机上的 `ffmpeg` / `ffprobe`。使用前请确保它们已安装并在 `PATH` 中可用（或通过选项指定路径）。

源码位置：`runtime/src/builtins/node_ffmpeg.{c,h}`（同时 `runtime/src/ffmpeg/` 包含上游 FFmpeg 源码树，供参考/构建使用）。

## 导入

```typescript
import * as ffmpeg from 'ffmpeg';
// 或按需命名导入
import { run, runSync, probe, version, isAvailable } from 'ffmpeg';
```

## API

### `run(args, options?): Promise<FFmpegRunResult>`

异步执行 `ffmpeg`（内部以子进程方式调用）。

- `args: string[]` - 传给 ffmpeg 的参数数组（不包含程序名本身）。例如：`['-i', 'in.mp4', '-c:v', 'libx264', 'out.mkv']`
- `options?: FFmpegOptions`
  - `ffmpegPath?: string` - ffmpeg 可执行文件路径，默认 `"ffmpeg"`
  - `cwd?: string` - 工作目录
  - `captureOutput?: boolean` - 是否捕获 stdout/stderr，默认 `true`
- 返回：`Promise<FFmpegRunResult>`

```typescript
import * as ffmpeg from 'ffmpeg';

async function main() {
  const res = await ffmpeg.run(['-i', 'input.mp4', '-vn', '-acodec', 'copy', 'out.aac']);
  if (!res.ok) {
    console.error('ffmpeg failed:', res.exitCode, res.stderr);
  } else {
    console.log('done:', res.cmd);
  }
}
```

### `exec(args, options?)`

`run` 的别名。

### `runSync(args, options?): FFmpegRunResult`

同步执行 `ffmpeg`，阻塞直到完成。

```typescript
import * as ffmpeg from 'ffmpeg';

const res = ffmpeg.runSync(['-version']);
console.log(res.ok, res.exitCode);
console.log(res.stdout);
```

### `probe(file, options?): FFprobeResult`

使用 `ffprobe` 探测媒体文件元数据（执行 `ffprobe -v quiet -print_format json -show_format -show_streams <file>` 并解析 JSON）。

- `file: string` - 媒体文件路径
- `options?: FFprobeOptions`
  - `ffprobePath?: string` - ffprobe 路径，默认 `"ffprobe"`
  - `cwd?: string` - 工作目录
- 返回：`FFprobeResult`（在 `FFmpegRunResult` 基础上，成功时包含 `data` 字段为解析后的对象）

```typescript
import * as ffmpeg from 'ffmpeg';

const info = ffmpeg.probe('input.mp4');
if (info.ok && info.data) {
  console.log(info.data.format);
  console.log(info.data.streams);
} else {
  console.error(info.error || info.stderr);
}
```

### `ffprobe(file, options?)`

`probe` 的别名。

### `version(): string | null`

返回 `ffmpeg -version` 输出的首行版本字符串；不可用时返回 `null`。

### `isAvailable(): boolean`

检测 `ffmpeg` 是否可用（能否成功执行 `ffmpeg -version`）。

## 类型

### `FFmpegRunResult`

```typescript
interface FFmpegRunResult {
  ok: boolean;        // exitCode === 0 且无启动错误
  exitCode: number;   // 进程退出码（启动失败时为 -1）
  stdout: string;     // 捕获的标准输出
  stderr: string;     // 捕获的标准错误
  cmd: string;        // 实际执行命令的可读字符串
  error?: string;     // 启动/执行错误信息（如有）
}
```

### `FFprobeResult`

```typescript
interface FFprobeResult extends FFmpegRunResult {
  data?: any; // ffprobe 输出的解析后 JSON（format/streams 等）
}
```

## 说明与限制

- **依赖外部程序**：需要系统安装 ffmpeg/ffprobe；`isAvailable()` / `version()` 可用于运行前检查。
- **参数传递**：`args` 为参数数组，模块会负责基本的参数拼接与引号处理；请勿把整个命令行作为单个字符串传入。
- **异步语义**：`run/exec` 返回 `Promise`，适合在支持异步流程的代码中使用；需要阻塞式调用时使用 `runSync`。
- **输出捕获**：默认捕获 stdout/stderr 到结果对象；处理超大输出时请注意内存占用。
- **跨平台**：依赖底层子进程/`popen` 行为与本机 ffmpeg 安装；路径分隔符与可执行文件名后缀按平台而异，可用 `ffmpegPath`/`ffprobePath` 显式指定。

## 参见

- [FFmpeg 官方文档](https://ffmpeg.org/documentation.html)
- [child_process 模块](./child_process.md) - 通用子进程执行
