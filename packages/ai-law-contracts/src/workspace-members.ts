import { invalidArgument } from "./errors.js";

export const RESERVED_GROUP_MEMBER_IDS = ["user", "system", "secretary", "all"] as const;
export const RESERVED_GROUP_LANE_IDS = ["local", "root", "cache", "lanes", "mirrors", "envs", ...RESERVED_GROUP_MEMBER_IDS] as const;

export function isReservedGroupLaneId(id: string): boolean {
  const normalized = id.toLowerCase();
  return normalized.startsWith("seat-") || RESERVED_GROUP_LANE_IDS.some(reserved => reserved === normalized);
}

export function validateWorkspaceRelativeMemberCwd(cwd: string): void {
  const outsideWorkspace = () => invalidArgument("Member cwd must stay inside the workspace and outside .hikoo.", {
    code: "MEMBER_CWD_OUTSIDE_WORKSPACE", cwd,
  });
  if (!cwd.trim() || /^(?:[/\\]|[a-z]:)/i.test(cwd) || /[\x00-\x1f\x7f]/.test(cwd)) throw outsideWorkspace();

  const segments: string[] = [];
  for (const segment of cwd.split(/[/\\]/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (!segments.length) throw outsideWorkspace();
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  if (segments[0]?.replace(/[ .]+$/, "").toLowerCase() === ".hikoo") throw outsideWorkspace();
}
