/**
 * The signup form's password rules: what a password still needs, checked as
 * the visitor types, so the form can say which rule is missing.
 */

export function passwordRules(password: string): string[] {
	const missing: string[] = [];
	// A letter that is not lower case: any letter less the lower-case ones, the `v` flag's sets.
	const upper = new RegExp("[\\p{L}--\\p{Ll}]", "v");
	if (password.length < 10) missing.push("at least 10 characters");
	if (!upper.test(password)) missing.push("a capital letter");
	if (!/\d/.test(password)) missing.push("a digit");
	return missing;
}
