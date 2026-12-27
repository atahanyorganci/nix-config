/**
 * Jobs on disk, the only place their state is kept. A directory each, with the
 * job in `job.json` and its output in `log`, in Pi's agent directory: the system
 * cleans the temporary one, while a session may stay open for days.
 *
 * All of it is synchronous. The files are tiny, and nothing can happen between
 * reading a job and writing it back.
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { randomInt } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../json.ts";
import type { Job, JobId } from "./job.ts";

/** How long a job that ended can still be read. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const LETTERS = "abcdefghjkmnpqrstuvwxyz";
/** Without those that are easily mistaken for one another. */
const CHARACTERS = `${LETTERS}23456789`;

const root = () => join(getAgentDir(), "jobs");
const directoryOf = (id: JobId) => join(root(), id);
const fileOf = (id: JobId) => join(directoryOf(id), "job.json");

export const logPathOf = (id: JobId) => join(directoryOf(id), "log");

/** Make the directory for a new job, whose id is not taken by any other. */
export function createJobDirectory(): JobId {
	mkdirSync(root(), { recursive: true, mode: 0o700 });
	while (true) {
		const pick = (from: string) => from[randomInt(from.length)]!;
		const id = pick(LETTERS) + pick(CHARACTERS) + pick(CHARACTERS);
		try {
			mkdirSync(directoryOf(id), { mode: 0o700 });
			return id;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

/** Returns undefined when there is no such job, or its directory was removed. */
export function readJob(id: JobId): Job | undefined {
	try {
		const job: unknown = JSON.parse(readFileSync(fileOf(id), "utf8"));
		return isJob(job) && job.id === id ? job : undefined;
	} catch {
		return undefined;
	}
}

/** Returns whether it was written: with a full disk or a removed directory, the job goes on regardless. */
export function writeJob(job: Job): boolean {
	const temporary = `${fileOf(job.id)}.${process.pid}`;
	try {
		writeFileSync(temporary, `${JSON.stringify(job, undefined, "\t")}\n`, { mode: 0o600 });
		renameSync(temporary, fileOf(job.id));
		return true;
	} catch {
		return false;
	}
}

export function removeJob(id: JobId): void {
	rmSync(directoryOf(id), { recursive: true, force: true });
}

export function logSize(id: JobId): number {
	return statSync(logPathOf(id), { throwIfNoEntry: false })?.size ?? 0;
}

/** Every job there is, after removing those that ended long ago. */
export function readJobs(now = Date.now()): Job[] {
	let ids: string[];
	try {
		ids = readdirSync(root());
	} catch {
		return [];
	}
	return ids.flatMap(id => {
		const job = readJob(id);
		if (job && !job.ended) return [job];
		// A directory without a job is one that is just being made, or was left by a crash.
		const changed = statSync(job ? fileOf(id) : directoryOf(id), { throwIfNoEntry: false })?.mtimeMs ?? now;
		if (now - changed > KEEP_MS) {
			removeJob(id);
			return [];
		}
		return job ? [job] : [];
	});
}

/** Enough to act on it safely; the rest only ever comes from here. */
function isJob(value: unknown): value is Job {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		typeof value.command === "string" &&
		typeof value.cwd === "string" &&
		typeof value.session === "string" &&
		typeof value.host === "string" &&
		// Signalling group 0 or 1 would hit Pi itself, or everything.
		Number.isInteger(value.group) &&
		(value.group as number) > 1 &&
		typeof value.startedAt === "number" &&
		typeof value.background === "boolean" &&
		(value.owner === undefined || (isRecord(value.owner) && Number.isInteger(value.owner.pid)))
	);
}
