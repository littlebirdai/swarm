import { StyleSheet, TouchableOpacity, View } from "react-native";
import { Stack, useRouter } from "expo-router";
import { mobileRouteForUrl } from "@/lib/linkRoutes";
import { openAppRoute } from "@/lib/links";
import { useInboxStore } from "@codecast/client-store/inbox-store";
import { Text } from "@/components/Themed";
import { Spacing, useTheme } from "@/constants/Theme";
import type { RemovedRow } from "@codecast/client-store/removed-rows";
import type { OpenScopeRowKind } from "@/hooks/use-focused-open-scope-row";

export function RemovedScopeRow({
  entry,
  kind,
}: {
  entry: RemovedRow;
  kind: OpenScopeRowKind;
}) {
  const theme = useTheme();
  const router = useRouter();
  const route = entry.movedTo && mobileRouteForUrl(entry.movedTo);
  const title = entry.row.title ?? entry.row.name ?? entry.shortId;
  const status =
    entry.mark === "probing"
      ? "Checking this page's location"
      : entry.mark === "moved"
        ? "This page moved"
        : "This page was removed";
  return (
    <View style={styles.container}>
      <Stack.Screen options={{ title: entry.shortId ?? kind }} />
      {typeof title === "string" && <Text>{title}</Text>}
      <Text accessibilityLiveRegion="polite" style={{ color: theme.textMuted }}>
        {status}
      </Text>
      {entry.mark === "moved" && route && (
        <TouchableOpacity
          accessibilityRole="link"
          onPress={() => {
            useInboxStore
              .getState()
              .closeRemovedScopeRow(`${kind}s:${entry.row._id}`);
            openAppRoute(router, route);
          }}
        >
          <Text style={{ color: theme.accent }}>Open in new location</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    gap: Spacing.sm,
    padding: Spacing.md,
  },
});
