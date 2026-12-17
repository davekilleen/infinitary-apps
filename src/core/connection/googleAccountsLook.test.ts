import { PROTOCOL_VERSION } from "@shared/ipc";
import { expect, it } from "vitest";
import { lookFor } from "./cardCompatibility";
import { CONTRACT_CHANGES } from "./contractChanges";
import { unreadLook } from "./viewHello";

/**
 * INF-14501's approved plan, part 2: "Older phones and windows get the first
 * account only (contract change entry)". Data: an integrations view as a
 * home with two Google accounts and a held sign-in of a third sends it.
 */
const ADA = {
  id: "google",
  kind: "google",
  name: "Google (ada.park@gmail.com)",
  account: "ada.park@gmail.com",
  health: "ok",
};
const BO = {
  id: "google-mj4k2x9q7f3c1b8e",
  kind: "google",
  name: "Google (bo.lindqvist@gmail.com)",
  account: "bo.lindqvist@gmail.com",
  health: "ok",
};
const NOTION = { id: "mcp-notion", kind: "mcp", name: "Notion", health: "ok" };
const VIEW = {
  integrations: [ADA, BO, NOTION],
  addable: [
    { kind: "google", name: "Google" },
    { kind: "mcp", name: "MCP server" },
  ],
  otherAccount: { kind: "google", connection: "google", account: "cy.okafor@gmail.com" },
};

const older = unreadLook({
  protocolVersion: PROTOCOL_VERSION,
  changes: CONTRACT_CHANGES.names.filter((name) => name !== "google-accounts"),
});

it("shows a view without the change the first Google account alone, as one Google row", () => {
  expect(lookFor("inf:integrations:list", VIEW, older)).toEqual({
    integrations: [ADA, NOTION],
    addable: [{ kind: "mcp", name: "MCP server" }],
  });
});

it("offers an older view Google again once the first account is gone", () => {
  const without = { ...VIEW, integrations: [BO, NOTION] };
  expect(lookFor("inf:integrations:list", without, older)).toMatchObject({
    integrations: [NOTION],
    addable: [
      { kind: "google", name: "Google" },
      { kind: "mcp", name: "MCP server" },
    ],
  });
});

it("strips a sign-in's answer the same way", () => {
  expect(lookFor("inf:integrations:sign-in", { id: BO.id, view: VIEW }, older)).toMatchObject({
    view: { integrations: [ADA, NOTION] },
  });
});

it("shows a view that lists the change every account and the held sign-in", () => {
  const newer = unreadLook({ protocolVersion: PROTOCOL_VERSION, changes: CONTRACT_CHANGES.names });
  expect(lookFor("inf:integrations:list", VIEW, newer)).toEqual(VIEW);
});
