import * as m from "@shared/i18n/messages.generated";
import type {
  IntegrationClientView,
  IntegrationSignInTarget,
  IntegrationsView,
  IntegrationView,
} from "@shared/integrations";
import { Button } from "../design";

/** Where Google's setup, notice and page open, and the account the home is sent (`IntegrationSignInTarget`). */
export type GoogleAt = { place: string | null; target?: IntegrationSignInTarget };
/** The next Google account, sent as no target, which every home reads the same. */
export const GOOGLE_ADD: GoogleAt = { place: null };
/** The first Google account's row id, which an older home's only row has too. */
export const FIRST_GOOGLE = "google";

/**
 * Google signs in only as the person's own client: with none kept, or one
 * Google refused, its sign-in is the setup, which goes on to the notice.
 */
export const needsSetup = (client: IntegrationClientView | undefined) =>
  client !== undefined && ((!client.kept && !client.runClient) || client.refused !== undefined);

/** The confirm a Google row's remove waits for while another Google row stands. */
export function GoogleRemoveConfirm({
  integration,
  onRemove,
  onCancel,
}: {
  integration: IntegrationView;
  onRemove: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="fm-connect-aside fm-forges-aside" data-integration-remove={integration.id}>
      <p className="fm-integrations-notice-lead">
        {m.integrationsGoogleRemoveOthers({
          account: integration.account ?? integration.name,
        })}
      </p>
      <div className="fm-forges-aside-actions">
        <Button variant="danger" size="sm" onClick={onRemove}>
          {m.settingsIntegrationsSignOutRemove()}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          autoFocus
          onClick={() => {
            onCancel();
            document
              .querySelector<HTMLElement>(
                `[data-integration-toggle="${CSS.escape(integration.id)}"]`,
              )
              ?.focus();
          }}
        >
          {m.integrationsGoogleRemoveCancel()}
        </Button>
      </div>
    </div>
  );
}

/** The offer to add the other account a Google row's sign-in came back as. */
export function GoogleOtherAccount({
  integration,
  other,
  onAnswer,
}: {
  integration: IntegrationView;
  other: NonNullable<IntegrationsView["otherAccount"]>;
  onAnswer: (add: boolean) => void;
}) {
  return (
    <div
      className="fm-connect-aside fm-forges-aside"
      role="status"
      data-integration-other-account={integration.id}
    >
      <p className="fm-integrations-notice-lead">
        {m.integrationsGoogleOtherAccountLead({
          account: other.account,
          row: integration.account ?? integration.name,
        })}
      </p>
      <div className="fm-forges-aside-actions">
        <Button variant="secondary" size="sm" onClick={() => onAnswer(true)}>
          {m.integrationsGoogleOtherAccountAdd({ account: other.account })}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => onAnswer(false)}>
          {m.integrationsGoogleOtherAccountNotNow()}
        </Button>
      </div>
    </div>
  );
}
