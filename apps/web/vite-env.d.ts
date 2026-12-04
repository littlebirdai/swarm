/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  readonly VITE_CONVEX_URL: string;
  readonly VITE_RELAY_URL?: string;
  /** "1" runs the dev server in docs shots mode (lib/docsShots/flag.ts). */
  readonly VITE_DOCS_SHOTS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Build identity stamped by vite.config.ts (`define`); read on window.__SWARM_BUILD. */
declare const __SWARM_BUILD__: {
  sha: string;
  builtAt: string;
  mode: string;
  promptGeneration: number;
  promptMessage: string;
};
