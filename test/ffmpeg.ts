import * as ffmpeg from "ffmpeg";

function main(): void {
  console.log("ffmpeg available:", ffmpeg.isAvailable());

  const ver = ffmpeg.version();
  console.log("ffmpeg version:", ver === null ? "null" : ver);

  const versionResult = ffmpeg.runSync(["-version"]);
  console.log("runSync -version ok:", versionResult.ok);
  console.log("runSync -version exitCode:", versionResult.exitCode);
  if (versionResult.cmd) {
    console.log("runSync cmd present:", versionResult.cmd.length > 0);
  }
  if (versionResult.error) {
    console.log("runSync -version error:", versionResult.error);
  }

  const probeResult = ffmpeg.probe("this_file_should_not_exist_ffmpeg_test.mp4");
  console.log("probe missing file ok:", probeResult.ok);
  console.log("probe missing file exitCode:", probeResult.exitCode);
  if (probeResult.error) {
    console.log("probe missing file error:", probeResult.error);
  }
  console.log("probe has data:", probeResult.data !== undefined && probeResult.data !== null);

  console.log("ffmpeg test finished");
}

main();