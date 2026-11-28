import path from "node:path";
import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

const mobileRepo = process.env.GITHUB_REPOSITORY?.trim() || "Vodyanitsaaa/better-endfield-gacha";

export default defineConfig({
  root: "src/mobile",
  publicDir: path.resolve("src/web/public"),
  base: "./",
  plugins: [preact()],
  define: {
    __BEG_MOBILE_REPO__: JSON.stringify(mobileRepo),
  },
  build: {
    outDir: "../../dist-mobile",
    emptyOutDir: true,
    sourcemap: false,
  },
});
