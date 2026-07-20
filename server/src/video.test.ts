import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractRepresentativeVideoFrame, videoSamplingPlan } from "./video.js";

test("video sampling uses a one second floor and never exceeds 300 candidates", () => {
  assert.deepEqual(videoSamplingPlan(60), { intervalSeconds: 1, sampleCount: 60 });
  assert.deepEqual(videoSamplingPlan(300), { intervalSeconds: 1, sampleCount: 300 });
  assert.deepEqual(videoSamplingPlan(600), { intervalSeconds: 2, sampleCount: 300 });
  assert.deepEqual(videoSamplingPlan(3_600), { intervalSeconds: 12, sampleCount: 300 });
});

test("video frame extraction probes duration and produces one bounded PNG", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ccr-video-test-")); const video = path.join(directory, "video;not-a-command.mp4"); await writeFile(video, "video");
  const probe = path.join(directory, "probe.js"); const ffmpeg = path.join(directory, "ffmpeg.js");
  await writeFile(probe, "#!/usr/bin/env node\nprocess.stdout.write('60\\n');\n", { mode: 0o700 });
  await writeFile(ffmpeg, "#!/usr/bin/env node\nconst fs=require('node:fs'); const args=process.argv.slice(2); if(args.some((arg)=>arg.includes('showinfo'))) process.stderr.write('[Parsed_showinfo_3] n:0 pts:17 pts_time:17.5\\n'); else fs.writeFileSync(args.at(-1), Buffer.from('89504e470d0a1a0a00000000','hex'));\n", { mode: 0o700 });
  await chmod(probe, 0o700); await chmod(ffmpeg, 0o700);
  const extracted = await extractRepresentativeVideoFrame(video, new AbortController().signal, 2_000, ffmpeg, probe);
  assert.equal((await readFile(extracted.path)).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const framePath = extracted.path; await extracted.cleanup(); await assert.rejects(stat(framePath), { code: "ENOENT" });
});

test("video frame extraction fails closed on invalid duration", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ccr-video-test-")); const video = path.join(directory, "video.mp4"); const probe = path.join(directory, "probe.js");
  await writeFile(video, "video"); await writeFile(probe, "#!/usr/bin/env node\nprocess.stdout.write('unknown\\n');\n", { mode: 0o700 }); await chmod(probe, 0o700);
  await assert.rejects(extractRepresentativeVideoFrame(video, new AbortController().signal, 1_000, "ffmpeg", probe), /duration is invalid/);
});
