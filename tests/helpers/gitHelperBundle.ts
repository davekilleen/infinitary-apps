import { symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "vite";
import { compileGitStartGate } from "../../scripts/build-load-supervisor";
import { scratchDir } from "./scratchDirs";

/**
 * The git helper's entry (src/core/workspace/gitHelperProcess.ts) built the
 * way the app builds it - one file, its imports inlined - so a test forks the
 * real thing with plain Node, as `sqlProcessBundle` does for the query process.
 */
export async function bundleGitHelper(): Promise<{ entry: string; gate: string | undefined }> {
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
  // The entry loads koffi by name, which the app finds beside itself.
  symlinkSync(resolve(root, "node_modules"), join(outDir, "node_modules"), "junction");
  const gate = process.platform === "linux" ? join(outDir, "infinitary-git-start-gate") : undefined;
  if (gate) compileGitStartGate(gate);
  return { entry: join(outDir, "gitHelperProcess.mjs"), gate };
}
