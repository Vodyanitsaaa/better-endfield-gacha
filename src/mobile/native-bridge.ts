import type { StagedUpdateInfo } from "../core/update/types.js";
import type {
  MobileDownloadUrlCandidate,
  MobileUpdatePersistedState,
  MobileZipImportOutput,
  NativeMobileBridge,
} from "./bridge-types.js";
import type { MobileVaultRecord } from "./vault.js";

interface AndroidBridgeInterface {
  postRequest(reqId: string, action: string, payloadJson: string): void;
}

interface HostWithAndroidBridge {
  BegNativeAndroid?: AndroidBridgeInterface;
  __begNativeCallback?: (reqId: string, resultJson: string) => void;
  window?: HostWithAndroidBridge;
}

interface PendingCall {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

/**
 * 将 Android WebView 注入的 `window.BegNativeAndroid` 适配为 `NativeMobileBridge`。
 * 所有异步结果均通过 `window.__begNativeCallback(reqId, json)` 回传。
 */
export function createAndroidNativeBridge(): NativeMobileBridge | undefined {
  const g = globalThis as unknown as HostWithAndroidBridge;
  const host = g.window ?? g;
  const android = host.BegNativeAndroid;
  if (!android) return undefined;

  let seq = 0;
  const pending = new Map<string, PendingCall>();

  host.__begNativeCallback = (reqId: string, resultJson: string) => {
    const call = pending.get(reqId);
    if (!call) return;
    pending.delete(reqId);
    try {
      const parsed = JSON.parse(resultJson) as { ok?: boolean; data?: unknown; error?: string };
      if (parsed.ok) {
        call.resolve(parsed.data);
      } else {
        call.reject(new Error(parsed.error || "原生调用失败"));
      }
    } catch (err) {
      call.reject(err instanceof Error ? err : new Error(String(err)));
    }
  };

  function invoke<T>(action: string, payload: unknown = {}): Promise<T> {
    const reqId = `r${++seq}_${Date.now()}`;
    return new Promise<T>((resolve, reject) => {
      pending.set(reqId, { resolve, reject });
      try {
        android!.postRequest(reqId, action, JSON.stringify(payload));
      } catch (err) {
        pending.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  const nativeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) {
          headers[k] = v;
        }
      } else {
        Object.assign(headers, init.headers);
      }
    }
    const body = typeof init?.body === "string" ? init.body : undefined;
    const res = await invoke<{
      status: number;
      statusText: string;
      headers?: Record<string, string>;
      bodyText: string;
    }>("httpFetch", {
      url,
      method: (init?.method ?? "GET").toUpperCase(),
      headers,
      body,
    });
    return new Response(res.bodyText, {
      status: res.status,
      statusText: res.statusText || "",
      headers: res.headers,
    });
  };

  return {
    fetch: nativeFetch,
    fetchBytes: (url: string) => invoke<{ status: number; bodyBase64: string }>("httpFetchBytes", { url }),
    loadSnapshot: () => invoke<unknown>("loadSnapshot"),
    saveSnapshot: (snapshot: unknown) => invoke<void>("saveSnapshot", { snapshot }),
    vault: {
      readAll: () => invoke<MobileVaultRecord[]>("vaultReadAll"),
      writeAll: (entries: MobileVaultRecord[]) => invoke<void>("vaultWriteAll", { entries }),
      clearAll: () => invoke<void>("vaultClearAll"),
    },
    openPassportLogin: (provider: "hypergryph" | "gryphline") =>
      invoke<string | null>("openPassportLogin", { provider }),
    shareExportFile: (opts: { filename: string; mime: string; text: string }) =>
      invoke<boolean>("shareExportFile", opts),
    update: {
      readState: () => invoke<MobileUpdatePersistedState>("updateReadState"),
      writeSettings: (settingsJson: string) => invoke<void>("updateWriteSettings", { settingsJson }),
      writeMediaOverrides: (files, deltaManifestJson) =>
        invoke<void>("mediaWriteOverrides", { files, deltaManifestJson }),
      writeRemoteUpMap: (remoteUpMapJson: string) => invoke<void>("mediaWriteRemoteUpMap", { remoteUpMapJson }),
      importMediaZip: (zipBase64: string) => invoke<MobileZipImportOutput>("mediaImportZip", { zipBase64 }),
      downloadAndStageApk: (opts: {
        version: string;
        tagName: string;
        assetName: string;
        candidateUrls: MobileDownloadUrlCandidate[];
        sha256CandidateUrls: MobileDownloadUrlCandidate[];
      }) => invoke<StagedUpdateInfo>("downloadAndStageApk", opts),
      installStagedApk: (opts: { version: string }) =>
        invoke<{ started: boolean; message: string }>("installStagedApk", opts),
      openReleasePage: (url: string) => invoke<boolean>("openReleasePage", { url }),
    },
  };
}
