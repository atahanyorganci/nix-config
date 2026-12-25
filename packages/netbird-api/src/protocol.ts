/**
 * NetbirdProtocol — distilled's bearer-REST protocol instantiated for the
 * NetBird management API.
 *
 * NetBird speaks plain JSON with no success envelope: objects come back bare
 * and list endpoints answer with bare arrays. Failures are `{ message, code }`
 * at the top level, where the self-hosted server sets `code` to the numeric
 * HTTP status and NetBird Cloud may use strings.
 *
 * The API is rooted at `/api` on the management host, and the generated
 * routes carry that prefix, so `managementUrl` is the bare origin.
 */
import { resolveNode } from "@distilled.cloud/core/annotations";
import { restProtocol, type RestErrorEnvelope } from "@distilled.cloud/core/protocol-rest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { Credentials } from "./credentials.ts";
import { NetbirdParseError, UnknownNetbirdError, type NetbirdServiceError } from "./errors.ts";
import type { ErrorOf, Protocol, RequirementsOf } from "@distilled.cloud/core/protocol";
import type * as HttpClient from "effect/http/HttpClient";
import type * as AST from "effect/SchemaAST";

/** Error channel shared by every generated NetBird operation. */
export type NetbirdOpError = NetbirdServiceError | ErrorOf<typeof NetbirdProtocol>;

/** Requirements shared by every generated NetBird operation. */
export type NetbirdOpContext = Credentials | HttpClient.HttpClient;

const errorEnvelope = (body: unknown): RestErrorEnvelope | undefined => {
	if (body === null || typeof body !== "object") return undefined;
	const record = body as Record<string, unknown>;
	const code = typeof record.code === "string" || typeof record.code === "number" ? record.code : undefined;
	const message = typeof record.message === "string" ? record.message : undefined;
	if (code === undefined && message === undefined) return undefined;
	return { ...(code !== undefined ? { code } : {}), ...(message !== undefined ? { message } : {}) };
};

/** Personal access tokens use the `Token` scheme; accept a pre-formatted header too. */
const authorization = (token: string): string =>
	token.startsWith("Token ") || token.startsWith("Bearer ") ? token : `Token ${token}`;

const baseProtocol = /*@__PURE__*/ restProtocol({
	// Resolved on the CALLING fiber per request; the Credentials service holds
	// an effect, so a token rotated between calls is picked up.
	credentials: /*@__PURE__*/ Effect.flatten(Credentials),
	baseUrl: credentials => credentials.managementUrl,
	headers: credentials => ({ Authorization: authorization(Redacted.value(credentials.apiToken)) }),
	errorEnvelope,
	unknownError: ({ code, message, body }) =>
		new UnknownNetbirdError({
			...(code !== undefined ? { code: String(code) } : {}),
			...(message ? { message } : {}),
			body,
		}),
	// Raised when strict response validation is enabled and a 2xx body fails its
	// schema, or when a body holding sensitive members is not JSON.
	parseError: ({ body, cause }) => new NetbirdParseError({ body, cause }),
});

/**
 * Self-hosted NetBird encodes empty collections as JSON `null` (Go nil
 * slices), and may answer with no body at all, which the REST protocol reads as
 * an empty object. Hand list responses back as an empty array so callers can
 * iterate them, and any other `null` as an empty object.
 */
const emptyForNullBody = (outputAst: AST.AST, value: unknown): unknown => {
	const empty =
		value === null || (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
	if (!empty) return value;
	return resolveNode(outputAst)._tag === "Arrays" ? [] : (value ?? {});
};

// `call`, the optional one-step path, is left out so that every response goes
// through this `decode`.
export const NetbirdProtocol: Protocol<ErrorOf<typeof baseProtocol>, RequirementsOf<typeof baseProtocol>> = {
	encode: baseProtocol.encode,
	decode: args => baseProtocol.decode(args).pipe(Effect.map(value => emptyForNullBody(args.outputAst, value))),
};
