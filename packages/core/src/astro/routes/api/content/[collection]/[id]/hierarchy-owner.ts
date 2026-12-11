import { hasPermission } from "@emdash-cms/auth";
import type { APIRoute } from "astro";

import { requirePerm } from "#api/authorize.js";
import { apiError, apiSuccess, handleError } from "#api/error.js";
import { isParseError, parseQuery } from "#api/parse.js";
import { localeFilterQuery } from "#api/schemas/common.js";
import { ContentRepository } from "#db/repositories/content.js";

export const prerender = false;

export const GET: APIRoute = async ({ params, url, locals: { emdash, user } }) => {
	const denied = requirePerm(user, "content:read");
	if (denied) return denied;
	if (!emdash?.db) return apiError("NOT_CONFIGURED", "EmDash is not initialized", 500);
	const query = parseQuery(url, localeFilterQuery);
	if (isParseError(query)) return query;
	try {
		const owner = await new ContentRepository(emdash.db).findHierarchyOwner(
			params.collection!,
			params.id!,
			{
				locale: query.locale,
				status: hasPermission(user, "content:read_drafts") ? undefined : "published",
			},
		);
		return apiSuccess({ owner });
	} catch (error) {
		return handleError(error, "Failed to read hierarchy parent", "HIERARCHY_READ_ERROR");
	}
};
