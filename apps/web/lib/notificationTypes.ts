import {
  typeTones,
  type NotificationTone,
} from "@codecast/notifications/types";

export * from "@codecast/notifications/types";

const toneClasses: Record<NotificationTone, string> = {
  green: "text-sol-green",
  orange: "text-sol-orange",
  red: "text-red-400",
};

export const typeColors: Record<string, string> = Object.fromEntries(
  Object.entries(typeTones).map(([type, tone]) => [type, toneClasses[tone]]),
);
