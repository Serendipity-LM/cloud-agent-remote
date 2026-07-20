import { FormEvent, TouchEvent as ReactTouchEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  BookOpen,
  FlaskConical,
  Image,
  LogOut,
  Menu,
  MessageSquare,
  Palette,
  PanelLeft,
  Paperclip,
  PencilLine,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
  Video,
  X,
  type LucideIcon,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { fetchServerInfo, issueTicket, normalizeEndpoint, uploadAttachment } from "./api";
import {
  AgentSocket,
  applyNotificationToRuntimes,
  emptyThreadRuntime,
  groupMessagesForDisplay,
  isCompletedActivityGroup,
  mergeThreadRuntime,
  messagesForDisplay,
  runtimeFromThread,
  shouldShowWaitingIndicator,
  type ThreadRuntimes,
} from "./agent";
import { chooseProject, listWorkspaces, projectsForWorkspace, workspaceID } from "./project-selection";
import type { AgentModel, AgentThread, ApprovalRequest, ChatAttachment, ChatMessage, JsonRpcNotification, Project, UploadedAttachment } from "./types";

type ConnectionStatus = "idle" | "loading" | "connected" | "error";
type ThemePreference = "system" | "light" | "dark";

type PendingAttachment = {
  id: string;
  file: File;
  kind: "image" | "video";
  previewUrl: string;
  uploaded?: UploadedAttachment;
  uploadedProjectId?: string;
};

class AttachmentUploadError extends Error {}

const savedEndpoint = localStorage.getItem("ccr.endpoint") ?? "";
const savedToken = localStorage.getItem("ccr.token") ?? sessionStorage.getItem("ccr.token") ?? "";
const savedShowToolMessages = localStorage.getItem("ccr.showToolMessages");
const savedSidebarCollapsed = localStorage.getItem("ccr.sidebarCollapsed") === "true";
const savedTheme = readThemePreference();

export default function App() {
  const [endpoint, setEndpoint] = useState(savedEndpoint);
  const [token, setToken] = useState(savedToken);
  const [rememberToken, setRememberToken] = useState(Boolean(localStorage.getItem("ccr.token")));
  const [projects, setProjects] = useState<Project[]>([]);
  const [workspaceId, setWorkspaceId] = useState(localStorage.getItem("ccr.workspace") ?? "");
  const [projectId, setProjectId] = useState(localStorage.getItem("ccr.project") ?? "");
  const [threads, setThreads] = useState<AgentThread[]>([]);
  const [models, setModels] = useState<AgentModel[]>([]);
  const [selectedModel, setSelectedModel] = useState("");
  const [currentThread, setCurrentThread] = useState<AgentThread | null>(null);
  const [threadRuntimes, setThreadRuntimes] = useState<ThreadRuntimes>({});
  const [composer, setComposer] = useState("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [uploadingAttachments, setUploadingAttachments] = useState(false);
  const [attachmentError, setAttachmentError] = useState("");
  const [status, setStatus] = useState<ConnectionStatus>("idle");
  const [statusText, setStatusText] = useState("尚未连接");
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [deleteCandidate, setDeleteCandidate] = useState<AgentThread | null>(null);
  const [deletingThreadId, setDeletingThreadId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(savedSidebarCollapsed);
  const [theme, setTheme] = useState<ThemePreference>(savedTheme);
  const [narrowViewport, setNarrowViewport] = useState(() => window.matchMedia("(max-width: 820px)").matches);
  const [showToolMessages, setShowToolMessages] = useState(savedShowToolMessages === "true");
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [expandedActivityGroups, setExpandedActivityGroups] = useState<Set<string>>(() => new Set());
  const clientRef = useRef<AgentSocket | null>(null);
  const currentThreadRef = useRef<AgentThread | null>(null);
  const threadRuntimesRef = useRef<ThreadRuntimes>({});
  const deletedThreadIdsRef = useRef(new Set<string>());
  const threadSelectionRef = useRef(0);
  const messageScrollRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composerRevisionRef = useRef(0);
  const attachmentRevisionRef = useRef(0);
  const followOutputRef = useRef(true);
  const lastMessageScrollTopRef = useRef(0);
  const sidebarTouchStartRef = useRef<{ x: number; y: number } | null>(null);
  const attachmentPreviewUrlsRef = useRef(new Set<string>());

  const workspaces = useMemo(() => listWorkspaces(projects), [projects]);
  const backendProjects = useMemo(
    () => projectsForWorkspace(projects, workspaceId),
    [projects, workspaceId],
  );
  const selectedProject = useMemo(() => projects.find((project) => project.ID === projectId), [projects, projectId]);
  const selectedModelInfo = useMemo(() => models.find((model) => model.model === selectedModel), [models, selectedModel]);
  const agentName = selectedProject?.BackendName ?? "Agent";
  const currentRuntime = currentThread ? (threadRuntimes[currentThread.id] ?? emptyThreadRuntime()) : emptyThreadRuntime();
  const messages = currentRuntime.messages;
  const running = currentRuntime.running;
  const activeTurnId = currentRuntime.activeTurnId;
  const visibleMessages = useMemo(() => messagesForDisplay(messages, showToolMessages), [messages, showToolMessages]);
  const messageGroups = useMemo(() => groupMessagesForDisplay(visibleMessages), [visibleMessages]);
  const showWaitingIndicator = shouldShowWaitingIndicator(visibleMessages, running);
  const activeActor = useMemo(() => {
    const active = [...visibleMessages].reverse().find((message) => message.pending && message.origin);
    return active?.origin ?? agentName;
  }, [agentName, visibleMessages]);
  const visibleApproval = approvals.find((request) => request.params.threadId === currentThread?.id)
    ?? approvals.find((request) => typeof request.params.threadId !== "string")
    ?? null;

  useEffect(() => {
    if (!followOutputRef.current) return;
    const frame = requestAnimationFrame(() => {
      if (!followOutputRef.current) return;
      const container = messageScrollRef.current;
      if (!container) return;
      container.scrollTop = container.scrollHeight;
      setShowJumpToLatest(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [visibleMessages, visibleApproval, showWaitingIndicator]);

  useEffect(() => {
    const input = composerRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
  }, [composer]);

  function releaseAttachmentPreviews() {
    for (const previewUrl of attachmentPreviewUrlsRef.current) URL.revokeObjectURL(previewUrl);
    attachmentPreviewUrlsRef.current.clear();
  }

  useEffect(() => () => releaseAttachmentPreviews(), []);

  useEffect(() => {
    const root = document.documentElement;
    const viewport = window.visualViewport;
    let frame = 0;

    const syncVisibleViewport = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        root.style.setProperty("--app-height", `${Math.round(viewport?.height ?? window.innerHeight)}px`);
        root.style.setProperty("--app-offset-top", `${Math.round(viewport?.offsetTop ?? 0)}px`);
      });
    };

    syncVisibleViewport();
    window.addEventListener("resize", syncVisibleViewport);
    window.addEventListener("orientationchange", syncVisibleViewport);
    viewport?.addEventListener("resize", syncVisibleViewport);
    viewport?.addEventListener("scroll", syncVisibleViewport);

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", syncVisibleViewport);
      window.removeEventListener("orientationchange", syncVisibleViewport);
      viewport?.removeEventListener("resize", syncVisibleViewport);
      viewport?.removeEventListener("scroll", syncVisibleViewport);
      root.style.removeProperty("--app-height");
      root.style.removeProperty("--app-offset-top");
    };
  }, []);

  useEffect(() => () => clientRef.current?.close(), []);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const resolved = theme === "system" ? (mediaQuery.matches ? "dark" : "light") : theme;
      document.documentElement.dataset.theme = resolved;
      document.documentElement.style.colorScheme = resolved === "light" ? "light" : "dark";
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", themeColor(resolved));
    };
    applyTheme();
    if (theme === "system") mediaQuery.addEventListener("change", applyTheme);
    return () => mediaQuery.removeEventListener("change", applyTheme);
  }, [theme]);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(max-width: 820px)");
    const updateViewport = () => setNarrowViewport(mediaQuery.matches);
    updateViewport();
    mediaQuery.addEventListener("change", updateViewport);
    return () => mediaQuery.removeEventListener("change", updateViewport);
  }, []);

  useEffect(() => {
    if (!sidebarOpen || status !== "connected") return;
    document.body.classList.add("sidebar-open");
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSidebarOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.body.classList.remove("sidebar-open");
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [sidebarOpen, status]);

  useEffect(() => {
    if (!deleteCandidate || deletingThreadId) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setDeleteCandidate(null);
      setDeleteError("");
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [deleteCandidate, deletingThreadId]);

  function updateThreadRuntimes(update: (current: ThreadRuntimes) => ThreadRuntimes) {
    setThreadRuntimes((current) => {
      const next = update(current);
      threadRuntimesRef.current = next;
      return next;
    });
  }

  function replaceThreadRuntimes(next: ThreadRuntimes) {
    threadRuntimesRef.current = next;
    setThreadRuntimes(next);
  }

  function selectCurrentThread(thread: AgentThread | null) {
    currentThreadRef.current = thread;
    setCurrentThread(thread);
  }

  function updateComposer(value: string) {
    composerRevisionRef.current += 1;
    setComposer(value);
  }

  function clearDeleteState() {
    setDeleteCandidate(null);
    setDeletingThreadId(null);
    setDeleteError("");
  }

  function openDeleteDialog(thread: AgentThread) {
    setDeleteError("");
    setDeleteCandidate(thread);
  }

  function removeThreadLocally(threadId: string) {
    deletedThreadIdsRef.current.add(threadId);
    setThreads((items) => items.filter((item) => item.id !== threadId));
    updateThreadRuntimes((items) => {
      if (!items[threadId]) return items;
      const next = { ...items };
      delete next[threadId];
      return next;
    });
    if (currentThreadRef.current?.id === threadId) {
      threadSelectionRef.current += 1;
      selectCurrentThread(null);
      resumeFollowingOutput();
    }
    setApprovals((items) => items.filter((request) => request.params.threadId !== threadId));
    setDeleteCandidate((current) => current?.id === threadId ? null : current);
    setDeleteError("");
  }

  async function discoverProjects() {
    setStatus("loading");
    setStatusText("正在验证服务器…");
    try {
      const normalized = normalizeEndpoint(endpoint);
      const serverInfo = await fetchServerInfo(normalized, token.trim());
      const list = serverInfo.projects;
      const savedWorkspace = localStorage.getItem("ccr.workspace") ?? workspaceId;
      const savedProjectID = localStorage.getItem("ccr.project") ?? projectId;
      const savedBackend = localStorage.getItem(backendStorageKey(savedWorkspace));
      const nextProject = chooseProject(list, savedProjectID, savedWorkspace, savedBackend);
      setEndpoint(normalized);
      setProjects(list);
      if (localStorage.getItem("ccr.showToolMessages") === null) setShowToolMessages(serverInfo.ui?.show_tool_messages ?? false);
      setWorkspaceId(nextProject ? workspaceID(nextProject) : "");
      setProjectId(nextProject?.ID ?? "");
      setStatus("idle");
      setStatusText(`服务器可用 · ${list.length} 个项目`);
    } catch (error) {
      fail(error);
    }
  }

  async function connect() {
    if (!projectId) return;
    clearDeleteState();
    setStatus("loading");
    setStatusText(`正在连接 ${agentName}…`);
    clientRef.current?.close();
    try {
      const normalized = normalizeEndpoint(endpoint);
      const wsURL = await issueTicket(normalized, token.trim(), projectId);
      const client = new AgentSocket({
        onNotification: handleNotification,
        onApproval: (request) => setApprovals((items) => [...items.filter((item) => item.id !== request.id), request]),
        onClose: (reason) => {
          clearDeleteState();
          setStatus("error");
          setStatusText(reason);
          updateThreadRuntimes((items) => Object.fromEntries(
            Object.entries(items).map(([id, runtime]) => [id, { ...runtime, running: false, activeTurnId: null }]),
          ) as ThreadRuntimes);
          setSidebarOpen(false);
        },
      });
      await client.connect(wsURL);
      await client.initialize();
      clientRef.current = client;
      deletedThreadIdsRef.current.clear();
      persistConnection(normalized);
      setStatus("connected");
      setStatusText(`${agentName} 已连接`);
      await refreshModels(client);
      await refreshThreads(client);
    } catch (error) {
      fail(error);
    }
  }

  function persistConnection(normalized: string) {
    localStorage.setItem("ccr.endpoint", normalized);
    localStorage.setItem("ccr.workspace", workspaceId);
    localStorage.setItem("ccr.project", projectId);
    if (selectedProject) localStorage.setItem(backendStorageKey(workspaceId), selectedProject.Backend);
    if (rememberToken) {
      localStorage.setItem("ccr.token", token.trim());
      sessionStorage.removeItem("ccr.token");
    } else {
      localStorage.removeItem("ccr.token");
      sessionStorage.setItem("ccr.token", token.trim());
    }
  }

  function selectWorkspace(nextWorkspaceId: string) {
    const candidates = projectsForWorkspace(projects, nextWorkspaceId);
    const savedBackend = localStorage.getItem(backendStorageKey(nextWorkspaceId));
    const nextProject = candidates.find((project) => project.Backend === savedBackend) ?? candidates[0];
    setWorkspaceId(nextWorkspaceId);
    setProjectId(nextProject?.ID ?? "");
  }

  function selectBackend(nextProjectId: string) {
    setProjectId(nextProjectId);
    const project = projects.find((item) => item.ID === nextProjectId);
    if (project) localStorage.setItem(backendStorageKey(workspaceId), project.Backend);
  }

  async function refreshThreads(client = clientRef.current) {
    if (!client) return;
    try {
      const result = await client.request<{ data: AgentThread[] }>("thread/list", { limit: 30 });
      setThreads((result.data ?? []).filter((thread) => !deletedThreadIdsRef.current.has(thread.id)));
    } catch (error) {
      fail(error);
    }
  }

  async function refreshModels(client = clientRef.current) {
    if (!client) return;
    try {
      const result = await client.request<{ data: AgentModel[] }>("model/list", { limit: 100 });
      const available = (result.data ?? []).filter((model) => model.model && !model.hidden);
      const saved = localStorage.getItem(modelStorageKey(projectId)) ?? "";
      const next = available.find((model) => model.model === saved)?.model
        ?? available.find((model) => model.isDefault)?.model
        ?? available[0]?.model
        ?? "";
      setModels(available);
      setSelectedModel(next);
      if (next) localStorage.setItem(modelStorageKey(projectId), next);
    } catch {
      setModels([]);
      setSelectedModel("");
    }
  }

  function updateSelectedModel(model: string) {
    setSelectedModel(model);
    if (model) localStorage.setItem(modelStorageKey(projectId), model);
  }

  async function openThread(thread: AgentThread) {
    const client = clientRef.current;
    if (!client) return;
    setSidebarOpen(false);
    if (currentThread?.id === thread.id) return;
    const selection = ++threadSelectionRef.current;
    resumeFollowingOutput();
    selectCurrentThread(thread);
    const cached = threadRuntimesRef.current[thread.id];
    if (cached?.loaded) {
      if (thread.model && models.some((model) => model.model === thread.model)) updateSelectedModel(thread.model);
      setStatusText(`${agentName} 已连接`);
      return;
    }
    setStatusText("正在恢复会话…");
    try {
      const result = await client.request<{ thread: AgentThread }>("thread/resume", { threadId: thread.id });
      updateThreadRuntimes((items) => ({ ...items, [thread.id]: mergeThreadRuntime(result.thread, items[thread.id]) }));
      if (selection === threadSelectionRef.current && currentThreadRef.current?.id === thread.id) {
        selectCurrentThread(result.thread);
        if (result.thread.model && models.some((model) => model.model === result.thread.model)) updateSelectedModel(result.thread.model);
        setStatusText(`${agentName} 已连接`);
      }
    } catch (error) {
      if (selection === threadSelectionRef.current) fail(error);
    }
  }

  async function newThread() {
    const client = clientRef.current;
    if (!client) return;
    setSidebarOpen(false);
    const selection = ++threadSelectionRef.current;
    try {
      const result = await client.request<{ thread: AgentThread }>("thread/start", selectedModel ? { model: selectedModel } : {});
      if (selection !== threadSelectionRef.current) return;
      resumeFollowingOutput();
      selectCurrentThread(result.thread);
      updateThreadRuntimes((items) => ({ ...items, [result.thread.id]: runtimeFromThread(result.thread) }));
      setThreads((items) => [result.thread, ...items.filter((item) => item.id !== result.thread.id)]);
    } catch (error) {
      fail(error);
    }
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault();
    const submittedComposer = composer;
    const submittedAttachments = attachments;
    const submittedComposerRevision = composerRevisionRef.current;
    const submittedAttachmentRevision = attachmentRevisionRef.current;
    const text = composer.trim();
    const client = clientRef.current;
    if ((!text && attachments.length === 0) || !client || uploadingAttachments) return;
    resumeFollowingOutput();
    let targetThreadId = currentThread?.id ?? "";
    let requestDispatched = false;
    let clearedComposer = false;
    let clearedAttachments = false;
    let restorableAttachments = submittedAttachments;
    try {
      const uploaded = await resolveAttachments();
      restorableAttachments = submittedAttachments.map((item, index) => ({
        ...item,
        uploaded: uploaded[index],
        uploadedProjectId: projectId,
      }));
      const ocrMediaInput = selectedModelInfo?.imageInputMode === "ocr" || selectedModelInfo?.videoInputMode === "ocr";
      const openCodeMediaInput = selectedProject?.BackendName === "OpenCode";
      const directImageInput = !ocrMediaInput && (selectedProject?.BackendName === "Codex" || openCodeMediaInput);
      const attachmentContext = uploaded.length > 0
        ? [
          ocrMediaInput && openCodeMediaInput
            ? "以下附件已由网关上传到当前工作区。图片会直接 OCR；视频会先智能抽取一张代表帧再 OCR，提取文字作为待分析内容提供："
            : openCodeMediaInput
            ? "以下附件已由网关上传到当前工作区，请结合用户任务使用。图片和视频同时作为模型原生多模态输入提供："
            : directImageInput
            ? "以下附件已由网关上传到当前工作区，请结合用户任务使用。图片同时作为视觉输入提供；视频需要通过工作区工具读取或抽帧："
            : "以下附件已由网关上传到当前工作区，请结合用户任务并通过工作区工具读取；视频可按需抽帧：",
          ...uploaded.map((item) => ocrMediaInput && openCodeMediaInput
            ? `- ${item.kind === "image" ? "图片" : "视频"} ${item.name}（将使用 OCR 文字回退）`
            : openCodeMediaInput
              ? `- ${item.kind === "image" ? "图片" : "视频"} ${item.name}（已作为模型输入）`
              : item.kind === "image" && directImageInput
                ? `- 图片 ${item.name}（已作为视觉输入）`
                : `- ${item.kind === "image" ? "图片" : "视频"} ${item.name}: ${item.path}`),
        ].join("\n")
        : "";
      const promptText = [text || "请查看并处理附件。", attachmentContext].filter(Boolean).join("\n\n");
      const displayText = text || "请查看并处理附件。";
      const displayAttachments: ChatAttachment[] = uploaded.map((item, index) => ({
        name: item.name,
        kind: item.kind,
        contentType: item.content_type,
        size: item.size,
        previewUrl: attachments[index]?.previewUrl,
      }));
      let thread = currentThread;
      let runtime = thread ? (threadRuntimesRef.current[thread.id] ?? emptyThreadRuntime(true)) : emptyThreadRuntime(true);
      if (!thread) {
        const result = await client.request<{ thread: AgentThread }>("thread/start", selectedModel ? { model: selectedModel } : {});
        thread = result.thread;
        runtime = runtimeFromThread(thread);
        threadSelectionRef.current += 1;
        selectCurrentThread(thread);
        updateThreadRuntimes((items) => ({ ...items, [thread!.id]: runtime }));
        setThreads((items) => [thread!, ...items.filter((item) => item.id !== thread!.id)]);
      }
      targetThreadId = thread.id;
      updateThreadRuntimes((items) => {
        const current = items[thread!.id] ?? emptyThreadRuntime(true);
        return { ...items, [thread!.id]: { ...current, messages: [...current.messages, { id: `local-${Date.now()}`, role: "user", text: displayText, attachments: displayAttachments }] } };
      });
      const input = [
        { type: "text", text: promptText, text_elements: [] },
        ...uploaded.flatMap((item) => item.kind === "image"
          ? [{ type: "localImage", path: item.path }]
          : openCodeMediaInput ? [{ type: "localVideo", path: item.path }] : []),
      ];
      let request: Promise<unknown>;
      if (runtime.running && runtime.activeTurnId) {
        request = client.request("turn/steer", { threadId: thread.id, expectedTurnId: runtime.activeTurnId, input });
      } else {
        updateThreadRuntimes((items) => {
          const current = items[thread!.id] ?? emptyThreadRuntime(true);
          return { ...items, [thread!.id]: { ...current, running: true } };
        });
        request = client.request("turn/start", { threadId: thread.id, input, ...(selectedModel ? { model: selectedModel } : {}) });
      }
      requestDispatched = true;
      if (composerRevisionRef.current === submittedComposerRevision) {
        clearedComposer = true;
        setComposer("");
      }
      if (attachmentRevisionRef.current === submittedAttachmentRevision) {
        clearedAttachments = true;
        setAttachments([]);
      }
      setAttachmentError("");
      await request;
    } catch (error) {
      if (error instanceof AttachmentUploadError) return;
      if (requestDispatched) {
        if (clearedComposer && composerRevisionRef.current === submittedComposerRevision) setComposer(submittedComposer);
        if (clearedAttachments && attachmentRevisionRef.current === submittedAttachmentRevision) setAttachments(restorableAttachments);
      }
      if (targetThreadId) {
        updateThreadRuntimes((items) => ({ ...items, [targetThreadId]: { ...(items[targetThreadId] ?? emptyThreadRuntime(true)), running: false, activeTurnId: null } }));
      }
      fail(error);
    }
  }

  function selectAttachments(files: FileList | null) {
    if (!files) return;
    attachmentRevisionRef.current += 1;
    setAttachmentError("");
    const selected: PendingAttachment[] = [];
    for (const file of Array.from(files)) {
      const kind = attachmentKind(file);
      if (!kind) {
        setAttachmentError(`${file.name} 不是支持的图片或视频格式`);
        continue;
      }
      const limit = kind === "image" ? 10 * 1024 * 1024 : 50 * 1024 * 1024;
      if (file.size <= 0 || file.size > limit) {
        setAttachmentError(`${file.name} 超过${kind === "image" ? "图片 10 MB" : "视频 50 MB"}限制`);
        continue;
      }
      const previewUrl = URL.createObjectURL(file); attachmentPreviewUrlsRef.current.add(previewUrl);
      selected.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, file, kind, previewUrl });
    }
    setAttachments((current) => {
      const available = Math.max(0, 4 - current.length);
      if (selected.length > available) {
        setAttachmentError("每条消息最多附带 4 个文件");
        for (const item of selected.slice(available)) { URL.revokeObjectURL(item.previewUrl); attachmentPreviewUrlsRef.current.delete(item.previewUrl); }
      }
      return [...current, ...selected.slice(0, available)];
    });
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  function removeAttachment(id: string) {
    attachmentRevisionRef.current += 1;
    setAttachments((items) => {
      const removed = items.find((item) => item.id === id);
      if (removed) { URL.revokeObjectURL(removed.previewUrl); attachmentPreviewUrlsRef.current.delete(removed.previewUrl); }
      return items.filter((item) => item.id !== id);
    });
    setAttachmentError("");
  }

  async function resolveAttachments(): Promise<UploadedAttachment[]> {
    if (attachments.length === 0) return [];
    setUploadingAttachments(true);
    setAttachmentError("");
    const resolved: UploadedAttachment[] = [];
    try {
      const normalized = normalizeEndpoint(endpoint);
      for (const item of attachments) {
        let uploaded = item.uploadedProjectId === projectId ? item.uploaded : undefined;
        if (!uploaded) {
          uploaded = await uploadAttachment(normalized, token.trim(), projectId, item.file);
          const completed = uploaded;
          setAttachments((items) => items.map((candidate) => candidate.id === item.id
            ? { ...candidate, uploaded: completed, uploadedProjectId: projectId }
            : candidate));
        }
        resolved.push(uploaded);
      }
      return resolved;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setAttachmentError(message);
      throw new AttachmentUploadError(message);
    } finally {
      setUploadingAttachments(false);
    }
  }

  async function interrupt() {
    if (!clientRef.current || !currentThread || !activeTurnId) return;
    try {
      await clientRef.current.request("turn/interrupt", { threadId: currentThread.id, turnId: activeTurnId });
    } catch (error) {
      fail(error);
    }
  }

  async function deleteThread() {
    const client = clientRef.current;
    const thread = deleteCandidate;
    if (!client || !thread || deletingThreadId) return;
    setDeletingThreadId(thread.id);
    setDeleteError("");
    try {
      await client.request("thread/archive", { threadId: thread.id });
      removeThreadLocally(thread.id);
      setStatusText(`${agentName} 已连接`);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
      setStatusText(`${agentName} 已连接`);
    } finally {
      setDeletingThreadId(null);
    }
  }

  function handleNotification(event: JsonRpcNotification) {
    const threadId = typeof event.params.threadId === "string" ? event.params.threadId : "";
    if (threadId && deletedThreadIdsRef.current.has(threadId)) return;
    if (event.method === "thread/archived") {
      if (threadId) removeThreadLocally(threadId);
      return;
    }
    updateThreadRuntimes((items) => applyNotificationToRuntimes(items, event));
    if (event.method === "turn/completed") {
      void refreshThreads();
    }
  }

  function answerApproval(accepted: boolean) {
    const client = clientRef.current;
    const request = visibleApproval;
    if (!client || !request) return;
    const legacy = request.method === "execCommandApproval" || request.method === "applyPatchApproval";
    client.respond(request.id, { decision: legacy ? (accepted ? "approved" : "denied") : accepted ? "accept" : "decline" });
    setApprovals((items) => items.filter((item) => item.id !== request.id));
  }

  function disconnect() {
    clientRef.current?.close();
    clientRef.current = null;
    setSidebarOpen(false);
    resumeFollowingOutput();
    setStatus("idle");
    setStatusText("已断开");
    setThreads([]);
    setModels([]);
    setSelectedModel("");
    selectCurrentThread(null);
    replaceThreadRuntimes({});
    deletedThreadIdsRef.current.clear();
    setApprovals([]);
    clearDeleteState();
    releaseAttachmentPreviews();
    attachmentRevisionRef.current += 1;
    setAttachments([]);
    setAttachmentError("");
    setUploadingAttachments(false);
  }

  function updateShowToolMessages(checked: boolean) {
    setShowToolMessages(checked);
    localStorage.setItem("ccr.showToolMessages", String(checked));
  }

  function updateTheme(nextTheme: ThemePreference) {
    setTheme(nextTheme);
    localStorage.setItem("ccr.theme", nextTheme);
  }

  function toggleSidebarCollapsed() {
    setSidebarCollapsed((collapsed) => {
      const next = !collapsed;
      localStorage.setItem("ccr.sidebarCollapsed", String(next));
      return next;
    });
  }

  function beginSidebarSwipe(event: ReactTouchEvent<HTMLElement>) {
    const touch = event.touches[0];
    sidebarTouchStartRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
  }

  function endSidebarSwipe(event: ReactTouchEvent<HTMLElement>) {
    const start = sidebarTouchStartRef.current;
    const touch = event.changedTouches[0];
    sidebarTouchStartRef.current = null;
    if (!start || !touch) return;
    const deltaX = touch.clientX - start.x;
    const deltaY = touch.clientY - start.y;
    if (deltaX < -64 && Math.abs(deltaX) > Math.abs(deltaY) * 1.25) setSidebarOpen(false);
  }

  function handleMessageScroll() {
    const container = messageScrollRef.current;
    if (!container) return;
    const movingUp = container.scrollTop < lastMessageScrollTopRef.current - 1;
    lastMessageScrollTopRef.current = container.scrollTop;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    const isNearBottom = distanceFromBottom <= 72;
    if (movingUp) {
      followOutputRef.current = false;
      setShowJumpToLatest(visibleMessages.length > 0);
      return;
    }
    followOutputRef.current = isNearBottom;
    setShowJumpToLatest(!isNearBottom && visibleMessages.length > 0);
  }

  function resumeFollowingOutput() {
    followOutputRef.current = true;
    lastMessageScrollTopRef.current = 0;
    setShowJumpToLatest(false);
  }

  function jumpToLatest() {
    resumeFollowingOutput();
    const container = messageScrollRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }

  function fail(error: unknown) {
    clearDeleteState();
    setStatus("error");
    setStatusText(error instanceof Error ? error.message : String(error));
  }

  if (status !== "connected") {
    return (
      <main className="connect-page">
        <ThemePicker className="connect-theme-picker" value={theme} onChange={updateTheme} />
        <div className="connect-shell">
          <header className="connect-brand">
            <span className="brand-mark"><Sparkles aria-hidden="true" /></span>
            <span><strong>Cloud Agent</strong><small>Remote workspace</small></span>
          </header>
          <form className="connect-card" onSubmit={(event) => {
            event.preventDefault();
            if (projects.length === 0) void discoverProjects();
            else void connect();
          }}>
            <div className="connect-heading">
              <span className="connect-step">{projects.length === 0 ? "连接服务" : "选择环境"}</span>
              <h1>{projects.length === 0 ? "继续你的工作" : "从哪里开始？"}</h1>
              <p>{projects.length === 0 ? "输入服务地址与访问码，安全连接到远程工作区。" : "选择工作区与智能体，稍后仍可重新连接。"}</p>
            </div>

            {projects.length === 0 ? <>
              <label><span>服务器地址</span><input value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="codex.example.com" autoCapitalize="none" autoComplete="url" /></label>
              <label><span>访问码</span><input value={token} onChange={(e) => setToken(e.target.value)} placeholder="输入访问码" type="password" autoComplete="current-password" /></label>
              <label className="check"><input type="checkbox" checked={rememberToken} onChange={(e) => setRememberToken(e.target.checked)} /><span>记住访问码</span></label>
              <button type="submit" className="primary" disabled={status === "loading" || !token}>验证并继续</button>
            </> : <>
              <div className="server-summary">
                <span className="server-dot" />
                <div><small>已验证服务器</small><strong>{endpoint.replace(/^https?:\/\//, "")}</strong></div>
                <button type="button" className="text-button" onClick={() => setProjects([])}>更换</button>
              </div>
              <label><span>工作区</span><select value={workspaceId} onChange={(e) => selectWorkspace(e.target.value)}>{workspaces.map((workspace) => <option key={workspace.ID} value={workspace.ID}>{workspace.Name}</option>)}</select></label>
              <label><span>后端智能体</span><select value={projectId} onChange={(e) => selectBackend(e.target.value)}>{backendProjects.map((project) => <option key={project.ID} value={project.ID}>{project.BackendName}</option>)}</select></label>
              <button type="submit" className="primary" disabled={status === "loading" || !projectId}>进入工作区</button>
            </>}

            <p className={`status-line ${status}`} aria-live="polite">{status === "loading" && <span className="spinner" />}{(status === "loading" || status === "error") ? statusText : ""}</p>
            <p className="connect-security"><span>✓</span>访问码仅用于建立一次性安全连接</p>
          </form>
        </div>
      </main>
    );
  }

  return (
    <>
    <main className={`workbench${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <aside
        id="conversation-history"
        className={sidebarOpen ? "sidebar open" : "sidebar"}
        aria-label="会话历史"
        aria-hidden={sidebarCollapsed && !narrowViewport ? true : undefined}
        inert={sidebarCollapsed && !narrowViewport ? true : undefined}
        onTouchStart={beginSidebarSwipe}
        onTouchEnd={endSidebarSwipe}
        onTouchCancel={() => { sidebarTouchStartRef.current = null; }}
      >
        <header className="sidebar-header">
          <div className="workspace-identity">
            <span className="workspace-mark">{agentName.slice(0, 1).toUpperCase()}</span>
            <div><p className="eyebrow">{agentName.toUpperCase()}</p><strong>{selectedProject?.Name ?? "Workspace"}</strong></div>
          </div>
          <button className="icon-button desktop-only sidebar-toggle" aria-label="收起侧边栏" aria-controls="conversation-history" aria-expanded="true" onClick={toggleSidebarCollapsed}><Icon name="sidebar" /></button>
          <button className="icon-button mobile-only" aria-label="关闭会话历史" onClick={() => setSidebarOpen(false)}><Icon name="close" /></button>
        </header>
        <div className="sidebar-primary">
          <button className="new-thread" onClick={newThread}><Icon name="compose" /><span>新建会话</span></button>
        </div>
        <div className="history-heading"><span>会话历史</span><small>{threads.length}</small></div>
        <nav className="thread-list" aria-label="历史会话列表">
          {threads.map((thread) => (
            <div key={thread.id} className={`thread${currentThread?.id === thread.id ? " active" : ""}${threadRuntimes[thread.id]?.running ? " running" : ""}`}>
              <button className="thread-open" title={thread.name || thread.preview || "未命名会话"} onClick={() => openThread(thread)}>
                <span className="thread-icon"><Icon name="message" /></span>
                <span className="thread-copy"><strong>{thread.name || thread.preview || "未命名会话"}</strong><small>{formatDate(thread.updatedAt)}</small></span>
                {threadRuntimes[thread.id]?.running ? <span className="thread-running" title="正在后台运行" /> : currentThread?.id === thread.id ? <span className="active-dot" /> : <span />}
              </button>
              <button className="thread-delete" aria-label={`删除会话：${thread.name || thread.preview || "未命名会话"}`} title="删除会话" onClick={() => openDeleteDialog(thread)}><Icon name="trash" /></button>
            </div>
          ))}
          {threads.length === 0 && <p className="empty-list">还没有历史会话</p>}
        </nav>
        <div className="sidebar-settings">
          <ThemePicker value={theme} onChange={updateTheme} />
          <label className="setting-toggle">
            <span className="setting-copy"><strong>显示工具详情</strong><small>命令与文件修改记录</small></span>
            <input type="checkbox" checked={showToolMessages} onChange={(event) => updateShowToolMessages(event.target.checked)} />
            <span className="toggle-track" aria-hidden="true"><span /></span>
          </label>
        </div>
        <footer className="sidebar-footer"><button className="sidebar-action" onClick={() => refreshThreads()}><Icon name="refresh" />刷新</button><button className="sidebar-action danger" onClick={disconnect}><Icon name="logout" />断开</button></footer>
      </aside>
      {sidebarOpen && <button type="button" className="scrim" aria-label="关闭会话历史" onClick={() => setSidebarOpen(false)} />}
      <section className="conversation">
        <header className="topbar">
          <button className="icon-button mobile-only" aria-label="打开会话历史" aria-controls="conversation-history" aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(true)}><Icon name="menu" /></button>
          {sidebarCollapsed && <button className="icon-button desktop-only sidebar-toggle" aria-label="展开侧边栏" aria-controls="conversation-history" aria-expanded="false" onClick={toggleSidebarCollapsed}><Icon name="sidebar" /></button>}
          <div className="topbar-title"><strong>{currentThread?.name || currentThread?.preview || "新会话"}</strong><span><i className="online-dot" />{statusText}</span></div>
          <div className="topbar-actions">
            {models.length > 0 && <label className="model-picker"><span>模型</span><select aria-label="选择模型" value={selectedModel} disabled={running} onChange={(event) => updateSelectedModel(event.target.value)}>{models.map((model) => <option key={model.id} value={model.model}>{model.displayName}{model.description ? ` · ${model.description}` : ""}</option>)}</select></label>}
            {running && <span className="agent-stage" title={`当前执行者：${activeActor}`}><i />{activeActor}</span>}
            {running ? <button className="stop-button" onClick={interrupt}><Icon name="stop" />停止</button> : <span className="ready-pill"><i />空闲</span>}
          </div>
        </header>
        <div ref={messageScrollRef} className="message-scroll" onScroll={handleMessageScroll}>
              {visibleMessages.length === 0 && <section className="welcome"><div className="welcome-orb"><Sparkles aria-hidden="true" /></div><p className="eyebrow">{selectedProject?.Name ?? "REMOTE WORKSPACE"}</p><h2>今天想完成什么？</h2><p>直接描述任务，{agentName} 会在远程工作区执行</p><div className="suggestions"><button onClick={() => updateComposer("检查当前项目状态并告诉我下一步")}><Icon name="activity" /><span><strong>检查项目状态</strong><small>快速了解分支、改动与下一步</small></span></button><button onClick={() => updateComposer("阅读 README 并概括项目架构")}><Icon name="book" /><span><strong>理解代码仓库</strong><small>梳理结构、入口与关键流程</small></span></button><button onClick={() => updateComposer("运行测试并诊断失败原因")}><Icon name="test" /><span><strong>诊断测试问题</strong><small>运行测试并定位失败原因</small></span></button></div></section>}
          {messageGroups.map((group) => {
            const message = group.messages[0];
            const statusMessage = [...group.messages].reverse().find((item) => item.pending || item.status === "error") ?? message;
            const statusLabel = messageStatusLabel(statusMessage);
            const completedGroup = isCompletedActivityGroup(group);
            const expansionKey = `${group.id}:${group.messages.length}`;
            const collapsed = completedGroup && !expandedActivityGroups.has(expansionKey);
            return <article key={group.id} className={`${messageClassName(message)}${group.messages.length > 1 ? " grouped" : ""}`}>
              <div className="message-meta">
                {messageMetaLabel(message, agentName)}
                {statusLabel && <span className={`typing${statusMessage.status === "error" ? " error" : ""}`}>{statusLabel}</span>}
                {completedGroup && <button type="button" className="activity-collapse" aria-expanded={!collapsed} onClick={() => setExpandedActivityGroups((current) => toggleSetValue(current, expansionKey))}>{collapsed ? `已完成 · 展开 ${group.messages.length} 项` : "收起进度"}</button>}
              </div>
              {!collapsed && <div className="message-body">{group.messages.map((item) => <div key={item.id} className="activity-entry">{item.text && <ReactMarkdown remarkPlugins={[remarkGfm]}>{item.text}</ReactMarkdown>}{item.attachments && item.attachments.length > 0 && <MessageAttachments attachments={item.attachments} />}</div>)}</div>}
            </article>;
          })}
          {showWaitingIndicator && <article className="message system activity thinking waiting" aria-live="polite"><div className="message-meta">{activeActor}<span className="typing">正在处理</span></div><div className="message-body"><span className="activity-pulse" />正在分析任务并规划下一步</div></article>}
          {visibleApproval && <section className="approval-card"><p className="eyebrow">需要你的批准</p><h3>{approvalTitle(visibleApproval, agentName)}</h3><pre>{approvalBody(visibleApproval)}</pre><div><button className="deny" onClick={() => answerApproval(false)}>拒绝</button><button className="approve" onClick={() => answerApproval(true)}>允许一次</button></div></section>}
        </div>
        <form className="composer" onSubmit={sendMessage}>
          {showJumpToLatest && <button type="button" className="jump-to-latest" onClick={jumpToLatest}><Icon name="arrowDown" />回到底部</button>}
          <input ref={fileInputRef} className="attachment-input" type="file" accept="image/*,video/*" multiple onChange={(event) => selectAttachments(event.target.files)} />
          <button type="button" className="attachment-button" disabled={uploadingAttachments || attachments.length >= 4} aria-label="添加图片或视频" title="添加图片或视频" onClick={() => fileInputRef.current?.click()}><Icon name="paperclip" /></button>
          {attachments.length > 0 && <div className="attachment-list" aria-label="待发送附件">{attachments.map((item) => <span key={item.id} className="attachment-chip"><Icon name={item.kind} /><span>{item.file.name}</span>{item.uploadedProjectId === projectId && <i title="已上传" />}{uploadingAttachments ? null : <button type="button" aria-label={`移除 ${item.file.name}`} onClick={() => removeAttachment(item.id)}><Icon name="close" /></button>}</span>)}</div>}
          <textarea ref={composerRef} value={composer} onChange={(e) => updateComposer(e.target.value)} placeholder={running ? "继续补充指令（将调整当前任务）" : `给 ${agentName} 发送任务…`} rows={1} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} />
          <button type="submit" className="send-button" disabled={uploadingAttachments || (!composer.trim() && attachments.length === 0)} aria-label="发送"><Icon name="arrowUp" /></button>
          <p className={attachmentError ? "error" : ""}>{attachmentError || (uploadingAttachments ? "正在安全上传附件…" : running ? "发送后会调整当前任务" : selectedProject?.BackendName === "OpenCode" && (selectedModelInfo?.imageInputMode === "ocr" || selectedModelInfo?.videoInputMode === "ocr") ? "附件将通过 OCR 读取" : "Enter 发送 · Shift + Enter 换行")}</p>
        </form>
      </section>
    </main>
    {deleteCandidate && <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !deletingThreadId) clearDeleteState(); }}>
      <section className="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="delete-thread-title" aria-describedby="delete-thread-description">
        <div className="dialog-icon"><Icon name="trash" /></div>
        <h2 id="delete-thread-title">删除这个会话？</h2>
        <p id="delete-thread-description">“{deleteCandidate.name || deleteCandidate.preview || "未命名会话"}”将从历史列表中删除，会话中的消息和工具记录也会一并移除。</p>
        {threadRuntimes[deleteCandidate.id]?.running && <p className="dialog-warning">该会话仍在运行，删除会结束或丢弃它的后续输出。</p>}
        {deleteError && <p className="dialog-error" role="alert">删除失败：{deleteError}</p>}
        <div className="dialog-actions"><button disabled={Boolean(deletingThreadId)} onClick={clearDeleteState}>取消</button><button className="delete-confirm" disabled={Boolean(deletingThreadId)} onClick={deleteThread}>{deletingThreadId ? "正在删除…" : "删除"}</button></div>
      </section>
    </div>}
    </>
  );
}

type IconName = "activity" | "arrowDown" | "arrowUp" | "book" | "close" | "compose" | "image" | "logout" | "menu" | "message" | "palette" | "paperclip" | "refresh" | "sidebar" | "stop" | "test" | "trash" | "video";

const icons: Record<IconName, LucideIcon> = {
  activity: Activity,
  arrowDown: ArrowDown,
  arrowUp: ArrowUp,
  book: BookOpen,
  close: X,
  compose: PencilLine,
  image: Image,
  logout: LogOut,
  menu: Menu,
  message: MessageSquare,
  palette: Palette,
  paperclip: Paperclip,
  refresh: RefreshCw,
  sidebar: PanelLeft,
  stop: Square,
  test: FlaskConical,
  trash: Trash2,
  video: Video,
};

function Icon({ name }: { name: IconName }) {
  const Component = icons[name];
  return <Component className="app-icon" strokeWidth={1.8} aria-hidden="true" />;
}

function ThemePicker({ value, onChange, className = "" }: { value: ThemePreference; onChange: (theme: ThemePreference) => void; className?: string }) {
  return <label className={`theme-picker ${className}`.trim()}>
    <Icon name="palette" />
    <span>界面主题</span>
    <select aria-label="界面主题" value={value} onChange={(event) => onChange(event.target.value as ThemePreference)}>
      <option value="system">跟随系统</option>
      <option value="light">浅色</option>
      <option value="dark">深色</option>
    </select>
  </label>;
}

function readThemePreference(): ThemePreference {
  const saved = localStorage.getItem("ccr.theme");
  return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
}

function themeColor(theme: Exclude<ThemePreference, "system">): string {
  if (theme === "light") return "#f7f8fa";
  return "#212121";
}

function formatDate(seconds: number): string {
  if (!seconds) return "";
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(seconds * 1000));
}

function modelStorageKey(projectId: string): string {
  return `ccr.model.${projectId}`;
}

function backendStorageKey(workspaceId: string): string {
  return `ccr.backend.${workspaceId}`;
}

function attachmentKind(file: File): "image" | "video" | null {
  const type = file.type.toLowerCase();
  if (["image/jpeg", "image/png", "image/gif", "image/webp"].includes(type)) return "image";
  if (["video/mp4", "video/quicktime", "video/webm"].includes(type)) return "video";
  const extension = file.name.toLowerCase().split(".").pop();
  if (["jpg", "jpeg", "png", "gif", "webp"].includes(extension ?? "")) return "image";
  if (["mp4", "mov", "webm"].includes(extension ?? "")) return "video";
  return null;
}

function MessageAttachments({ attachments }: { attachments: ChatAttachment[] }) {
  return <div className="message-attachments" aria-label="消息附件">{attachments.map((attachment, index) => <div key={`${attachment.name}-${index}`} className={`message-attachment ${attachment.kind}`}>
    {attachment.kind === "image" && attachment.previewUrl
      ? <img src={attachment.previewUrl} alt={attachment.name} loading="lazy" />
      : <span className="message-attachment-icon"><Icon name={attachment.kind} /></span>}
    <span className="message-attachment-meta"><strong title={attachment.name}>{attachment.name}</strong><small>{attachment.kind === "image" ? "图片" : "视频"}{attachment.size ? ` · ${formatFileSize(attachment.size)}` : ""}</small></span>
  </div>)}</div>;
}

function formatFileSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

function roleName(role: ChatMessage["role"], agentName: string): string {
  return role === "user" ? "你" : role === "assistant" ? agentName : role === "tool" ? "工具" : "系统";
}

function messageMetaLabel(message: ChatMessage, agentName: string): string {
  if (message.kind === "activity") return message.origin || (message.activityKind === "tool" ? "工具执行" : "执行进度");
  return message.origin || roleName(message.role, agentName);
}

function messageClassName(message: ChatMessage): string {
  return ["message", message.role, message.kind, message.activityKind, message.status === "error" ? "error" : ""].filter(Boolean).join(" ");
}

function messageStatusLabel(message: ChatMessage): string {
  if (message.pending && message.kind === "activity") {
    if (message.activityKind === "thinking") return "分析中";
    if (message.activityKind === "tool") return "执行中";
    if (message.activityKind === "subagent") return "运行中";
    if (message.activityKind === "retry") return "重试中";
    if (message.activityKind === "compaction") return "整理中";
    return "进行中";
  }
  if (message.pending) return message.role === "tool" ? "正在执行" : "正在生成";
  if (message.status === "error") return "执行失败";
  return "";
}

function toggleSetValue(current: Set<string>, value: string): Set<string> {
  const next = new Set(current);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

function approvalTitle(request: ApprovalRequest, agentName: string): string {
  if (request.method.toLowerCase().includes("command")) return `${agentName} 想执行一条命令`;
  return `${agentName} 请求工作区权限`;
}

function approvalBody(request: ApprovalRequest): string {
  const command = request.params.command;
  const reason = request.params.reason;
  return [typeof command === "string" ? command : null, typeof reason === "string" ? `原因：${reason}` : null].filter(Boolean).join("\n") || JSON.stringify(request.params, null, 2);
}
