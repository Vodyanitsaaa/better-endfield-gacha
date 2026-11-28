import type { StagedUpdateInfo } from "../core/update/types.js";
import type { MobileVaultRecord } from "./vault.js";

export interface MobileUpdatePersistedState {
  settingsJson?: string;
  builtinManifestJson?: string;
  overrideManifestJson?: string;
  remoteUpMapJson?: string;
  localOverridePaths: string[];
  staged?: StagedUpdateInfo | null;
}

export interface MobileDownloadUrlCandidate {
  label: string;
  url: string;
}

export interface MobileZipImportOutput {
  addedAssets: string[];
  explicitManifestJson?: string;
  upMapJson?: string;
  failed: Array<{ path: string; reason: string }>;
}

export interface MobileUpdateBridge {
  readState(): Promise<MobileUpdatePersistedState>;
  writeSettings(settingsJson: string): Promise<void>;
  writeMediaOverrides(
    files: Array<{ relPath: string; base64: string }>,
    deltaManifestJson: string,
  ): Promise<void>;
  writeRemoteUpMap(remoteUpMapJson: string): Promise<void>;
  importMediaZip(zipBase64: string): Promise<MobileZipImportOutput>;
  downloadAndStageApk(opts: {
    version: string;
    tagName: string;
    assetName: string;
    candidateUrls: MobileDownloadUrlCandidate[];
    sha256CandidateUrls: MobileDownloadUrlCandidate[];
  }): Promise<StagedUpdateInfo>;
  installStagedApk(opts: { version: string }): Promise<{ started: boolean; message: string }>;
  openReleasePage(url: string): Promise<boolean>;
}

/**
 * 移动端原生桥接契约（由 Android `BegNativeAndroid` 或测试桩挂载）。
 */
export interface NativeMobileBridge {
  fetch?: typeof fetch;
  fetchBytes?: (url: string) => Promise<{ status: number; bodyBase64: string }>;
  loadSnapshot?: () => Promise<unknown>;
  saveSnapshot?: (snapshot: unknown) => Promise<void>;
  vault?: {
    readAll(): Promise<MobileVaultRecord[]>;
    writeAll(entries: MobileVaultRecord[]): Promise<void>;
    clearAll(): Promise<void>;
  };
  openPassportLogin?: (provider: "hypergryph" | "gryphline") => Promise<string | null>;
  shareExportFile?: (opts: { filename: string; mime: string; text: string }) => Promise<boolean>;
  update?: MobileUpdateBridge;
}
