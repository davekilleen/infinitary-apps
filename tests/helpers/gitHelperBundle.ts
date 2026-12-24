import { join, resolve } from "node:path";
import { build } from "vite";
import { scratchDir } from "./scratchDirs";

/**
 * The git helper's entry (src/core/workspace/gitHelperProcess.ts) built the
 * way the app builds it - one file, its imports inlined - so a test forks the
 * real thing with plain Node, as `sqlProcessBundle` does for the query process.
 */
export async function bundleGitHelper(): Promise<string> {
  const root = resolve(__dirname, "../..");
  const outDir = scratchDir("infinitary-git-helper-");
  await build({
    configFile: false,
    logLevel: "silent",
    root,
    resolve: {
      alias: {
        "@core": resolve(root, "src/core"),
        "@shared": resolve(root, "src/shared"),
      },
    },
    ssr: { noExternal: true, target: "node" },
    build: {
      ssr: resolve(root, "src/core/workspace/gitHelperProcess.ts"),
      outDir,
      emptyOutDir: false,
      minify: false,
      target: "node24",
      rollupOptions: { output: { format: "es", entryFileNames: "gitHelperProcess.mjs" } },
    },
  });
  return join(outDir, "gitHelperProcess.mjs");
}
