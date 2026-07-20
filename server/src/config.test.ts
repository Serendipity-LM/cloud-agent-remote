import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyBackendEnvironment, normalizeConfig, requireLoopbackURL } from "./config.js";

async function validRaw(): Promise<Record<string, unknown>> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ccr-config-")); const project = path.join(root, "repo"); await mkdir(project);
  return { listen: ":8787", access_token: "12345678901234567890123456789012", codex: { listen: "ws://127.0.0.1:4222", token_file: path.join(root, "token") }, projects: [{ id: "repo", name: "Repo", path: project }] };
}

test("backend listeners must remain on loopback", () => {
  assert.throws(() => requireLoopbackURL("ws://0.0.0.0:4222", "codex backend listen", "ws", "wss"), /loopback/);
  assert.throws(() => requireLoopbackURL("http://example.com:4096", "opencode backend listen", "http", "https"), /loopback/);
});

test("config applies safe defaults and expands project backends", async () => {
  const raw = await validRaw(); const cfg = await normalizeConfig(raw, os.tmpdir());
  assert.equal(cfg.security.max_connections, 2); assert.equal(cfg.security.ticket_ttl_seconds, 60); assert.equal(cfg.security.danger_full_access, false); assert.equal(cfg.backends[0].type, "codex"); assert.equal(cfg.projects[0].backendId, "codex");
  raw.backends = [{ id: "codex", type: "codex", listen: "ws://127.0.0.1:4222" }, { id: "oc", type: "opencode", listen: "http://127.0.0.1:4096" }]; delete raw.codex; (raw.projects as Record<string, unknown>[])[0].backend = ["codex", "oc"];
  const expanded = await normalizeConfig(raw, os.tmpdir()); assert.deepEqual(expanded.projects.map((project) => [project.id, project.backendId]), [["repo", "codex"], ["repo-oc", "oc"]]); assert.equal(expanded.projects[0].path, expanded.projects[1].path);
});

test("multiple backends require an explicit project binding", async () => {
  const raw = await validRaw(); raw.backends = [{ id: "codex", type: "codex", listen: "ws://127.0.0.1:4222" }, { id: "oc", type: "opencode", listen: "http://127.0.0.1:4096" }]; delete raw.codex;
  await assert.rejects(normalizeConfig(raw, os.tmpdir()), /must specify at least one backend/);
});

test("Codex environment is scoped and fails closed", async () => {
  const cfg = await normalizeConfig(await validRaw(), os.tmpdir());
  applyBackendEnvironment(cfg, { CODEX_BASE_URL: "https://llm.example.com/v1", CODEX_API_KEY: "secret", CODEX_MODELS: "model-a, model-b, model-a", CODEX_DEFAULT_MODEL: "model-b" });
  assert.deepEqual(cfg.backends[0].allowedModels, ["model-a", "model-b"]); assert.equal(cfg.backends[0].defaultModel, "model-b");
  assert.throws(() => applyBackendEnvironment(cfg, { CODEX_BASE_URL: "https://llm.example.com/v1", CODEX_MODELS: "model-a" }), /CODEX_API_KEY/);
  assert.throws(() => applyBackendEnvironment(cfg, { CODEX_BASE_URL: "file:\/\/\/tmp/provider", CODEX_API_KEY: "secret", CODEX_MODELS: "model-a" }), /CODEX_BASE_URL/);
});

test("OpenCode OCR models are qualified, scoped, and fail closed", async () => {
  const raw = await validRaw(); raw.backends = [{ id: "oc", type: "opencode", listen: "http://127.0.0.1:4096" }]; delete raw.codex; (raw.projects as Record<string, unknown>[])[0].backend = "oc";
  const cfg = await normalizeConfig(raw, os.tmpdir());
  applyBackendEnvironment(cfg, { OPENCODE_BASE_URL: "https://llm.example.com/v1", OPENCODE_PROVIDER_ID: "corp", OPENCODE_MODELS: "vision,text-only", OPENCODE_OCR_MODELS: "text-only,opencode/big-pickle,corp/text-only", OCR_LANGUAGES: "eng+chi_sim", OCR_TIMEOUT_SECONDS: "20" });
  assert.deepEqual(cfg.backends[0].ocrModels, ["corp/text-only", "opencode/big-pickle"]); assert.equal(cfg.backends[0].ocrLanguages, "eng+chi_sim"); assert.equal(cfg.backends[0].ocrTimeoutMs, 20_000);
  assert.throws(() => applyBackendEnvironment(cfg, { OPENCODE_BASE_URL: "https://llm.example.com/v1", OPENCODE_MODELS: "vision", OPENCODE_OCR_MODELS: "missing" }), /subset/);
  assert.throws(() => applyBackendEnvironment(cfg, { OPENCODE_MODELS: "vision", OPENCODE_OCR_MODELS: "vision" }), /OPENCODE_BASE_URL/);
  applyBackendEnvironment(cfg, { OPENCODE_OCR_MODELS: "opencode/big-pickle" });
  assert.deepEqual(cfg.backends[0].ocrModels, ["opencode/big-pickle"]);
  assert.throws(() => applyBackendEnvironment(cfg, { OPENCODE_OCR_MODELS: "/missing" }), /invalid qualified/);
  assert.throws(() => applyBackendEnvironment(cfg, { OPENCODE_OCR_MODELS: "opencode/" }), /invalid qualified/);
  assert.throws(() => applyBackendEnvironment(cfg, { OPENCODE_OCR_MODELS: "opencode/big-pickle", OCR_TIMEOUT_SECONDS: "301" }), /between 1 and 300/);
});

test("unknown config fields are rejected", async () => {
  const raw = await validRaw(); raw.unsafe = true; await assert.rejects(normalizeConfig(raw, os.tmpdir()), /unknown field/);
});
