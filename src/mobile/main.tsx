import { render } from "preact";
import { parseRepoSlug } from "../core/update/mirrors-pure.js";
import { App } from "../web/App.js";
import { setApiTransport } from "../web/api/client.js";
import { setPlatformCapabilities } from "../web/lib/platform.js";
import "../web/styles/tokens.css";
import "../web/styles/base.css";
import "../web/styles/components.css";
import "./mobile.css";
import type { MobileUpdatePersistedState, NativeMobileBridge } from "./bridge-types.js";
import { createAndroidNativeBridge } from "./native-bridge.js";
import { createMobileTransport } from "./router.js";
import { MobileStore } from "./store.js";
import { MobileVault } from "./vault.js";

export type { NativeMobileBridge };

declare const __BEG_MOBILE_REPO__: string | undefined;

declare global {
  interface Window {
    __BEG_NATIVE__?: NativeMobileBridge;
  }
}

async function downloadTextFallback(opts: { filename: string; mime: string; text: string }): Promise<boolean> {
  const blob = new Blob([opts.text], { type: opts.mime });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: opts.filename });
  a.click();
  URL.revokeObjectURL(url);
  return true;
}

export const MOBILE_VERSION = "0.1.0";

async function bootstrapMobile(): Promise<void> {
  const native = window.__BEG_NATIVE__ ?? createAndroidNativeBridge();
  const store = new MobileStore(native?.saveSnapshot ? (snap) => native.saveSnapshot!(snap) : undefined);

  if (native?.loadSnapshot) {
    try {
      const snap = await native.loadSnapshot();
      store.loadSnapshot(snap);
    } catch {
      // 忽略损坏快照，视为空库
    }
  }

  let initialUpdateState: MobileUpdatePersistedState | undefined;
  let initialSettingsJson: string | undefined;
  if (native?.update) {
    try {
      initialUpdateState = await native.update.readState();
      initialSettingsJson = initialUpdateState?.settingsJson;
    } catch {
      // 忽略未初始化或损坏的热更状态
    }
  }

  const repo =
    parseRepoSlug(typeof __BEG_MOBILE_REPO__ !== "undefined" ? __BEG_MOBILE_REPO__ : undefined) ?? {
      owner: "Vodyanitsaaa",
      name: "better-endfield-gacha",
    };

  const vault = new MobileVault(native?.vault);
  const shareExportFile = native?.shareExportFile ?? downloadTextFallback;

  setPlatformCapabilities({
    isMobile: true,
    hasCacheRoute: false,
    hasOpenFolder: false,
    hasSelfUpdate: true,
    openPassportLogin: native?.openPassportLogin,
    shareExportFile,
  });

  setApiTransport(
    createMobileTransport({
      store,
      vault,
      version: MOBILE_VERSION,
      repo,
      fetch: native?.fetch,
      fetchBytes: native?.fetchBytes,
      update: native?.update,
      initialUpdateState,
      initialSettingsJson,
      onShareExport: shareExportFile,
    }),
  );

  const root = document.getElementById("app");
  if (root) {
    render(<App />, root);
  }
}

void bootstrapMobile();
