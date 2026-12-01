import { Stack, useLocalSearchParams } from "expo-router";
import { FlatList, View } from "react-native";
import { Text } from "@/components/Themed";
import { useTheme } from "@/constants/Theme";
import {
  useMachineResourceRows,
  useSyncMachineResource,
} from "@codecast/web/hooks/useResourceMonitor";
import { fmtBytes } from "@codecast/web/components/resources/resourceModel";

export default function MachineProcesses() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const { ready } = useSyncMachineResource(id);
  const report = useMachineResourceRows().find((row) => row.device_id === id);
  return (
    <>
      <Stack.Screen options={{ title: "Machine processes" }} />
      <FlatList
        data={report?.snapshot.processes ?? []}
        keyExtractor={(process) => String(process.pid)}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: 16, gap: 12 }}
        ListEmptyComponent={
          <Text style={{ color: theme.textMuted }}>
            {report
              ? "No processes in the latest report"
              : ready
                ? "No process report"
                : "Loading processes"}
          </Text>
        }
        renderItem={({ item }) => (
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              gap: 12,
              paddingVertical: 6,
            }}
          >
            <Text selectable style={{ flex: 1 }}>
              {item.name}
            </Text>
            <Text selectable style={{ color: theme.textMuted }}>
              {item.pid} · {fmtBytes(item.rss)}
            </Text>
          </View>
        )}
      />
    </>
  );
}
