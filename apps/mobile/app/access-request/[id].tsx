import { Image, ScrollView, StyleSheet, View as RNView } from "react-native";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { Text as RNText } from "@/components/Themed";
import {
  ActionButton,
  Facts,
  FactRow,
  ObjectMissing,
  objectStyles,
} from "@/components/objects/ObjectParts";
import { AccessRequestActions } from "@/components/access-request-actions";
import { themedStyles, useTheme } from "@/constants/Theme";
import {
  accessRequestState,
  useParticipantRequest,
} from "@codecast/web/hooks/use-participants";
import { RUNG_NAME } from "@codecast/web/components/consequential/access-request-ledger";

export default function AccessRequestScreen() {
  const Theme = useTheme();
  const router = useRouter();
  const { id, conversation, requested } = useLocalSearchParams<{
    id: string;
    conversation: string;
    requested: string;
  }>();
  const feed = useParticipantRequest(conversation ?? "", id ?? "");
  const state = accessRequestState(
    feed.request,
    feed.ready,
    requested ? Number(requested) : undefined,
  );
  const openSession = () =>
    conversation && router.push(`/session/${conversation}` as never);
  if (state.kind === "loading")
    return <ObjectMissing what="Access request" loading={!!conversation} />;
  const request = state.request;

  return (
    <>
      <Stack.Screen options={{ title: "Access request" }} />
      <ScrollView
        style={objectStyles.container}
        contentContainerStyle={objectStyles.content}
        testID="access-request-screen"
      >
        <RNView style={styles.who}>
          {request?.image ? (
            <Image source={{ uri: request.image }} style={styles.avatar} />
          ) : null}
          <RNText style={[objectStyles.title, styles.name]}>
            {request?.name ?? "Access request"}
          </RNText>
        </RNView>
        <Facts>
          {state.kind === "open" && request?.requested_rung ? (
            <FactRow label="Asks for">
              {RUNG_NAME[request.requested_rung]}
            </FactRow>
          ) : (
            <FactRow label="Request">No open request</FactRow>
          )}
          {request?.rung ? (
            <FactRow label="Now">{RUNG_NAME[request.rung]}</FactRow>
          ) : null}
        </Facts>
        {state.kind === "open" ? (
          <AccessRequestActions request={state.request} />
        ) : null}
        <RNView style={objectStyles.verbs}>
          <ActionButton
            icon="comments"
            label="Open session"
            color={Theme.accent}
            onPress={openSession}
            testID="access-request-open-session"
          />
        </RNView>
      </ScrollView>
    </>
  );
}

const styles = themedStyles(() =>
  StyleSheet.create({
    who: { flexDirection: "row", alignItems: "center", gap: 12 },
    avatar: { width: 40, height: 40, borderRadius: 20 },
    name: { flex: 1 },
  }),
);
