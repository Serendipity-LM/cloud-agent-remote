export interface SecurityConfig {
  ticket_ttl_seconds: number;
  max_connections: number;
  network_access: boolean;
  danger_full_access: boolean;
}

export interface UIConfig {
  show_tool_messages: boolean;
}

export interface BackendConfig {
  id: string;
  type: "codex" | "opencode";
  bin: string;
  managed: boolean;
  listen: string;
  token_file: string;
  username: string;
  password_file: string;
  providerBaseURL: string;
  allowedModels: string[];
  defaultModel: string;
  ocrModels: string[];
  ocrCommand: string;
  ocrLanguages: string;
  ocrTimeoutMs: number;
  videoFrameCommand?: string;
  videoProbeCommand?: string;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  backend: string | string[];
  backendId: string;
}

export interface Config {
  listen: string;
  access_token: string;
  web_dir: string;
  allowed_origins: string[];
  codex?: Partial<BackendConfig>;
  backends: BackendConfig[];
  security: SecurityConfig;
  ui: UIConfig;
  projects: Project[];
}

export type JsonObject = Record<string, unknown>;
export type RpcId = string | number | null;

export interface RpcEnvelope {
  jsonrpc?: string;
  id?: RpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}
