import { join } from "node:path";
import type { PolicySourceKind, PolicySourceProblem } from "@shared/managedPolicy";
import { KeptRecord } from "../keptRecord";

/** The newest lines the record keeps. */
export const POLICY_CHANGES_KEPT = 1000;

/** The record's file in a computer's data folder. */
export function policyChangeRecordPath(dataDir: string): string {
  return join(dataDir, "logs", "policy-changes.jsonl");
}

/**
 * A place's state in a line: `absent` when no source is there, `start`
 * before this run's first read, and `held` while its reads get no answer and
 * its last answered reading still applies.
 */
export type PolicyChangeState = "start" | "absent" | "read" | "held" | "unreadable";

/**
 * One system program a read started and how it ended: `answered` exited 0,
 * `exited` exited with another `code` (reg's 1 is also a key that is not
 * there), `not-started` never ran, `no-answer` was stopped at its time limit;
 * `ms` from its start to its end.
 */
export type PolicyProgramRun = {
  program: "reg" | "powershell" | "plutil" | "other";
  outcome: "answered" | "exited" | "not-started" | "no-answer";
  code?: number;
  ms: number;
};

/**
 * One change of one source on this computer (docs/managed-policy.md,
 * "Reading each source"): when, where, from which state to which, why a
 * held or unreadable one could not be read, and every program the read that
 * saw it started. It holds no policy value.
 */
export type PolicyChangeLine = {
  at: string;
  location: string;
  kind: PolicySourceKind;
  from: PolicyChangeState;
  to: Exclude<PolicyChangeState, "start">;
  problem?: PolicySourceProblem;
  problemKey?: string;
  programs: PolicyProgramRun[];
};

/** `logs/policy-changes.jsonl`'s one writer in this process (`KeptRecord`). */
export class PolicyChangeRecord extends KeptRecord<PolicyChangeLine> {
  constructor(path: string) {
    super(path, POLICY_CHANGES_KEPT);
  }
}
