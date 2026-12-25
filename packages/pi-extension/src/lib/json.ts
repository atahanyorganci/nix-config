/** Narrow untrusted JSON to a plain object, so its fields can be checked one by one. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
