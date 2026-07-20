import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { detectAttachmentContentType, maxImageBytes } from "./attachments.js";

const maxProcessOutputBytes = 8 * 1024;

interface ExtractedVideoFrame {
  path: string;
  cleanup(): Promise<void>;
}

interface ProcessOutput { stdout: string; stderr: string; }

function runProcess(command: string, args: string[], signal: AbortSignal, timeoutMs: number, label: string): Promise<ProcessOutput> {
  return new Promise((resolve, reject) => {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) { reject(new Error(`${label} timeout is invalid`)); return; }
    let settled = false; let stdoutBytes = 0; let stderrBytes = 0; const stdout: Buffer[] = []; const stderr: Buffer[] = [];
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    const finish = (error?: Error, value: ProcessOutput = { stdout: "", stderr: "" }) => {
      if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener("abort", abort); error ? reject(error) : resolve(value);
    };
    const abort = () => { child.kill("SIGKILL"); finish(new Error(`${label} was cancelled`)); };
    const timeoutLabel = timeoutMs % 1000 === 0 ? `${timeoutMs / 1000} seconds` : `${timeoutMs} ms`;
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(new Error(`${label} timed out after ${timeoutLabel}`)); }, timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxProcessOutputBytes) { child.kill("SIGKILL"); finish(new Error(`${label} output is too large`)); return; }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxProcessOutputBytes) return;
      const bounded = chunk.subarray(0, maxProcessOutputBytes - stderrBytes); stderrBytes += bounded.length; stderr.push(bounded);
    });
    child.once("error", (error) => finish(new Error(`${label} could not start: ${error.message}`)));
    child.once("close", (code, terminatedBy) => {
      if (settled) return;
      if (code !== 0) {
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        finish(new Error(`${label} failed${terminatedBy ? ` (${terminatedBy})` : ""}${detail ? `: ${detail}` : ""}`)); return;
      }
      finish(undefined, { stdout: Buffer.concat(stdout).toString("utf8").trim(), stderr: Buffer.concat(stderr).toString("utf8").trim() });
    });
  });
}

export function videoSamplingPlan(duration: number): { intervalSeconds: number; sampleCount: number } {
  const intervalSeconds = Math.max(1, duration / 300);
  return { intervalSeconds, sampleCount: Math.min(300, Math.max(1, Math.ceil(duration / intervalSeconds))) };
}

function remainingTimeout(deadline: number, label: string): number {
  const remaining = deadline - Date.now();
  if (remaining < 1) throw new Error(`${label} timed out`);
  return remaining;
}

export async function extractRepresentativeVideoFrame(
  videoPath: string,
  signal: AbortSignal,
  timeoutMs: number,
  ffmpegCommand = "ffmpeg",
  ffprobeCommand = "ffprobe",
): Promise<ExtractedVideoFrame> {
  const deadline = Date.now() + timeoutMs;
  const durationOutput = await runProcess(ffprobeCommand, ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", videoPath], signal, remainingTimeout(deadline, "video probe"), "video probe");
  const duration = Number(durationOutput.stdout);
  if (!Number.isFinite(duration) || duration <= 0 || duration > 24 * 60 * 60) throw new Error("video duration is invalid or unsupported");
  const { intervalSeconds, sampleCount } = videoSamplingPlan(duration); const sampleRate = `1/${intervalSeconds.toFixed(6)}`;
  const directory = await mkdtemp(path.join(os.tmpdir(), "ccr-video-frame-")); const framePath = path.join(directory, "representative.png");
  const cleanup = async () => { await rm(directory, { recursive: true, force: true }); };
  try {
    const selection = await runProcess(ffmpegCommand, ["-hide_banner", "-loglevel", "info", "-nostats", "-nostdin", "-i", videoPath, "-vf", `fps=${sampleRate},scale=320:-2:force_original_aspect_ratio=decrease,thumbnail=${sampleCount},showinfo`, "-frames:v", "1", "-f", "null", "-"], signal, remainingTimeout(deadline, "video frame selection"), "video frame selection");
    const timestampMatch = /pts_time:([+\-0-9.eE]+)/.exec(selection.stderr); const timestamp = Number(timestampMatch?.[1]);
    if (!Number.isFinite(timestamp) || timestamp < 0 || timestamp > duration + intervalSeconds) throw new Error("video frame selection did not produce a valid timestamp");
    await runProcess(ffmpegCommand, ["-hide_banner", "-loglevel", "error", "-nostdin", "-ss", timestamp.toFixed(6), "-i", videoPath, "-vf", "scale=1920:-2:force_original_aspect_ratio=decrease", "-frames:v", "1", "-f", "image2", "-y", framePath], signal, remainingTimeout(deadline, "video frame extraction"), "video frame extraction");
    const info = await stat(framePath); if (!info.isFile() || info.size <= 0 || info.size > maxImageBytes) throw new Error("video frame is unavailable or too large");
    const header = await readFile(framePath); if (detectAttachmentContentType(header.subarray(0, 512)) !== "image/png") throw new Error("video frame extraction did not produce a PNG image");
    return { path: framePath, cleanup };
  } catch (error) { await cleanup(); throw error; }
}
