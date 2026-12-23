import { forgeOf, type KnownForgeHost } from "@shared/forge";
import * as m from "@shared/i18n/messages.generated";
import {
  type RepoHost,
  type RepoSettingsPatch,
  type RepoView,
  rehearsalRepositorySchema,
} from "@shared/repos";

/**
 * A project's rehearsal repository (docs/forge.md, "A write that asks"): the
 * one other github.com repository its tasks' writes may reach on a yes the
 * captain already gave. Only a project on github.com holds one.
 */

/** The saved pairing a project's readers see; a garbled value reads as none. */
export function rehearsalOf(
  host: RepoHost,
  saved: string | null | undefined,
): Pick<RepoView, "rehearsalRepository"> {
  if (host?.kind !== "github" || host.name !== "github.com") return {};
  return { rehearsalRepository: rehearsalRepositorySchema.safeParse(saved).data ?? null };
}

/** The value a patch saves; without one of its own, the pairing is cleared. */
export function rehearsalToSave(changes: RepoSettingsPatch): string | null {
  const destination = changes.rehearsalRepository?.destination;
  return destination == null ? null : rehearsalRepositorySchema.parse(destination);
}

/** Why a patch may not set the pairing, or undefined. */
export function rehearsalRefusal(
  repo: RepoView,
  changes: RepoSettingsPatch,
  known: readonly KnownForgeHost[] | undefined,
): string | undefined {
  const rehearsal = changes.rehearsalRepository;
  if (rehearsal === undefined) return undefined;
  if (rehearsal.sourceOrigin !== repo.origin || changes.origin !== undefined)
    return m.settingsProjectsRehearsalSourceChanged();
  const source = forgeOf(repo.origin, known);
  const destination = rehearsalRepositorySchema.nullable().safeParse(rehearsal.destination);
  return source.kind !== "github" ||
    source.host !== "github.com" ||
    !source.owner ||
    !source.name ||
    !destination.success ||
    destination.data === `${source.owner}/${source.name}`.toLowerCase()
    ? m.settingsProjectsRehearsalInvalid()
    : undefined;
}
