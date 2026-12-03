import {
  configureClientHooksRuntime,
  DEFAULT_CLIENT_RUNTIME,
  type ClientRuntime,
} from "@codecast/client-hooks/runtime";
import { whenInputQuiet } from "./inputQuiet";

export const webClientRuntime: ClientRuntime = {
  ...DEFAULT_CLIENT_RUNTIME,
  whenInputQuiet,
};

configureClientHooksRuntime(webClientRuntime);
