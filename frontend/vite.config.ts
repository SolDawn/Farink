import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri expects a fixed dev port and no screen clearing so Rust logs stay visible.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: {
    target: process.env.TAURI_ENV_PLATFORM === "darwin" ? "safari16.4" : "chrome105",
    minify: process.env.TAURI_ENV_DEBUG ? false : "esbuild",
    sourcemap: Boolean(process.env.TAURI_ENV_DEBUG),
    rollupOptions: {
      output: {
        // 框架与终端各自成块：终端块只在工作区首次打开时加载，
        // 升级 React 或 xterm 时不会让用户重新下载全部业务代码。
        manualChunks(id) {
          if (!id.includes("node_modules") || id.includes(".css")) return;
          if (
            /[\\/]node_modules[\\/](react|react-dom|scheduler|use-sync-external-store)[\\/]/.test(id)
          )
            return "react";
          if (/[\\/]node_modules[\\/]@xterm[\\/]/.test(id)) return "xterm";
        },
      },
    },
  },
});
