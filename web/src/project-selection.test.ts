import { describe, expect, it } from "vitest";
import { chooseProject, listWorkspaces, projectsForWorkspace } from "./project-selection";
import type { Project } from "./types";

const projects: Project[] = [
  { ID: "repo", Name: "Repo", WorkspaceID: "workspace-repo", Backend: "codex", BackendName: "Codex" },
  { ID: "repo-opencode", Name: "Repo", WorkspaceID: "workspace-repo", Backend: "opencode", BackendName: "OpenCode" },
  { ID: "docs", Name: "Docs", WorkspaceID: "workspace-docs", Backend: "codex", BackendName: "Codex" },
];

describe("project selection", () => {
  it("groups backend bindings into one workspace", () => {
    expect(listWorkspaces(projects)).toEqual([
      { ID: "workspace-repo", Name: "Repo" },
      { ID: "workspace-docs", Name: "Docs" },
    ]);
    expect(projectsForWorkspace(projects, "workspace-repo").map((project) => project.Backend)).toEqual(["codex", "opencode"]);
  });

  it("restores the backend saved for a workspace", () => {
    expect(chooseProject(projects, "missing", "workspace-repo", "opencode")?.ID).toBe("repo-opencode");
  });

  it("prefers an exact registered project and otherwise falls back safely", () => {
    expect(chooseProject(projects, "docs", "workspace-repo", "opencode")?.ID).toBe("docs");
    expect(chooseProject(projects, "missing", "missing", null)?.ID).toBe("repo");
  });
});
