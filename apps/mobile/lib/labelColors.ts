import { LABEL_HUE_HEX } from "@platform/design/palettes";
import { getLabelColor } from "@codecast/client-hooks/label-colors";

export function labelHexColor(name: string): string {
  return LABEL_HUE_HEX[getLabelColor(name).hue];
}
