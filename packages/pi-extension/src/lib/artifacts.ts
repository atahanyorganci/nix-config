import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Create a private directory for one fetch's artifacts. */
export async function createArtifactDir(): Promise<string> {
	return await mkdtemp(join(tmpdir(), "pi-fetch-"));
}
