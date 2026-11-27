import path from "node:path";
import preact from "@preact/preset-vite";
import { defineConfig } from "vite";

export default defineConfig({
  root: "src/mobile",
  publicDir: path.resolve("src/web/public"),
  base: "./",
  plugins: [preact()],
  build: {
    outDir: "../../dist-mobile",
    emptyOutDir: true,
    sourcemap: false,
  },
});
