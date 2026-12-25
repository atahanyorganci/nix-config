import { it } from "@effect/vitest";
import { credentials } from "@yorganci/netbird-api/Credentials";
import { groupsGet, groupsGroupIdGet } from "@yorganci/netbird-api/groups";
import { usersUserIdTokensPost } from "@yorganci/netbird-api/tokens";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Redacted from "effect/Redacted";
import { describe, expect } from "vitest";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";

/** Runs a NetBird call against a client that always answers with `response`. */
const answering =
	(response: () => Response, requests: Array<HttpClientRequest.HttpClientRequest> = []) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>) =>
		effect.pipe(
			Effect.provideService(
				HttpClient.HttpClient,
				HttpClient.make(request =>
					Effect.sync(() => {
						requests.push(request);
						return HttpClientResponse.fromWeb(request, response());
					}),
				),
			),
			Effect.provide(credentials({ apiToken: "pat", managementUrl: "https://netbird.example.com" })),
		);

const failure = (status: number) => () => Response.json({ code: status, message: "nope" }, { status });

describe("NetbirdProtocol", () => {
	it.effect("authenticates against the management URL", () =>
		Effect.gen(function* () {
			const requests: Array<HttpClientRequest.HttpClientRequest> = [];
			yield* groupsGet({}).pipe(answering(() => Response.json([]), requests));
			expect(requests).toHaveLength(1);
			expect(requests[0]!.url).toBe("https://netbird.example.com/api/groups");
			expect(requests[0]!.headers.authorization).toBe("Token pat");
		}),
	);

	it.effect("reads a null list as empty", () =>
		Effect.gen(function* () {
			expect(yield* groupsGet({}).pipe(answering(() => Response.json(null)))).toEqual([]);
		}),
	);

	it.effect("reads a list response without a body as empty", () =>
		Effect.gen(function* () {
			expect(yield* groupsGet({}).pipe(answering(() => new Response("")))).toEqual([]);
		}),
	);

	it.effect("fails with the class of a status the operation does not declare", () =>
		Effect.gen(function* () {
			const error = yield* groupsGroupIdGet({ groupId: "g" }).pipe(answering(failure(404)), Effect.flip);
			expect(error._tag).toBe("NotFound");
		}),
	);

	it.effect("falls back to UnknownNetbirdError for an unmapped status", () =>
		Effect.gen(function* () {
			const error = yield* groupsGroupIdGet({ groupId: "g" }).pipe(answering(failure(418)), Effect.flip);
			expect(error).toMatchObject({ _tag: "UnknownNetbirdError", code: "418", message: "nope" });
		}),
	);

	it.effect("redacts a new token once", () =>
		Effect.gen(function* () {
			const created = yield* usersUserIdTokensPost({ userId: "u", name: "ci", expires_in: 1 }).pipe(
				answering(() => Response.json({ plain_token: "nbp_secret", personal_access_token: { id: "t" } })),
			);
			expect(Redacted.value(created.plain_token)).toBe("nbp_secret");
		}),
	);
});
