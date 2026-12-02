import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // The Codama client generated from the program's IDL (../clients/js), the only way instructions are built.
      "@tradrbot/solana-client": fileURLToPath(new URL("../clients/js/src/generated/index.ts", import.meta.url)),
    },
    // The generated client sits outside this package: its @solana/kit must be this app's copy, not a second one.
    dedupe: ["react", "react-dom", "@solana/kit"],
  },
  // Navegadores de celulares viejos: sin esto el CSS sale con @media (width<=800px), que Chrome <104 ignora entero
  // (el celu muestra el layout de escritorio), y el JS con sintaxis que no entienden.
  build: {
    target: ["chrome87", "safari14", "firefox78", "edge88"],
    cssTarget: ["chrome87", "safari14", "firefox78", "edge88"],
    cssMinify: "esbuild", // lightningcss junta las declaraciones repetidas con var() y se come los respaldos de color-mix
  },
  server: {
    host: "127.0.0.1",
    port: 8018,
    strictPort: true,
    headers: { "X-TradrBot-Front": "visual-exploration" },
  },
  test: { include: ["test/**/*.test.js", "tests/**/*.test.js"] },
  preview: { host: "127.0.0.1", port: 8018, strictPort: true },
});
