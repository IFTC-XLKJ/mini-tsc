/**
 * mini-tsc ambient types for the `ffmpeg` module.
 *
 * Thin wrappers around system `ffmpeg`/`ffprobe` executables.
 * Requires ffmpeg to be installed and available on PATH (or specified via options.ffmpegPath).
 */
declare module "ffmpeg" {
  interface FFmpegOptions {
    /** Path to ffmpeg binary. Default: "ffmpeg". */
    ffmpegPath?: string;
    /** Path to ffprobe binary. Default: "ffprobe". */
    ffprobePath?: string;
    /** Working directory for the spawned process. */
    cwd?: string;
    /** If true (default), capture stdout/stderr into the result. */
    captureOutput?: boolean;
  }

  interface FFmpegRunResult {
    ok: boolean;
    exitCode: number;
    stdout: string;
    stderr: string;
    /** Formatted command string for logging/debugging. */
    cmd: string;
    /** Present when the process could not be started or an error occurred. */
    error?: string;
  }

  /**
   * Run ffmpeg asynchronously with the given argument array.
   * @param args Arguments passed to ffmpeg (without the binary name), e.g. ["-i","in.mp4","out.mkv"]
   * @returns Promise resolving to an FFmpegRunResult
   */
  export function run(args: string[], options?: FFmpegOptions): Promise<FFmpegRunResult>;

  /** @alias run */
  export function exec(args: string[], options?: FFmpegOptions): Promise<FFmpegRunResult>;

  /** Synchronous variant of run(). */
  export function runSync(args: string[], options?: FFmpegOptions): FFmpegRunResult;

  interface FFprobeOptions {
    /** Path to ffprobe binary. Default: "ffprobe". */
    ffprobePath?: string;
    /** Working directory for the spawned process. */
    cwd?: string;
  }

  interface FFprobeResult extends FFmpegRunResult {
    /** Parsed JSON output from ffprobe when ok is true. */
    data?: any;
  }

  /**
   * Run ffprobe on a media file and return parsed metadata.
   * Executes: ffprobe -v quiet -print_format json -show_format -show_streams <file>
   */
  export function probe(file: string, options?: FFprobeOptions): FFprobeResult;

  /** @alias probe */
  export function ffprobe(file: string, options?: FFprobeOptions): FFprobeResult;

  /** Returns the ffmpeg version string, or null if unavailable. */
  export function version(): string | null;

  /** Returns true if ffmpeg is available on PATH. */
  export function isAvailable(): boolean;
}
