import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig({
  root,
  base: "/",
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false, chunkSizeWarningLimit: 900 },
  // `npm run dev:web` — proxies /api to the control plane so the browser only ever uses relative URLs
  server: { host: "0.0.0.0", port: 5173, allowedHosts: true, proxy: { "/api": { target: "http://localhost:8080", changeOrigin: false } } },
});
