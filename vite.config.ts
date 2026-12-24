import { defineConfig } from "vite";

// GitHub Pages serves the repo under /out-of-pitch/; local dev at /.
export default defineConfig({
  base: process.env.GITHUB_PAGES ? "/out-of-pitch/" : "/",
  build: { target: "es2022", sourcemap: process.env.SOURCEMAP === "1" }, // maps were 68% of dist/APK
  // Separation worker (roadmap #1) is a module worker; ES format keeps
  // its code-split engine imports working under the Pages base path.
  worker: { format: "es" },
});
