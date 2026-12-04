import { useColorScheme as useRNColorScheme } from "react-native";
import { useInboxStore } from "@codecast/client-store/inbox-store";

export function useColorScheme(): "light" | "dark" {
  const storeTheme = useInboxStore((s) => s.clientState?.ui?.theme);
  const systemScheme = useRNColorScheme();
  if (storeTheme === "light" || storeTheme === "dark") return storeTheme;
  return systemScheme ?? "light";
}
