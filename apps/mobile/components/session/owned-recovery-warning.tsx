import { Link } from "expo-router";
import { Pressable } from "react-native";
import { Text } from "@/components/Themed";
import { useTheme } from "@/constants/Theme";
import {
  OWNED_RECOVERY_WARNING,
  useOwnedRecoveryWarning,
} from "@codecast/client-hooks/use-owned-recovery-warning";

export function OwnedRecoveryWarning({
  conversationId,
}: {
  conversationId: string;
}) {
  const theme = useTheme();
  const device = useOwnedRecoveryWarning(conversationId);
  if (!device) return null;
  return (
    <Link href={`/machine-processes/${encodeURIComponent(device)}`} asChild>
      <Pressable
        accessibilityRole="link"
        style={{
          minHeight: 44,
          justifyContent: "center",
          paddingHorizontal: 14,
        }}
      >
        <Text style={{ color: theme.orange, fontSize: 12 }}>
          {OWNED_RECOVERY_WARNING}
        </Text>
      </Pressable>
    </Link>
  );
}
