export const OS_PERMISSION_KINDS = [
  "notifications",
  "microphone",
  "camera",
  "screen",
];

export const COMPUTER_PERMISSION_KINDS = [
  "computerAccessibility",
  "computerScreen",
];

export const PERMISSION_READINESS = ["granted", "ask", "off", "unknown", "n/a"];

export function asReadiness(value) {
  return PERMISSION_READINESS.includes(value) ? value : "unknown";
}

export function authorizationStatusToReadiness(status) {
  switch (status) {
    case 0:
      return "ask";
    case 1:
      return "off";
    case 2:
    case 3:
    case 4:
      return "granted";
    default:
      return "unknown";
  }
}

export function mediaStatusToReadiness(status) {
  switch (status) {
    case "granted":
      return "granted";
    case "not-determined":
      return "ask";
    case "denied":
    case "restricted":
      return "off";
    default:
      return "unknown";
  }
}
