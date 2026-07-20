import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = new URL("./configure-opencode.mjs", import.meta.url);
const customKeys = [
  "OPENCODE_BASE_URL",
  "OPENCODE_API_KEY",
  "CCR_OPENCODE_API_KEY",
  "OPENCODE_PROVIDER_ID",
  "OPENCODE_PROVIDER_NAME",
  "OPENCODE_MODELS",
  "OPENCODE_DEFAULT_MODEL",
  "OPENCODE_OCR_MODELS",
];

test("generates an OpenAI-compatible provider without writing the API key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ccr-opencode-"));
  const output = join(directory, "opencode.json");

  run(output, {
    OPENCODE_BASE_URL: "https://llm.example.com/v1",
    CCR_OPENCODE_API_KEY: "test-secret",
    OPENCODE_PROVIDER_ID: "corp",
    OPENCODE_PROVIDER_NAME: "Corp Gateway",
    OPENCODE_MODELS: "qwen3-coder-plus, deepseek-chat",
    OPENCODE_DEFAULT_MODEL: "deepseek-chat",
    OPENCODE_OCR_MODELS: "corp/deepseek-chat,opencode/big-pickle",
  });

  const raw = await readFile(output, "utf8");
  const config = JSON.parse(raw);
  assert.equal(config.model, "corp/deepseek-chat");
  assert.equal(config.provider.corp.options.baseURL, "https://llm.example.com/v1");
  assert.equal(config.provider.corp.options.apiKey, "{env:CCR_OPENCODE_API_KEY}");
  assert.deepEqual(Object.keys(config.provider.corp.models), ["qwen3-coder-plus", "deepseek-chat"]);
  assert.deepEqual(config.provider.corp.models["deepseek-chat"].modalities, {
    input: ["text"],
    output: ["text"],
  });
  assert.deepEqual(config.provider.corp.models["qwen3-coder-plus"].modalities.input, ["text", "image", "video"]);
  assert.equal(raw.includes("test-secret"), false);
});

test("removes only a previously generated config when custom provider is disabled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ccr-opencode-"));
  const generated = join(directory, "generated.json");
  const manual = join(directory, "manual.json");
  const env = {
    OPENCODE_BASE_URL: "https://llm.example.com/v1",
    CCR_OPENCODE_API_KEY: "test-secret",
    OPENCODE_MODELS: "model-a",
  };

  run(generated, env);
  await writeFile(manual, "{\"manual\":true}\n");
  run(generated, {});
  run(manual, {});

  await assert.rejects(readFile(generated, "utf8"), { code: "ENOENT" });
  assert.equal(await readFile(manual, "utf8"), "{\"manual\":true}\n");
});

test("rejects a default model outside the configured model list", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ccr-opencode-"));
  const output = join(directory, "opencode.json");

  assert.throws(() => run(output, {
    OPENCODE_BASE_URL: "https://llm.example.com/v1",
    CCR_OPENCODE_API_KEY: "test-secret",
    OPENCODE_MODELS: "model-a",
    OPENCODE_DEFAULT_MODEL: "model-b",
  }));
});

test("rejects OCR models outside the configured model list", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ccr-opencode-"));
  const output = join(directory, "opencode.json");
  assert.throws(() => run(output, {
    OPENCODE_BASE_URL: "https://llm.example.com/v1",
    CCR_OPENCODE_API_KEY: "test-secret",
    OPENCODE_MODELS: "model-a",
    OPENCODE_OCR_MODELS: "model-b",
  }));
});

test("accepts qualified OCR models from another provider", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ccr-opencode-"));
  const output = join(directory, "opencode.json");
  run(output, {
    OPENCODE_BASE_URL: "https://llm.example.com/v1",
    CCR_OPENCODE_API_KEY: "test-secret",
    OPENCODE_PROVIDER_ID: "corp",
    OPENCODE_MODELS: "model-a",
    OPENCODE_OCR_MODELS: "opencode/big-pickle",
  });
  const config = JSON.parse(await readFile(output, "utf8"));
  assert.deepEqual(config.provider.corp.models["model-a"].modalities.input, ["text", "image", "video"]);
});

test("rejects credentials embedded in the provider URL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ccr-opencode-"));
  const output = join(directory, "opencode.json");

  assert.throws(() => run(output, {
    OPENCODE_BASE_URL: "https://user:password@llm.example.com/v1",
    CCR_OPENCODE_API_KEY: "test-secret",
    OPENCODE_MODELS: "model-a",
  }));
});

function run(output, overrides) {
  const env = { ...process.env };
  for (const key of customKeys) delete env[key];
  Object.assign(env, overrides);
  execFileSync(process.execPath, [script.pathname, output], { env, stdio: "pipe" });
}
