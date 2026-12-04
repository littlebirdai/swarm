import { View as RNView } from "react-native";
import { useTheme } from "@/constants/Theme";
import { ActionButton, objectStyles } from "@/components/objects/ObjectParts";
import { appAlert } from "@/lib/popups";
import { answerAccessRequest } from "@codecast/client-hooks/use-participants";
import { grantLedger, RUNG_NAME } from "@codecast/team/access-request-ledger";
import { ledgerLines } from "@codecast/team/role-online";
import type { ParticipantRequest } from "@codecast/client-store/steer-composer-state";
import { useInboxStore } from "@codecast/client-store/inbox-store";

function stillOpen(row: ParticipantRequest) {
  const live = useInboxStore.getState().participantRequests[row._id];
  return (
    !!live?.requested_rung &&
    live.requested_at === row.requested_at &&
    live.requested_rung === row.requested_rung &&
    live.rung === row.rung
  );
}

function failed() {
  appAlert("The answer did not reach the server", "Try again.");
}

export function AccessRequestActions({
  request,
  notificationId,
}: {
  request: ParticipantRequest;
  notificationId?: string;
}) {
  const Theme = useTheme();
  if (!request.requested_rung) return null;
  const grant = () => {
    const l = grantLedger(request);
    appAlert(`${l.name}: ${l.subject}`, ledgerLines(l).join("\n"), [
      { text: l.keep ?? "Cancel", style: "cancel" },
      {
        text: l.confirm,
        onPress: () => {
          if (!stillOpen(request)) {
            appAlert("The request changed", "Open it again to answer.");
            return;
          }
          void answerAccessRequest(request, "grant", notificationId)?.catch(
            failed,
          );
        },
      },
    ]);
  };
  const refuse = () =>
    void answerAccessRequest(request, "refuse", notificationId)?.catch(failed);
  return (
    <RNView style={objectStyles.verbs} testID="access-request-actions">
      <ActionButton
        icon="check"
        label={`Grant ${RUNG_NAME[request.requested_rung]}`}
        color={Theme.green}
        filled
        onPress={grant}
        testID="access-request-grant"
      />
      <ActionButton
        icon="times"
        label="Refuse"
        color={Theme.textMuted}
        onPress={refuse}
        testID="access-request-refuse"
      />
    </RNView>
  );
}
