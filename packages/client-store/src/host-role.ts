export type HostRoleSteps = {
  installWriter: () => void;
  setRole: () => void;
  start: () => void;
  useDiskCache: () => void;
};

export function takeHostRole(steps: HostRoleSteps): void {
  steps.installWriter();
  steps.setRole();
  steps.start();
  steps.useDiskCache();
}
