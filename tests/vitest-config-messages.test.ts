import { afterEach, expect, it, vi } from "vitest";

/**
 * Vitest loads vitest.config.ts for the run and again, as a fresh module, for
 * each project that extends it. Each load compiled every language's catalog, so
 * one run did that work seven times over, which was half the processor time of
 * a one-file run and took a cold run past its time limit on a busy computer.
 * Fixture: the real config loaded again and again in one process, its compiler
 * counted. Failure: a load after the first that compiles the catalogs again.
 */
const compile = vi.hoisted(() => vi.fn());
vi.mock("../scripts/generate-messages.ts", () => ({ writeCompiledMessages: compile }));

const WRITTEN = Symbol.for("infinitary.compiledMessagesWritten");
const runner = globalThis as { [WRITTEN]?: true };

afterEach(() => {
  delete runner[WRITTEN];
});

it("compiles the message catalogs once however many projects load the config", async () => {
  const { default: config } = await import("../vitest.config");
  const projects = config.test?.projects ?? [];
  expect(projects.length).toBeGreaterThan(1);
  for (const _ of projects) {
    vi.resetModules();
    await import("../vitest.config");
  }
  expect(compile).toHaveBeenCalledTimes(1);
});
