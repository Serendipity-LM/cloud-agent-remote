import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { realpath, stat } from "node:fs/promises";
import type { BackendConfig, Config, Project } from "./types.js";

const backendKeys = new Set(["id", "type", "bin", "managed", "listen", "token_file", "username", "password_file"]);
const configKeys = new Set(["listen", "access_token", "web_dir", "allowed_origins", "codex", "backends", "security", "ui", "projects"]);
const projectKeys = new Set(["id", "name", "path", "backend"]);
const securityKeys = new Set(["ticket_ttl_seconds", "max_connections", "network_access", "danger_full_access"]);
const uiKeys = new Set(["show_tool_messages"]);

function assertObject(value: unknown, message: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(message);
}

function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, scope: string): void {
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`decode config: unknown field ${scope}.${key}`);
}

function text(value: unknown): string { return typeof value === "string" ? value : ""; }
function bool(value: unknown): boolean { return value === true; }
function integer(value: unknown): number { return typeof value === "number" && Number.isInteger(value) ? value : 0; }

function parseBackend(raw: unknown): BackendConfig {
  assertObject(raw, "decode config: backend must be an object");
  rejectUnknown(raw, backendKeys, "backends[]");
  return {
    id: text(raw.id), type: text(raw.type).toLowerCase() as BackendConfig["type"], bin: text(raw.bin),
    managed: bool(raw.managed), listen: text(raw.listen), token_file: text(raw.token_file),
    username: text(raw.username), password_file: text(raw.password_file), providerBaseURL: "", allowedModels: [], defaultModel: "",
    ocrModels: [], ocrCommand: "tesseract", ocrLanguages: "eng+chi_sim", ocrTimeoutMs: 300_000,
  };
}

function absoluteSecretPath(baseDir: string, configured: string, fallback: string): string {
  if (!configured) return path.join(baseDir, "data", fallback);
  return path.isAbsolute(configured) ? configured : path.join(baseDir, configured);
}

export function requireLoopbackURL(raw: string, field: string, ...schemes: string[]): void {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error(`${field} must be a valid URL`); }
  if (!schemes.includes(parsed.protocol.slice(0, -1))) throw new Error(`${field} must use ${schemes.join(" or ")}`);
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const loopback = host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
  if (!loopback) throw new Error(`${field} must use a loopback host`);
}

export function parseConfiguredModels(value: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value.split(",")) {
    const model = candidate.trim();
    if (!model) continue;
    if (model.length > 256) throw new Error(`configured model ${JSON.stringify(model)} is too long`);
    if (!seen.has(model)) { seen.add(model); result.push(model); }
  }
  return result;
}

