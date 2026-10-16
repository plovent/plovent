/**
 * Which secret signs what, where the deployment has a choice.
 *
 * A change request's request state at `/v0/mcp` (API.md §5.45) is signed
 * with a key derived from a secret of the deployment's. It was `ADMIN_TOKEN`,
 * the deployment's root credential, which then did two jobs: rotating it
 * broke every request state in flight, and anything that learnt the signing
 * secret learnt the root credential too. `MCP_STATE_SECRET` is its own, and
 * `ADMIN_TOKEN` signs only until it is set, so a deployment keeps working
 * until then. Setting it lapses the request states signed before: an agent
 * whose retry is refused asks again.
 */

/** The secret request states are signed with, as `handleMcp` takes it; none where neither is set. */
export function stateSecretOf(env: { MCP_STATE_SECRET?: string; ADMIN_TOKEN?: string }): {
	stateSecret?: string;
} {
	const secret = env.MCP_STATE_SECRET || env.ADMIN_TOKEN;
	return secret ? { stateSecret: secret } : {};
}
