import { resolve } from "node:path";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

/** A fonte dos ícones só em woff2 (o Chromium do Electron lê esse): as outras quatro cópias (~600 KB) não vão para o app. */
const iconsWoff2Only = () => ({
  name: "icones-so-woff2",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!id.replace(/\\/g, "/").includes("primeicons/primeicons.css")) return null;
    return code.replace(/src:\s*url\("\.\/fonts\/primeicons\.eot"\);\s*src:[^;]*;/, 'src: url("./fonts/primeicons.woff2") format("woff2");');
  },
});

export default defineConfig({
  main: { build: { rollupOptions: { input: { boot: resolve(__dirname, "src/main/update/boot.ts"), index: resolve(__dirname, "src/main/index.ts") } } } },
  preload: { build: { rollupOptions: { input: { index: resolve(__dirname, "src/preload/index.ts"), display: resolve(__dirname, "src/preload/display.ts") } } } },
  renderer: {
    resolve: { alias: { "@": resolve(__dirname, "src/renderer/src") }, dedupe: ["react", "react-dom"] },
    // Pré-empacota tudo de uma vez: descobrir dependência no meio do carregamento duplicava o React no dev.
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"] },
    plugins: [react(), tailwindcss(), iconsWoff2Only()],
    // Minificado: o arquivo da tela é lido e compilado a cada abertura (1,1 MB sem minificar, com o React inteiro).
    // O processo principal fica legível de propósito: os erros dele vão para o log com nomes que dá para entender.
    build: { minify: true },
  },
});
