export interface PlatformCapabilities {
  isMobile: boolean;
  hasCacheRoute: boolean;
  hasOpenFolder: boolean;
  hasSelfUpdate: boolean;
  /** 移动端拉起应用内通行证登录页，返回 hytoken 或 null（取消） */
  openPassportLogin?: (provider: "hypergryph" | "gryphline") => Promise<string | null>;
  /** 移动端尝试用系统 Intent 唤起外部授权链接（如森空岛） */
  launchExternalUri?: (uri: string) => Promise<boolean>;
  /** 移动端通过系统分享/SAF 保存导出文件 */
  shareExportFile?: (opts: { filename: string; mime: string; text: string }) => Promise<boolean>;
}

const DEFAULT_CAPABILITIES: PlatformCapabilities = {
  isMobile: false,
  hasCacheRoute: true,
  hasOpenFolder: true,
  hasSelfUpdate: true,
};

let current: PlatformCapabilities = { ...DEFAULT_CAPABILITIES };

export function getPlatformCapabilities(): PlatformCapabilities {
  return current;
}

export function setPlatformCapabilities(patch: Partial<PlatformCapabilities>): void {
  current = { ...current, ...patch };
}

export function resetPlatformCapabilities(): void {
  current = { ...DEFAULT_CAPABILITIES };
}
