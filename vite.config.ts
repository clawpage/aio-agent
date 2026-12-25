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
      // The page names the build's files it does not load by itself: each language's messages, so boot.js asks for
      // the console's own beside the app's script (src/i18n/index.ts), and the other pages, which the service
      // worker keeps for opening offline (public/sw.js).
      transformIndexHtml: {
        order: "post",
        handler(_html, { bundle }) {
          const files = Object.values(bundle ?? {}).flatMap((c) => (c.type === "chunk" && c.facadeModuleId ? [{ file: `/${c.fileName}`, from: c.facadeModuleId }] : []));
          const languages = files.flatMap(({ file, from }) => { const dir = /\/locales\/([\w-]+)\/index\.ts$/.exec(from)?.[1]; return dir ? [`${dir === "zh" ? "zh-CN" : dir} ${file}`] : []; });
          const pages = files.filter(({ from }) => from.endsWith("/components/pages.ts")).map(({ file }) => file);
          return [
            { tag: "meta", attrs: { name: "aio-languages", content: languages.join(" ") }, injectTo: "head-prepend" },
            { tag: "meta", attrs: { name: "aio-pages", content: pages.join(" ") }, injectTo: "head-prepend" },
          ];
        },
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
    // The libraries every opening needs change far less often than the app: in a file of their own, a deploy
    // leaves the device's copy in use.
    rollupOptions: { output: { codeSplitting: { groups: [{ name: "vendor", test: /node_modules\/(react|react-dom|scheduler|dompurify|marked)\// }] } } },
  },
  server: {
    host: "127.0.0.1",
    port: 5199,
    proxy: {
      "/api": { target: "http://127.0.0.1:4892", changeOrigin: false },
    },
  },
});
