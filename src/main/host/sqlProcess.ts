import type { HostChildProcess, HostChildSpawner } from "@core/host";
import { utilityProcess } from "electron";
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
 */
export function createGitHelperSpawner(entryPath: string): HostChildSpawner {
  // i18n-exempt: the process's own name in the system's list, as the others are named
  return utilitySpawner(entryPath, "Infinitary Git");
}

function utilitySpawner(entryPath: string, serviceName: string): HostChildSpawner {
  return {
    spawn: (): HostChildProcess => {
      const child = stopsWithoutWaiting(
        utilityProcess.fork(entryPath, [], {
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
