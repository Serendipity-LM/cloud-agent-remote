import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { BackendConfig } from "./types.js";

export class ManagedProcess {
  #stopping?: Promise<void>;
  constructor(readonly child?: ChildProcess) {}
  async stop(): Promise<void> {
    if (!this.child || this.child.exitCode !== null || this.child.killed) return;
    this.#stopping ??= new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.child?.kill("SIGKILL"), 2_000);
      this.child?.once("exit", () => { clearTimeout(timer); resolve(); });
      this.child?.kill("SIGINT");
    });
    await this.#stopping;
  }
}

export async function ensurePrivateToken(file: string): Promise<string> {
  try {
    const token = (await readFile(file, "utf8")).trim();
    if (token.length >= 24) { await chmod(file, 0o600); return token; }
  } catch {}
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("base64url"); await writeFile(file, `${token}\n`, { mode: 0o600 }); return token;
}

function quoteToml(value: string): string { return JSON.stringify(value); }

export function managedCodexArgs(cfg: BackendConfig): string[] {
  const args: string[] = [];
  if (cfg.providerBaseURL) args.push(
    "-c", `model=${quoteToml(cfg.defaultModel)}`,
    "-c", 'model_provider="cloud_agent_remote"',
    "-c", 'model_providers.cloud_agent_remote.name="Cloud Agent Remote"',
    "-c", `model_providers.cloud_agent_remote.base_url=${quoteToml(cfg.providerBaseURL)}`,
    "-c", 'model_providers.cloud_agent_remote.env_key="CODEX_API_KEY"',
    "-c", 'model_providers.cloud_agent_remote.wire_api="responses"',
  );
  return [...args, "app-server", "--listen", cfg.listen, "--ws-auth", "capability-token", "--ws-token-file", cfg.token_file];
}

function logStderr(name: string, child: ChildProcess): void {
  if (!child.stderr) return;
  const lines = readline.createInterface({ input: child.stderr });
  lines.on("line", (line) => { if (line.trim()) console.error(`${name}: ${line.trim()}`); });
}

async function ensureStartup(child: ChildProcess, delayMs: number, label: string, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve(); }, delayMs);
    const exited = (code: number | null, childSignal: NodeJS.Signals | null) => { cleanup(); reject(new Error(`${label} exited during startup: code=${code} signal=${childSignal}`)); };
    const failed = (error: Error) => { cleanup(); reject(new Error(`start ${label}: ${error.message}`)); };
    const aborted = () => { cleanup(); child.kill("SIGINT"); reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")); };
    const cleanup = () => { clearTimeout(timer); child.off("exit", exited); child.off("error", failed); signal.removeEventListener("abort", aborted); };
    child.once("exit", exited); child.once("error", failed); signal.addEventListener("abort", aborted, { once: true });
  });
}

export async function startManagedCodex(cfg: BackendConfig, signal: AbortSignal): Promise<{ process: ManagedProcess; token: string }> {
  const token = await ensurePrivateToken(cfg.token_file);
  if (!cfg.managed) return { process: new ManagedProcess(), token };
  const child = spawn(cfg.bin, managedCodexArgs(cfg), { stdio: ["ignore", "ignore", "pipe"] }); logStderr("codex", child);
  await ensureStartup(child, 1_200, "codex app-server", signal); return { process: new ManagedProcess(child), token };
}

export async function startManagedOpenCode(cfg: BackendConfig, password: string, signal: AbortSignal): Promise<ManagedProcess> {
  const parsed = new URL(cfg.listen); const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const child = spawn(cfg.bin, ["serve", "--hostname", parsed.hostname, "--port", port, "--pure"], {
    stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, OPENCODE_SERVER_USERNAME: cfg.username, OPENCODE_SERVER_PASSWORD: password },
  });
  logStderr("opencode", child); await ensureStartup(child, 250, "opencode serve", signal); return new ManagedProcess(child);
}
