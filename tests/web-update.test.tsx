// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/web/App.js";
import { clearKey } from "../src/web/api/client.js";
import { resetMockState } from "../src/web/api/mock.js";
import { resetMediaManifestForTest } from "../src/web/lib/media.js";

beforeEach(() => {
  resetMockState();
  resetMediaManifestForTest();
  clearKey();
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, "", "/?mock=1");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetMediaManifestForTest();
  clearKey();
  sessionStorage.clear();
  localStorage.clear();
  history.replaceState(null, "", "/");
});

describe("Web UI update & hot media dialog", () => {
  it("opens UpdateDialog from header, switches mirrors, syncs new media, and runs quick update in mock mode", async () => {
    render(<App />);
    await screen.findByText("120");

    const updateBtn = screen.getByRole("button", { name: "更新" });
    fireEvent.click(updateBtn);

    const dialog = await screen.findByRole("dialog", { name: "更新与新图补充" });
    const inDialog = within(dialog);
    await inDialog.findByText(/Windows 桌面便携版/);

    // Switch mirror to custom and reveal custom mirror input without external URL literals
    const mirrorSelect = inDialog.getByLabelText("下载源 / GitHub 镜像") as HTMLSelectElement;
    fireEvent.change(mirrorSelect, { target: { value: "custom" } });
    expect(inDialog.getByLabelText(/自定义代理前缀/)).toBeTruthy();

    fireEvent.change(mirrorSelect, { target: { value: "ghfast" } });

    // One-click media sync
    fireEvent.click(inDialog.getByRole("button", { name: "一键同步新图" }));
    await inDialog.findByText(/新增图片 1 张/);

    // Check app update -> quick update button appears -> triggers download & apply
    fireEvent.click(inDialog.getByRole("button", { name: "检查新版本" }));
    await inDialog.findByText(/发现新版本 v0\.2\.0/);

    const quickBtn = inDialog.getByRole("button", { name: /下载并更新至 v0\.2\.0/ });
    fireEvent.click(quickBtn);

    await waitFor(() => {
      expect(inDialog.getByText(/已备份数据库并启动更新跳板/)).toBeTruthy();
    });
  });
});
