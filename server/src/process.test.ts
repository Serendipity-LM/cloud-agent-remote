import assert from "node:assert/strict";
import test from "node:test";
import { managedCodexArgs } from "./process.js";
import type { BackendConfig } from "./types.js";

test("managed Codex args use scoped provider environment", () => {
  const cfg = { id: "codex", type: "codex", bin: "codex", managed: true, listen: "ws://127.0.0.1:4222", token_file: "/tmp/token", username: "", password_file: "", providerBaseURL: "https://llm.example.com/v1", allowedModels: ["model-a"], defaultModel: "model-a", ocrModels: [], ocrCommand: "tesseract", ocrLanguages: "eng+chi_sim", ocrTimeoutMs: 30_000 } satisfies BackendConfig;
  const joined = managedCodexArgs(cfg).join("\n");
  for (const expected of ['model="model-a"', 'model_provider="cloud_agent_remote"', 'model_providers.cloud_agent_remote.base_url="https://llm.example.com/v1"', 'model_providers.cloud_agent_remote.env_key="CODEX_API_KEY"', 'model_providers.cloud_agent_remote.wire_api="responses"', "app-server"]) assert.match(joined, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(joined, /secret/);
});
