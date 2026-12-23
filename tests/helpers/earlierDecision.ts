import type { ProtectedSecrets } from "../../src/core/secrets/protected";
import { SECRET_REQUEST_LIFETIME_MS } from "../../src/core/secrets/requests";

/**
 * The decision a build from before Always allowed saved when the person
 * pressed Always allow on a waiting use's card: an Allow for each secret the
 * use names, on the run's first operation key (its project key where it has
 * one), with every Ask covering that run dropped. Decisions saved that way
 * keep matching (docs/secrets.md, "Always allowed"), so tests of how they
 * match start from one. `note` is the run in words that build's card saved
 * beside it. Saved under the disposable custody's confirmation.
 */
export async function saveEarlierAllow(
  owner: ProtectedSecrets,
  request: string,
  note?: string,
): Promise<void> {
  await earlierAllow(owner, request, note)();
}

/**
 * `saveEarlierAllow` read while the use waits and saved when called: that
 * build saved its decision after the run it allowed, and an authority saved
 * while a use waits leaves the use's own answer bound to the record before it,
 * so allowing it then ends it invalidated.
 */
export function earlierAllow(
  owner: ProtectedSecrets,
  request: string,
  note?: string,
): () => Promise<void> {
  const described = owner.describe(request);
  if (!described) throw new Error("No waiting use to save a decision for.");
  return () => saveFor(owner, request, described, note);
}

async function saveFor(
  owner: ProtectedSecrets,
  request: string,
  described: NonNullable<ReturnType<ProtectedSecrets["describe"]>>,
  note?: string,
): Promise<void> {
  const authority = owner.authority();
  if (!authority) throw new Error("No authority to save a decision in.");
  const refs = described.secrets.map((secret) => secret.ref);
  const covers = (rule: { secret: string; operation?: string }) =>
    refs.includes(rule.secret) &&
    (rule.operation === undefined || described.operations.includes(rule.operation));
  const proposal = owner.proposeAuthority({
    rules: [
      ...authority.rules.filter((rule) => !(rule.effect === "ask" && covers(rule))),
      ...refs.map((secret) => ({
        id: `earlier-${request}-${secret}`,
        effect: "allow" as const,
        secret,
        operation: described.operation,
        ...(note ? { note } : {}),
      })),
    ],
    devices: authority.devices,
  });
  if (!proposal) throw new Error("No proposal.");
  const proof = await owner.confirmAuthority(
    proposal.digest,
    Date.now() + SECRET_REQUEST_LIFETIME_MS,
    "Save the earlier decision",
  );
  if ((await owner.saveAuthority(proposal.authority, proof)) !== "stored")
    throw new Error("The earlier decision was not saved.");
}
