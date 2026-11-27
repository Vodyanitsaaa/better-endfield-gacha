import type { Provider } from "../core/auth/passport.js";

export interface MobileVaultEntryMeta {
  id: string;
  provider: Provider;
  label: string;
  createdAt: number;
}

export interface MobileVaultRecord extends MobileVaultEntryMeta {
  token: string;
}

/**
 * 移动端通行证保险库存储后端抽象。
 * Android 原生壳通过 Capacitor 插件接入 Keystore / EncryptedSharedPreferences；
 * 未注入原生后端时仅驻留当前进程内存，不将明文写入普通 localStorage。
 */
export interface MobileVaultBackend {
  readAll(): Promise<MobileVaultRecord[]> | MobileVaultRecord[];
  writeAll(entries: MobileVaultRecord[]): Promise<void> | void;
  clearAll(): Promise<void> | void;
}

export function createInMemoryVaultBackend(): MobileVaultBackend {
  let mem: MobileVaultRecord[] = [];
  return {
    readAll: () => mem.map((e) => ({ ...e })),
    writeAll: (entries) => {
      mem = entries.map((e) => ({ ...e }));
    },
    clearAll: () => {
      mem = [];
    },
  };
}

export class MobileVault {
  constructor(private readonly backend: MobileVaultBackend = createInMemoryVaultBackend()) {}

  async save(id: string, provider: Provider, token: string, label = ""): Promise<void> {
    const entries = (await this.backend.readAll()).filter((e) => e.id !== id);
    entries.push({ id, provider, label, createdAt: Date.now(), token });
    await this.backend.writeAll(entries);
  }

  async list(): Promise<MobileVaultEntryMeta[]> {
    const entries = await this.backend.readAll();
    return entries.map(({ token: _t, ...meta }) => meta);
  }

  async load(id: string): Promise<{ provider: Provider; token: string } | null> {
    const entries = await this.backend.readAll();
    const hit = entries.find((x) => x.id === id);
    return hit ? { provider: hit.provider, token: hit.token } : null;
  }

  async clear(): Promise<number> {
    const n = (await this.backend.readAll()).length;
    await this.backend.clearAll();
    return n;
  }
}
