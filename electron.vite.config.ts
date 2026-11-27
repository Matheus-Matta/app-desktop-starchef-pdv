import { resolve } from "node:path";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

export default defineConfig({
  main: { build: { rollupOptions: { input: { boot: resolve(__dirname, "src/main/update/boot.ts"), index: resolve(__dirname, "src/main/index.ts") } } } },
  preload: { build: { rollupOptions: { input: { index: resolve(__dirname, "src/preload/index.ts"), display: resolve(__dirname, "src/preload/display.ts") } } } },
  renderer: {
    resolve: { alias: { "@": resolve(__dirname, "src/renderer/src") }, dedupe: ["react", "react-dom"] },
    // Pré-empacota tudo de uma vez: descobrir dependência no meio do carregamento duplicava o React no dev.
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"] },
    plugins: [react(), tailwindcss()],
  },
});
