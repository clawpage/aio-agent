import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import { defineConfig } from "vite";
import { API_VERSION } from "./src/common/version";

const version = (JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version;

export default defineConfig({
  root: "src/ui",
  plugins: [
    {
      // What this build needs from the control plane; the UI edge checks it at startup.
      name: "aio-ui-build-info",
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "aio-ui.json", source: JSON.stringify({ component: "ui", version, api: API_VERSION }) });
      },
      // A Brotli copy at the highest level beside each script and style: edge.mjs serves it.
      async writeBundle(options, bundle) {
        await Promise.all(Object.keys(bundle).filter((name) => /^assets\/.*\.(js|css)$/.test(name)).map(async (name) => {
          const file = path.join(options.dir!, name);
          const packed = await promisify(brotliCompress)(fs.readFileSync(file), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
          fs.writeFileSync(`${file}.br`, packed);
        }));
      },
    },
  ],
  esbuild: { jsx: "automatic" },
  // The console reports its build with app_open, so the dashboard shows which versions are still in use (an app's cached copy, say),
  // and shows it at the foot of the configuration page: the deployed tag (deploy/aio.mjs), else package.json's.
  define: { "import.meta.env.VITE_AIO_UI_VERSION": JSON.stringify(process.env.AIO_VERSION || version) },
  build: {
    outDir: "../../dist/ui",
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: "127.0.0.1",
    port: 5199,
    proxy: {
      "/api": { target: "http://127.0.0.1:4892", changeOrigin: false },
    },
  },
});
