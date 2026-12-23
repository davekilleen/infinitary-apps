export type Account = { user?: { login?: string; type?: string } | null; author?: string };
/** Collaborator permissions that can write. */
export const WRITES: ReadonlySet<string>;
/** The login of an item or comment, as GitHub's API or a saved read names it. */
export function loginOf(thing: Account): string;
/** Whether an item or comment comes from a bot or a dependency updater. */
export function isAutomation(thing: Account): boolean;
/** Whether an item's author is an outside person, from GitHub's collaborator permission for that login. */
export function isOutside(thing: Account, permission: string): boolean;
