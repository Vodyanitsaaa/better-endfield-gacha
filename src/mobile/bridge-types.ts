import type { MobileVaultRecord } from "./vault.js";

/**
 * 移动端原生桥接契约（由 Android `BegNativeAndroid` 或测试桩挂载）。
 */
export interface NativeMobileBridge {
  fetch?: typeof fetch;
  loadSnapshot?: () => Promise<unknown>;
  saveSnapshot?: (snapshot: unknown) => Promise<void>;
  vault?: {
    readAll(): Promise<MobileVaultRecord[]>;
    writeAll(entries: MobileVaultRecord[]): Promise<void>;
    clearAll(): Promise<void>;
  };
  openPassportLogin?: (provider: "hypergryph" | "gryphline") => Promise<string | null>;
  launchExternalUri?: (uri: string) => Promise<boolean>;
  shareExportFile?: (opts: { filename: string; mime: string; text: string }) => Promise<boolean>;
}
