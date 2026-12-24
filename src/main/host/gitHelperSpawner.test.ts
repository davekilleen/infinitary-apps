import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { createGitHelperSpawner } from "./sqlProcess";

const electron = vi.hoisted(() => ({
  app: undefined as unknown as EventEmitter,
  child: undefined as unknown as EventEmitter,
}));
vi.mock("electron", () => ({
  get app() {
    return electron.app;
  },
  utilityProcess: { fork: () => electron.child },
}));

/** A helper as the core holds it, and every end it is told of. */
function started() {
  electron.app = new EventEmitter();
  electron.child = Object.assign(new EventEmitter(), { pid: 4321, kill: () => true });
  const ends: (number | null)[] = [];
  createGitHelperSpawner("/built/gitHelperProcess.js")
    .spawn()
    .onExit((code) => ends.push(code));
  return ends;
}

// The core stops the gits of a helper it hears has ended, and a quit of the app
// leaves running gits alone, as it does those the app started itself.
it("tells of a git helper that ended while the app runs", () => {
  const ends = started();
  electron.child.emit("exit", 9);
  expect(ends).toEqual([9]);
});

it("does not tell of the end Electron gives the git helper as the app quits", () => {
  const ends = started();
  electron.app.emit("quit");
  electron.child.emit("exit", 0);
  expect(ends).toEqual([]);
});