export function applyBackendEnvironment(cfg: Config, env: NodeJS.ProcessEnv = process.env): void {
  if (cfg.backends.some((backend) => backend.type === "codex")) {
    const baseURL = (env.CODEX_BASE_URL ?? "").trim();
    const apiKey = (env.CODEX_API_KEY ?? "").trim();
    const modelsValue = (env.CODEX_MODELS ?? "").trim();
    let defaultModel = (env.CODEX_DEFAULT_MODEL ?? "").trim();
    if (!baseURL) {
      if (modelsValue || defaultModel) throw new Error("CODEX_BASE_URL is required when Codex models are configured");
    } else {
      if (!apiKey) throw new Error("CODEX_API_KEY is required when CODEX_BASE_URL is set");
      let parsed: URL;
      try { parsed = new URL(baseURL); } catch { throw new Error("CODEX_BASE_URL must be an http or https URL without credentials or a fragment"); }
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
        throw new Error("CODEX_BASE_URL must be an http or https URL without credentials or a fragment");
      }
      const models = parseConfiguredModels(modelsValue);
      if (!models.length) throw new Error("CODEX_MODELS must contain at least one model ID when CODEX_BASE_URL is set");
      defaultModel ||= models[0];
      if (!models.includes(defaultModel)) throw new Error("CODEX_DEFAULT_MODEL must be included in CODEX_MODELS");
      for (const backend of cfg.backends) if (backend.type === "codex") {
        backend.providerBaseURL = baseURL; backend.allowedModels = [...models]; backend.defaultModel = defaultModel;
      }
    }
  }

  if (cfg.backends.some((backend) => backend.type === "opencode")) {
    const ocrValue = (env.OPENCODE_OCR_MODELS ?? "").trim();
    if (!ocrValue) return;
    const baseURL = (env.OPENCODE_BASE_URL ?? "").trim();
    const providerID = (env.OPENCODE_PROVIDER_ID ?? "custom").trim();
    const models = parseConfiguredModels((env.OPENCODE_MODELS ?? "").trim());
    const ocrModelIDs = parseConfiguredModels(ocrValue);
    const qualified = new Set<string>();
    for (const model of ocrModelIDs) {
      const divider = model.indexOf("/");
      if (divider < 0) {
        if (!baseURL) throw new Error("OPENCODE_BASE_URL is required for unqualified OPENCODE_OCR_MODELS entries");
        if (!models.includes(model)) throw new Error("unqualified OPENCODE_OCR_MODELS entries must be a subset of OPENCODE_MODELS");
        qualified.add(`${providerID}/${model}`);
        continue;
      }
      const qualifiedProvider = model.slice(0, divider); const qualifiedModel = model.slice(divider + 1);
      if (!qualifiedProvider || qualifiedProvider.length > 128 || !qualifiedModel || qualifiedModel.length > 192) {
        throw new Error(`invalid qualified OpenCode OCR model: ${model}`);
      }
      if (baseURL && qualifiedProvider === providerID && !models.includes(qualifiedModel)) {
        throw new Error("custom provider OPENCODE_OCR_MODELS entries must be included in OPENCODE_MODELS");
      }
      qualified.add(model);
    }
    const command = (env.OCR_COMMAND ?? "tesseract").trim();
    const languages = (env.OCR_LANGUAGES ?? "eng+chi_sim").trim();
    const timeoutSeconds = Number((env.OCR_TIMEOUT_SECONDS ?? "30").trim());
    if (!command || Buffer.byteLength(command) > 4096 || command.includes("\0")) throw new Error("OCR_COMMAND is invalid");
    if (!languages || languages.length > 128 || !/^[A-Za-z0-9_+.-]+$/.test(languages)) throw new Error("OCR_LANGUAGES is invalid");
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) throw new Error("OCR_TIMEOUT_SECONDS must be an integer between 1 and 300");
    for (const backend of cfg.backends) if (backend.type === "opencode") {
      backend.ocrModels = [...qualified]; backend.ocrCommand = command; backend.ocrLanguages = languages; backend.ocrTimeoutMs = timeoutSeconds * 1000;
    }
  }
}

