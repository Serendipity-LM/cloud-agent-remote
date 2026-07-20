import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractTextWithTesseract } from "./ocr.js";

test("OCR runner uses a fixed argument vector and returns bounded text", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ccr-ocr-")); const executable = path.join(directory, "fake-ocr");
  await writeFile(executable, "#!/bin/sh\nprintf 'screen text\\n'\n", { mode: 0o700 }); await chmod(executable, 0o700);
  const result = await extractTextWithTesseract("/tmp/image;not-a-command.png", executable, "eng+chi_sim", new AbortController().signal);
  assert.equal(result, "screen text");
});

test("OCR runner fails closed when no text is recognized", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ccr-ocr-")); const executable = path.join(directory, "fake-ocr");
  await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 }); await chmod(executable, 0o700);
  await assert.rejects(extractTextWithTesseract("/tmp/image.png", executable, "eng", new AbortController().signal), /did not recognize/);
});

test("OCR timeout terminates only the current subprocess request", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ccr-ocr-")); const hanging = path.join(directory, "hanging.js"); const working = path.join(directory, "working.js");
  await writeFile(hanging, "setInterval(() => {}, 1000);\n"); await writeFile(working, "process.stdout.write('still available\\n');\n");
  const started = Date.now();
  await assert.rejects(extractTextWithTesseract(hanging, process.execPath, "eng", new AbortController().signal, 40), /timed out after 40 ms/);
  assert.ok(Date.now() - started < 2_000);
  assert.equal(await extractTextWithTesseract(working, process.execPath, "eng", new AbortController().signal, 1_000), "still available");
});
