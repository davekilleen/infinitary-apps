import type { HostChildProcess, HostChildSpawner } from "@core/host";
import { hostEnv } from "@core/hostEnv";
import { loadBinProgram } from "@core/loadBin";
import { app, utilityProcess } from "electron";
import { stopsWithoutWaiting } from "./stopWithoutWaiting";

/**
 * The query process behind the `sql` read, as a utility process: a real
 * process the core can kill when a statement runs past its cap (one native
 * SQLite step cannot be interrupted, and the packaged app's run-as-node
 * fuse is off, so Node's own `fork` would start the whole app). The entry
 * is the built `sqlProcess` (src/core/sql/sqlProcess.ts).
 */
export function createSqlProcessSpawner(entryPath: string): HostChildSpawner {
  return utilitySpawner(entryPath, "Infinitary Records");
}

/**
 * The small process that starts git on Linux (src/core/workspace/gitHelper.ts),
 * a utility process for the same fuse's sake. The entry is the built
 * `gitHelperProcess`.
 *
 * Electron ends every utility process as the app quits, after `quit`, while
 * its exit events still reach JavaScript. That end is not told: the core stops
 * what a helper that failed was running, and a git still running when the app
 * quits is to run on, as one the app started itself does.
 */
export function createGitHelperSpawner(entryPath: string): HostChildSpawner {
  let quit = false;
  app.on("quit", () => {
    quit = true;
  });
  // i18n-exempt: the process's own name in the system's list, as the others are named
  const spawner = utilitySpawner(entryPath, "Infinitary Git", () => ({
    args: [
      loadBinProgram(
        { packaged: app.isPackaged, resourcesDir: process.resourcesPath, appDir: app.getAppPath() },
        "infinitary-git-start-gate",
      ),
    ],
    env: hostEnv(),
  }));
  return {
    spawn: () => {
      const child = spawner.spawn();
      const { onExit } = child;
      child.onExit = (listener) =>
        onExit((code) => {
          if (!quit) listener(code);
        });
      return child;
    },
  };
}

function utilitySpawner(
  entryPath: string,
  serviceName: string,
  launch?: () => { args: string[]; env: NodeJS.ProcessEnv },
): HostChildSpawner {
  return {
    spawn: (): HostChildProcess => {
      const options = launch?.();
      const child = stopsWithoutWaiting(
        utilityProcess.fork(entryPath, options?.args ?? [], {
          ...(options ? { env: options.env } : {}),
          serviceName,
          stdio: "inherit",
        }),
      );
      let exited = false;
      const exitListeners: ((code: number | null) => void)[] = [];
      child.once("exit", (code) => {
        exited = true;
        for (const listener of exitListeners) listener(code);
      });
      return {
        get pid() {
          return child.pid;
        },
        postMessage: (message) => {
          if (!exited) child.postMessage(message);
        },
        onMessage: (listener) => child.on("message", listener),
        onExit: (listener) => {
          exitListeners.push(listener);
        },
        kill: () => {
          if (!exited) child.kill();
        },
      };
    },
  };
}
