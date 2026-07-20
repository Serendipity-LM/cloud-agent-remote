import { spawn } from "node:child_process";

const maxOCRBytes = 64 * 1024;
const maxErrorBytes = 8 * 1024;
export const defaultOCRTimeoutMs = 300_000;

export async function extractTextWithTesseract(imagePath: string, command: string, languages: string, signal: AbortSignal, timeoutMs = defaultOCRTimeoutMs): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) { reject(new Error("OCR timeout is invalid")); return; }
    let settled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const child = spawn(command, [imagePath, "stdout", "-l", languages, "--psm", "3"], { stdio: ["ignore", "pipe", "pipe"] });
    const finish = (error?: Error, value = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      error ? reject(error) : resolve(value);
    };
    const abort = () => { child.kill("SIGKILL"); finish(new Error("OCR was cancelled")); };
    const timeoutLabel = timeoutMs % 1000 === 0 ? `${timeoutMs / 1000} seconds` : `${timeoutMs} ms`;
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(new Error(`OCR timed out after ${timeoutLabel}`)); }, timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOCRBytes) { child.kill("SIGKILL"); finish(new Error("OCR output is too large")); return; }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxErrorBytes) return;
      const remaining = maxErrorBytes - stderrBytes; const bounded = chunk.subarray(0, remaining); stderrBytes += bounded.length; stderr.push(bounded);
    });
    child.once("error", (error) => finish(new Error(`OCR could not start: ${error.message}`)));
    child.once("close", (code, terminatedBy) => {
      if (settled) return;
      if (code !== 0) {
        const detail = Buffer.concat(stderr).toString("utf8").trim();
        finish(new Error(`OCR failed${terminatedBy ? ` (${terminatedBy})` : ""}${detail ? `: ${detail}` : ""}`));
        return;
      }
      const text = Buffer.concat(stdout).toString("utf8").replace(/\r\n/g, "\n").trim();
      if (!text) { finish(new Error("OCR did not recognize any text")); return; }
      finish(undefined, text);
    });
  });
}
