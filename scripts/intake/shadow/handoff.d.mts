import type { LabOff } from "../reproduce/lab.mjs";
import type { LabEntry } from "../reproduce/settle.mjs";
import type { Week } from "../reproduce/week.mjs";
import type { GitHubReader } from "./github.mjs";
export const DIGESTS_PER_FILE: number;
export type Labeled = { number: number; createdAt: string; labels: string[]; allLabels: string[]; comments: number; repositoryUrl?: string };
export type Digests = Map<number, { actAt: string; digest: Digest }>;
export type HandoffItem = { number: number; labels: string[]; actAt: string | null; file: string | null; reproducedAt?: string };
export type Lab = { off: LabOff; entries: LabEntry[]; now: number };
// biome-ignore lint/suspicious/noExplicitAny: a digest is the reader's JSON, checked by digest.mjs.
export type Digest = any;
export function readLabeled(gh: Pick<GitHubReader, "readAll">): Promise<Labeled[]>;
export function handoffFiles(labeled: Labeled[], digests: Digests, times: Map<number, string | null>, pulls: Map<number, number[] | "unknown">, lab?: Lab | null): { "index.json": { items: HandoffItem[]; lab?: { off: LabOff; week: Week } }; [file: string]: { items: Digest[] } };
export function replyTimes(gh: Pick<GitHubReader, "read" | "readAll">, labeled: Labeled[], digests: Digests): Promise<Map<number, string | null>>;
export function pullsNaming(gh: Pick<GitHubReader, "readAll">, labeled: Labeled[], times: Map<number, string | null>): Promise<Map<number, number[] | "unknown">>;
export function readDigests(input: { source?: string; previous?: string }): Digests;
export function reproductions(entries: LabEntry[] | undefined): Map<number, LabEntry>;
export function readLab(dir: string | undefined, now?: number): Lab | null;
