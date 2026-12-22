/** Match an approved project setting only on the same public GitHub host as its source. */
export function rehearsalRoute(
  project: { kind: string; host: string | null },
  sending: { kind: string; host: string | null },
  destination: string | undefined,
  route: { own: boolean; path: string },
): string | undefined {
  if (
    !destination ||
    route.own ||
    project.kind !== "github" ||
    project.host !== "github.com" ||
    sending.kind !== "github" ||
    sending.host !== "github.com"
  )
    return undefined;
  const [, repos, owner, name] = route.path.split("?")[0]?.split("/") ?? [];
  return repos === "repos" && owner && name && `${owner}/${name}`.toLowerCase() === destination
    ? destination
    : undefined;
}

/** Read the approved destination's default, not the sending forge's own repository default. */
export async function rehearsalDefaultBranch(
  api: { call(method: "GET", path: string): Promise<{ status: number; body: string }> },
  destination: string,
): Promise<string> {
  const response = await api.call("GET", `/repos/${destination}`);
  const parsed: unknown = response.status === 200 ? JSON.parse(response.body) : undefined;
  const branch =
    parsed !== null && typeof parsed === "object"
      ? (parsed as { default_branch?: unknown }).default_branch
      : undefined;
  if (typeof branch !== "string" || !branch) throw new Error("default branch unreadable");
  return branch;
}
