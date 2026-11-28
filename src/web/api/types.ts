export type {
  AccountAnalysis,
  AccountGlobalSummary,
  BadgeCount,
  BigPity,
  FreeBatch,
  Luck,
  PoolGroup,
  SixStarHit,
  SubHitSummary,
  Tab,
  TabOverview,
  Tone,
  WeaponTenRoll,
  WeaponTenRollItem,
} from "../../core/analysis/types.js";

export interface HealthResponse {
  ok: boolean;
  version: string;
}

export interface AccountSummary {
  accountKey: string;
  maskedKey: string;
  region: string;
  channelName: string;
  nickname: string;
  source: string;
  updatedAt: number;
  avatar?: string;
  counts: {
    total: number;
    draws: number;
  };
}

export interface AccountAvatarResponse {
  accountKey: string;
  avatar: string;
}

export interface DeleteAccountResponse {
  accountKey: string;
  deleted: boolean;
  records: number;
  backup?: string;
}

export interface RecordItem {
  type: "char" | "weapon";
  feed: string;
  poolType: string;
  poolId: string;
  poolName: string;
  itemId: string;
  itemName: string;
  itemSubType: string;
  rarity: number;
  isFree: boolean;
  isNew: boolean;
  gachaTs: string;
  seqId: string;
  kind: string;
}

export interface RecordsResponse {
  total: number;
  items: RecordItem[];
}

export interface CacheLocationInfo {
  dir: string;
  backend: string;
  origin: string;
}

export interface CacheCredentialInfo {
  fingerprint: string;
  host: string;
  channel?: string;
  subChannel?: string;
  serverId: string;
  sortTime: number;
  paths: string[];
}

export interface CacheScanError {
  dir: string;
  message: string;
}

export interface CacheScanResponse {
  locations: CacheLocationInfo[];
  credentials: CacheCredentialInfo[];
  errors: CacheScanError[];
}

export interface LinkResponse {
  masked: string;
  copied?: boolean;
  link?: string;
}

export interface PassportBindingSummary {
  channelName: string;
  channelMasterId: string;
  roleCount: number;
  isDefault: boolean;
  uidFingerprint: string;
}

export interface PassportInspectResponse {
  bindings: PassportBindingSummary[];
  vaultId?: string;
}

export interface VaultSession {
  id: string;
  provider: string;
  label?: string;
  createdAt: number;
}

export interface PassportQrCreateResponse {
  scanId: string;
  scanUrl: string;
}

export type PassportQrStatusResponse =
  | {
      status: "pending";
      consecutiveErrors?: number;
      transientError?: string;
      hint?: string;
    }
  | {
      status: "error";
      error: string;
    }
  | {
      status: "confirmed";
      vaultId?: string;
      label: string;
      bindings: PassportBindingSummary[];
    };

export interface SyncFeedSummary {
  label: string;
  fetched: number;
  added: number;
  status: "ok" | "skipped" | "error";
  error?: string;
}

export interface SyncSummaryItem {
  channelName: string;
  maskedKey: string;
  ok: boolean;
  feeds: SyncFeedSummary[];
  warnings: string[];
  error?: string;
}

export interface SyncSummary {
  items: SyncSummaryItem[];
}

export interface SyncJob {
  id: string;
  kind: string;
  state: "running" | "done" | "error";
  progress: string[];
  result?: SyncSummary;
  error?: string;
  startedAt: number;
  endedAt?: number;
}

export interface ImportPlanSummary {
  maskedKey: string;
  total: number;
  added: number;
  duplicates: number;
  conflicts: number;
  skipped: number;
}

export interface ImportResponse {
  plans: ImportPlanSummary[];
  warnings: string[];
  unresolvedPools: string[];
  applied: boolean;
  backup?: string;
  /** 离愁轩：本次按文件 UID 新建了账号 */
  createdAccount?: boolean;
}

export interface ExportSaveResponse {
  file: string;
  dir: string;
  bytes: number;
  accounts: number;
  records: number;
}

export interface BackupFileInfo {
  file: string;
  size: number;
  mtime: number;
}

export interface BackupListResponse {
  dir: string;
  files: BackupFileInfo[];
}

export interface BackupResponse {
  file: string;
}

export type InstallMode = "tauri-nsis" | "tauri-portable" | "cli-portable" | "android-apk" | "source";

export type MirrorId =
  | "auto"
  | "ghfast"
  | "ghproxy"
  | "ghproxy_org"
  | "jsdelivr"
  | "direct"
  | "custom";

export interface MirrorOption {
  id: MirrorId;
  label: string;
  description: string;
  supportsRelease: boolean;
  supportsRaw: boolean;
}

export interface UpdateSettings {
  mirror: MirrorId;
  customMirror: string;
  includePrerelease: boolean;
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

export interface UpdateInfoResponse {
  version: string;
  runtime: {
    mode: InstallMode;
    modeLabel: string;
    canApplyInPlace: boolean;
  };
  settings: UpdateSettings;
  mirrors: MirrorOption[];
  staged: StagedUpdateInfo | null;
  mediaStats: {
    builtinCount: number;
    overrideCount: number;
    hasRemoteUpMap: boolean;
  };
}

export interface UpdateCheckResponse {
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
  checkedAt: number;
}

export interface UpdateApplyResponse {
  started: boolean;
  mode: InstallMode;
  version: string;
  backupFile: string;
  message: string;
  shuttingDown: boolean;
}

export interface MediaCheckResponse {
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

export interface MediaSyncResponse {
  mirrorUsed: string;
  downloaded: number;
  skipped: number;
  failed: Array<{ path: string; reason: string }>;
  addedAssets: string[];
  updatedUpPools: string[];
  manifestVersion: number;
}