export async function normalizeConfig(raw: Record<string, unknown>, baseDir: string): Promise<Config> {
  rejectUnknown(raw, configKeys, "config");
  const securityRaw = raw.security ?? {};
  const uiRaw = raw.ui ?? {};
  assertObject(securityRaw, "decode config: security must be an object");
  assertObject(uiRaw, "decode config: ui must be an object");
  rejectUnknown(securityRaw, securityKeys, "security");
  rejectUnknown(uiRaw, uiKeys, "ui");
  const environmentToken = (process.env.CCR_ACCESS_TOKEN ?? "").trim();
  const accessToken = environmentToken || text(raw.access_token).trim();
  if (accessToken.length < 24) throw new Error("access_token must contain at least 24 characters");
  let backends = Array.isArray(raw.backends) ? raw.backends.map(parseBackend) : [];
  if (!backends.length) {
    const legacy = raw.codex ?? {};
    assertObject(legacy, "decode config: codex must be an object");
    backends = [parseBackend({ id: "codex", type: "codex", ...legacy })];
  }
  const ids = new Set<string>();
  for (const backend of backends) {
    backend.id = backend.id.trim(); backend.type = backend.type.trim().toLowerCase() as BackendConfig["type"];
    if (!backend.id) throw new Error("every backend needs a non-empty id");
    if (ids.has(backend.id)) throw new Error(`duplicate backend id ${JSON.stringify(backend.id)}`);
    ids.add(backend.id);
    if (backend.type === "codex") {
      backend.bin ||= "codex"; backend.listen ||= "ws://127.0.0.1:4222";
      requireLoopbackURL(backend.listen, "codex backend listen", "ws", "wss");
      backend.token_file = absoluteSecretPath(baseDir, backend.token_file, "app-server-token");
    } else if (backend.type === "opencode") {
      backend.bin ||= "opencode"; backend.listen ||= "http://127.0.0.1:4096";
      requireLoopbackURL(backend.listen, "opencode backend listen", "http", "https");
      const parsed = new URL(backend.listen);
      if (backend.managed && parsed.protocol === "https:") throw new Error(`managed opencode backend ${JSON.stringify(backend.id)} must use loopback HTTP`);
      if (backend.managed && !parsed.port) throw new Error(`managed opencode backend ${JSON.stringify(backend.id)} must specify a port`);
      if (backend.managed && parsed.pathname !== "/") throw new Error(`managed opencode backend ${JSON.stringify(backend.id)} cannot use a URL path`);
      backend.username ||= "opencode";
      backend.password_file = absoluteSecretPath(baseDir, backend.password_file, "opencode-server-password");
    } else throw new Error(`backend ${JSON.stringify(backend.id)} has unsupported type ${JSON.stringify(backend.type)}`);
  }
  const projectsRaw = raw.projects;
  if (!Array.isArray(projectsRaw)) throw new Error("at least one project is required");
  const configIds = new Set<string>(); const bindingIds = new Set<string>(); const projects: Project[] = [];
  for (const candidate of projectsRaw) {
    assertObject(candidate, "decode config: project must be an object"); rejectUnknown(candidate, projectKeys, "projects[]");
    const id = text(candidate.id).trim(); const name = text(candidate.name).trim(); const configuredPath = text(candidate.path);
    if (!id || !name) throw new Error("every project needs a non-empty id and name");
    if (configIds.has(id)) throw new Error(`duplicate project id ${JSON.stringify(id)}`); configIds.add(id);
    if (!path.isAbsolute(configuredPath)) throw new Error(`project ${JSON.stringify(id)} path must be absolute`);
    let canonical: string;
    try { const info = await stat(configuredPath); if (!info.isDirectory()) throw new Error("not directory"); canonical = await realpath(path.resolve(configuredPath)); }
    catch { throw new Error(`project ${JSON.stringify(id)} path is unavailable`); }
    const value = candidate.backend;
    let selected = Array.isArray(value) ? value.map(text) : typeof value === "string" ? [value] : [];
    if (!selected.length && backends.length === 1) selected = [backends[0].id];
    if (!selected.length) throw new Error(`project ${JSON.stringify(id)} must specify at least one backend`);
    const seen = new Set<string>();
    selected.forEach((value, index) => {
      const backendId = value.trim();
      if (!ids.has(backendId)) throw new Error(`project ${JSON.stringify(id)} references unknown backend ${JSON.stringify(backendId)}`);
      if (seen.has(backendId)) throw new Error(`project ${JSON.stringify(id)} references backend ${JSON.stringify(backendId)} more than once`); seen.add(backendId);
      const bindingId = index ? `${id}-${backendId}` : id;
      if (bindingIds.has(bindingId)) throw new Error(`project/backend bindings produce duplicate id ${JSON.stringify(bindingId)}`); bindingIds.add(bindingId);
      projects.push({ id: bindingId, name, path: canonical, backend: backendId, backendId });
    });
  }
  if (!projects.length) throw new Error("at least one project is required");
  const ttl = integer(securityRaw.ticket_ttl_seconds); const max = integer(securityRaw.max_connections);
  const cfg: Config = {
    listen: text(raw.listen).trim() || ":8787", access_token: accessToken,
    web_dir: text(raw.web_dir) ? (path.isAbsolute(text(raw.web_dir)) ? text(raw.web_dir) : path.join(baseDir, text(raw.web_dir))) : "",
    allowed_origins: Array.isArray(raw.allowed_origins) && raw.allowed_origins.length ? raw.allowed_origins.map(text) : ["http://localhost", "https://localhost"],
    backends, projects,
    security: { ticket_ttl_seconds: ttl > 0 && ttl <= 300 ? ttl : 60, max_connections: max > 0 && max <= 16 ? max : 2, network_access: bool(securityRaw.network_access), danger_full_access: bool(securityRaw.danger_full_access) },
    ui: { show_tool_messages: bool(uiRaw.show_tool_messages) },
  };
  applyBackendEnvironment(cfg);
  return cfg;
}

export async function loadConfig(file: string): Promise<Config> {
  let raw: unknown;
  try { raw = JSON.parse(await readFile(file, "utf8")); } catch (error) { throw new Error(`read/decode config: ${(error as Error).message}`); }
  assertObject(raw, "decode config: root must be an object");
  return normalizeConfig(raw, path.dirname(file));
}

export function findProject(cfg: Config, id: string): Project | undefined { return cfg.projects.find((project) => project.id === id); }
export function findBackend(cfg: Config, id: string): BackendConfig | undefined { return cfg.backends.find((backend) => backend.id === id); }
