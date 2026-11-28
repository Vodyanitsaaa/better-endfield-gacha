export type InstallMode = "tauri-nsis" | "tauri-portable" | "cli-portable" | "android-apk" | "source";

export type MirrorId =
  | "auto"
  | "ghfast"
  | "ghproxy"
  | "ghproxy_org"
  | "jsdelivr"
  | "direct"
  | "custom";

export interface UpdateSettings {
  mirror: MirrorId;
  customMirror: string;
  includePrerelease: boolean;
}

export interface MirrorOption {
  id: MirrorId;
  label: string;
  description: string;
  supportsRelease: boolean;
  supportsRaw: boolean;
}

export interface RuntimeEnvInfo {
  mode: InstallMode;
  installRoot?: string;
  exePath?: string;
  nodePath?: string;
  webDir: string;
  dataDir: string;
  platform: NodeJS.Platform;
  arch: string;
  canApplyInPlace: boolean;
}

export interface ReleaseAssetInfo {
  name: string;
  size?: number;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  tagName: string;
  hasUpdate: boolean;
  isPrerelease: boolean;
  publishedAt: string;
  notes: string;
  releaseUrl: string;
  mirrorUsed: string;
  runtimeMode: InstallMode;
  canApplyInPlace: boolean;
  assetName: string;
  downloadSizeBytes?: number;
  sha256Url: string;
  assetUrl: string;
  checkedAt: number;
}

export interface StagedUpdateInfo {
  version: string;
  tagName: string;
  assetName: string;
  filePath: string;
  sha256: string;
  size: number;
  mode: InstallMode;
  mirrorUsed: string;
  stagedAt: number;
}

export interface UpdateApplyResult {
  started: boolean;
  mode: InstallMode;
  version: string;
  backupFile: string;
  message: string;
  shuttingDown: boolean;
}

export interface MediaCheckResult {
  mirrorUsed: string;
  remoteRef: string;
  remoteManifestVersion: number;
  remoteAssetCount: number;
  localAssetCount: number;
  missingAssets: string[];
  newUpPools: string[];
  upAlreadySynced: boolean;
  alreadyUpToDate: boolean;
  checkedAt: number;
}

export interface MediaSyncResult {
  mirrorUsed: string;
  downloaded: number;
  skipped: number;
  failed: Array<{ path: string; reason: string }>;
  addedAssets: string[];
  updatedUpPools: string[];
  manifestVersion: number;
}
