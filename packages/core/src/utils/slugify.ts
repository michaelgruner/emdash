export { slugify } from "@emdash-cms/admin/slugify";

/**
 * Decode a URI-encoded slug parameter.
 *
 * Browsers percent-encode non-ASCII characters in URLs, so a slug like
 * "మేష-రాసి" arrives as "%e0%b0%ae%e0%b1%87%e0%b0%b7-%e0%b0%b0%e0%b0%be%e0%b0%b8%e0%b0%bf".
 * Call this on `Astro.params.slug` before using it in database lookups.
 */
export function decodeSlug(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	try {
		return decodeURIComponent(raw);
	} catch {
		return undefined;
	}
}

/**
 * Extract a slug source from content data: the collection's `titleField` when
 * it sets one and the entry has a value for it, otherwise `title`, then `name`.
 * Returns null if no suitable string field is found.
 */
export function getSlugSource(
	data: Record<string, unknown>,
	titleField?: string | null,
): string | null {
	const configured = titleField ? data[titleField] : undefined;
	if (typeof configured === "string" && configured.length > 0) return configured;
	if (typeof data.title === "string" && data.title.length > 0) return data.title;
	if (typeof data.name === "string" && data.name.length > 0) return data.name;
	return null;
}
