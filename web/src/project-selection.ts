import type { Project } from "./types";

export type WorkspaceOption = {
  ID: string;
  Name: string;
};

export function workspaceID(project: Project): string {
  return project.WorkspaceID || project.ID;
}

export function listWorkspaces(projects: Project[]): WorkspaceOption[] {
  const seen = new Set<string>();
  return projects.flatMap((project) => {
    const id = workspaceID(project);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ ID: id, Name: project.Name }];
  });
}

export function projectsForWorkspace(projects: Project[], id: string): Project[] {
  return projects.filter((project) => workspaceID(project) === id);
}

export function chooseProject(
  projects: Project[],
  preferredProjectID: string,
  preferredWorkspaceID: string,
  preferredBackend: string | null,
): Project | undefined {
  const exact = projects.find((project) => project.ID === preferredProjectID);
  if (exact) return exact;

  const workspaceProjects = projectsForWorkspace(projects, preferredWorkspaceID);
  return workspaceProjects.find((project) => project.Backend === preferredBackend)
    ?? workspaceProjects[0]
    ?? projects[0];
}
