# `@yorganci/netbird-alchemy`

Alchemy provider for NetBird management resources, built on `@yorganci/netbird-api`.

## Resources

- `NetBird.Setup` — first-owner bootstrap via `POST /api/setup` (`password` is `Redacted`, generated when omitted); with `automation` it also creates a service user and its key with the one-time owner token, which it then deletes
- `NetBird.AccountSettings` — the account's user approval, group propagation and JWT group sync settings (adopted; every other setting is kept)
- `NetBird.Group` — peer groups
- `NetBird.Network` — networks
- `NetBird.Peer` — adopt existing mesh peers by `host` identity or stable `peerId` (not created by Alchemy)
- `NetBird.SetupKey` — setup keys (secret `key` is `Redacted`)
- `NetBird.ApiKey` — personal access tokens for management users (secret `token` is `Redacted`)
- `NetBird.User` — management / service users (optional `password` is `Redacted`)
- `NetBird.ReverseProxyDomain` — reverse-proxy domains
- `NetBird.ReverseProxyService` — reverse-proxy services (auth secrets are `Redacted`)
- `NetBird.Policy` — access-control policies (one rule per policy on NetBird 0.75; the dashboard Default policy is adopted and restored on destroy, never deleted)
- `NetBird.PostureCheck` — posture checks (client version, OS version, geolocation, peer network range, process)
- `NetBird.Route` — routes (exit nodes and network prefixes distributed to peer groups)
- `NetBird.NetworkResource` — network resources
- `NetBird.NetworkRouter` — network routers
- `NetBird.AgentGateway` — the account's Agent Network gateway: its keyless endpoint and collection settings (one per account; the endpoint is immutable once bootstrapped)
- `NetBird.AgentNetworkProvider` — upstream LLM APIs and gateways the endpoint routes to (`apiKey` is `Redacted` and never read back)
- `NetBird.AgentNetworkGuardrail` — model allowlist and prompt capture checks
- `NetBird.AgentNetworkPolicy` — which groups may call which providers, with optional token and spend caps

## Credentials

`providers()` registers a `NetBird` auth provider and resolves credentials the way Alchemy's built-in clouds do. On first use it takes them from the environment when `NB_PAT` is set, which includes a stack's `secrets` (e.g. `Doppler.Secrets`). In CI it reads only the environment. Otherwise it uses the selected Alchemy profile (`alchemy profile edit --add NetBird`).

| Variable            | Purpose                                                                  |
| ------------------- | ------------------------------------------------------------------------ |
| `NB_PAT`            | Personal access token (required for every resource except `Setup`)       |
| `NB_MANAGEMENT_URL` | Optional; management server origin, defaults to `https://api.netbird.io` |
| `DEBUG`             | Optional boolean; enables Debug log level in tests                       |

These are the variables NetBird's Terraform provider reads. `NetBird.Setup` does not use `Credentials` (setup is unauthenticated). Its `automation` key (`setup.automation.token`, which needs the server to run with `NB_SETUP_PAT_ENABLED=true`) is what to store as `NB_PAT` for Group, SetupKey, and other API resources; without it, mint a token in the dashboard.

Tests pass the fixture's bootstrapped PAT to `providers()` as `NB_PAT` / `NB_MANAGEMENT_URL` — no cloud token required.

## Examples

```typescript
import * as NetBird from "@yorganci/netbird-alchemy";

const bot =
	yield *
	NetBird.User("CiBot", {
		name: "ci-bot",
		role: "admin",
		isServiceUser: true,
	});

const apiKey =
	yield *
	NetBird.ApiKey("CiBotKey", {
		userId: bot.userId,
		name: "ci-bot-key",
		expiresIn: 365,
	});

const venus =
	yield *
	NetBird.Peer("Venus", {
		host: "venus",
	});

const domain =
	yield *
	NetBird.ReverseProxyDomain("AppDomain", {
		domain: "app.example.com",
		targetCluster: "proxy.example.com:443",
	});

const svc =
	yield *
	NetBird.ReverseProxyService("Web", {
		name: "web",
		domain: domain.domain,
		enabled: true,
		targets: [
			{
				targetId: venus.peerId,
				targetType: "peer",
				protocol: "http",
				port: 8080,
				enabled: true,
			},
		],
	});
```

### Agent Network

The gateway endpoint answers once an enabled provider and an enabled policy exist. Pass the gateway's
`endpoint` to each provider so a destroy deletes providers first; NetBird refuses to release the
endpoint while any exist.

```typescript
const gateway =
	yield *
	NetBird.AgentGateway("AgentGateway", {
		proxyAddress: "proxy.example.com",
		promptCollection: true,
	}).pipe(Alchemy.RemovalPolicy.retain());

const provider =
	yield *
	NetBird.AgentNetworkProvider("Gateway", {
		name: "agent-gateway",
		catalogId: "agentgateway",
		// Dialled from the proxy's host; no path, the request path is appended.
		upstreamUrl: "http://127.0.0.1:3000",
		apiKey: Redacted.make("unused"),
		models: [{ id: "gpt-4o-mini", inputPer1k: 0.00015, outputPer1k: 0.0006 }],
		gateway: gateway.endpoint,
	});

const capture =
	yield *
	NetBird.AgentNetworkGuardrail("Capture", {
		name: "capture-prompts",
		promptCapture: {},
	});

yield *
	NetBird.AgentNetworkPolicy("Agents", {
		name: "agents",
		sourceGroups: [agents.groupId],
		providers: [provider.providerId],
		guardrails: [capture.guardrailId],
	});
```

## Tests

Integration tests use `@alchemy.run/test/Vitest` with an Alchemy Docker fixture:

1. `beforeAll` deploys `netbirdio/netbird-server:0.80.0` (fresh volume + bind-mounted config)
2. Bootstrap a PAT via `POST /api/setup`
3. Each `test.provider` scratch stack exercises resources against that API
4. Scratch `destroy()` deletes NetBird API resources; `afterAll` destroys the container/volume

Requires a local Docker daemon. If Docker is unavailable, cases are skipped via `skipIf(!isDockerReady)`.

```bash
pnpm run test
```

If an interrupted run leaves orphans:

```bash
docker container prune
docker volume prune
```
