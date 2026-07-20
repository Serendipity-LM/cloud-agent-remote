#!/usr/bin/env node
import { Application } from "./app.js";
import { startAgentBackends } from "./backends.js";
import { loadConfig } from "./config.js";

function configPath(): string {
  const index = process.argv.indexOf("-config");
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : (process.env.CCR_CONFIG?.trim() || "config.json");
}

async function main(): Promise<void> {
  const cfg = await loadConfig(configPath());
  if (cfg.security.danger_full_access) console.warn("WARNING: security.danger_full_access is enabled; backend tools run without approval or sandbox restrictions");
  const controller = new AbortController(); const stop = () => controller.abort(new Error("shutting down")); process.once("SIGINT", stop); process.once("SIGTERM", stop);
  const backends = await startAgentBackends(cfg, controller.signal); const app = new Application(cfg, backends, controller.signal);
  try {
    await app.listen();
    const aborted = controller.signal.aborted ? Promise.resolve(undefined) : new Promise<undefined>((resolve) => controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    const serverError = await Promise.race([aborted, app.stopped]); if (serverError) throw serverError;
  }
  finally { const timer = setTimeout(() => process.exit(1), 5_000); await app.close().catch(() => {}); await Promise.allSettled([...backends.values()].map((backend) => backend.stop())); clearTimeout(timer); }
}

main().catch((error) => { console.error((error as Error).stack ?? error); process.exitCode = 1; });
