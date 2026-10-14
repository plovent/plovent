/**
 * Who may ask.
 *
 * plovent's own routes — the rollup's admin paths and the query route —
 * each take a bearer token of their own, and both compare it here, so a fix to
 * how it is compared is made once.
 */

/**
 * Whether the request carries `Authorization: Bearer <expected>`.
 *
 * Compares without leaking where the two first differ. Workers have
 * `crypto.subtle.timingSafeEqual`, but Node — where the query route's tests
 * run — does not, and a check that behaves the same in both is worth more than
 * either platform's. The lengths are compared first and are not secret; the
 * content comparison always visits every character of the expected token.
 */
export function authorized(request: Request, expected: string): boolean {
	// An empty secret would admit an empty header. Callers treat an unset token
	// as "no such route", but this should not depend on them remembering to.
	if (expected.length === 0) return false;
	const header = request.headers.get("authorization") ?? "";
	const given = header.slice(0, 7).toLowerCase() === "bearer " ? header.slice(7) : "";
	if (given.length !== expected.length) return false;
	let difference = 0;
	for (let i = 0; i < expected.length; i++) {
		difference |= given.charCodeAt(i) ^ expected.charCodeAt(i);
	}
	return difference === 0;
}
