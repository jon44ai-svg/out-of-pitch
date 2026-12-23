import { defineConfig } from "vite";

// GitHub Pages serves the repo under /out-of-pitch/; local dev at /.
export default defineConfig({
  base: process.env.GITHUB_PAGES ? "/out-of-pitch/" : "/",
  build: { target: "es2022", sourcemap: true },
});
