import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import type { WorkOrderResponse } from "@shared/work";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  ANTIGRAVITY_TOKEN_FILE_NAME,
  ANTIGRAVITY_UNIFIED_TOKEN_FILE_NAME,
  applyAntigravityLink,
} from "../antigravity/antigravityFolder";
import { antigravityCrewHome } from "../antigravity/antigravityHomes";
import { RecordCopy } from "./recordCopy";
import { WorkDevices } from "./workDevices";

const TASK = "a1b2c3d4";
const COMPUTER = "work-mini";

/** A piece of a file as a work computer's copy answer carries it. */
function piece(name: string, text: string): WorkOrderResponse<"inf:session:copy">["files"][number] {
  const data = Buffer.from(text);
  return { name, size: data.length, offset: 0, data: data.toString("base64") };
}

/**
 * What a work computer from before its copy left the Antigravity sign-in
 * out answered for a placed Antigravity task: the program's folder whole,
 * the token it links to the account's beside the conversation.
 */
const OLDER_ANSWER: WorkOrderResponse<"inf:session:copy"> = {
  files: [
    piece(`antigravity/antigravity-cli/${ANTIGRAVITY_TOKEN_FILE_NAME}`, "fake-token-from-there"),
    piece(
      `antigravity/antigravity-cli/${ANTIGRAVITY_UNIFIED_TOKEN_FILE_NAME}`,
      "fake-token-from-there",
    ),
    piece("antigravity/antigravity-cli/conversations/c1.pb", "conversation"),
    piece("session-1.jsonl", '{"type":"user"}\n'),
  ],
  more: false,
};

/** This Mac's copy of the task's record, fed by a computer that answers as `OLDER_ANSWER`. */
function copyFrom(recordDir: string): RecordCopy {
  const devices = new WorkDevices();
  devices.attach({
    ask: async (_device, channel) => {
      if (channel !== "inf:session:copy") throw new Error(`asked ${channel}`);
      return OLDER_ANSWER;
    },
    onWorkDevice: () => () => {},
    onViewDevice: () => () => {},
  });
  return new RecordCopy(
    {
      task: TASK,
      deviceId: COMPUTER,
      devices,
      now: () => 0,
      log: () => {},
      following: () => false,
      callOpen: () => false,
    },
    recordDir,
  );
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => lstatSync(join(dir, name)).isFile())
    .map((name) => name.split(sep).join("/"))
    .sort();
}

// A work computer whose copy still sends the Antigravity sign-in, one not
// yet updated past that fix, put the account's token into this Mac's copy of
// the record, where nothing reads it, and nothing removed it while the task
// stayed open.
describe("RecordCopy and the Antigravity sign-in", () => {
  it("writes the record a computer sends and never the sign-in in it", async () => {
    const recordDir = join(scratchDir("record-copy-sign-in-"), "sessions");

    await copyFrom(recordDir).copy();

    expect(filesUnder(recordDir)).toEqual([
      "antigravity/antigravity-cli/conversations/c1.pb",
      "session-1.jsonl",
    ]);
  });

  // A move off a computer out of reach brings that computer's record into
  // the folder a run here holds, and the copy's write followed the run's
  // link into this Mac's own account token.
  it.each([
    { kind: "a symbolic link", platform: "linux" },
    { kind: "a hard link", platform: "win32" },
  ] as const)("leaves the sign-in a run here linked as $kind as it was", async ({ platform }) => {
    const account = join(scratchDir("record-copy-account-"), ANTIGRAVITY_TOKEN_FILE_NAME);
    writeFileSync(account, "fake-token-of-this-mac");
    const recordDir = join(scratchDir("record-copy-run-here-"), "sessions");
    const link = join(
      await antigravityCrewHome(recordDir),
      "antigravity-cli",
      ANTIGRAVITY_TOKEN_FILE_NAME,
    );
    applyAntigravityLink({ from: link, to: account }, platform);

    await copyFrom(recordDir).copy();

    expect(readFileSync(account, "utf8")).toBe("fake-token-of-this-mac");
    if (platform === "win32") expect(statSync(link).ino).toBe(statSync(account).ino);
    else expect(readlinkSync(link)).toBe(account);
    expect(readFileSync(join(recordDir, "session-1.jsonl"), "utf8")).toBe('{"type":"user"}\n');
  });
});
