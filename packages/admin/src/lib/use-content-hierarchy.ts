import { useQueries } from "@tanstack/react-query";
import { useState } from "react";

import { fetchContentList, type ContentItem } from "./api/content.js";

export interface HierarchyRow {
	depth: number;
	expanded: boolean;
	loading: boolean;
}
async function fetchChildren(collection: string, parent: string, locale?: string) {
	const items: ContentItem[] = [];
	const limit = 100;
	for (let page = 1; ; page++) {
		const result = await fetchContentList(collection, {
			hierarchyParent: parent,
			page,
			limit,
			locale,
		});
		items.push(...result.items);
		if (result.items.length < limit || items.length >= (result.total ?? Infinity)) return items;
	}
}

export function useContentHierarchy(
	collection: string,
	locale: string | undefined,
	roots: ContentItem[],
	enabled: boolean,
) {
	const [expanded, setExpanded] = useState<string[]>([]);
	const [scope, setScope] = useState({ collection, locale });
	if (scope.collection !== collection || scope.locale !== locale) {
		setScope({ collection, locale });
		setExpanded([]);
	}
	const queries = useQueries({
		queries: (enabled ? expanded : []).map((id) => ({
			queryKey: ["content", collection, "hierarchy-children", locale, id],
			queryFn: () => fetchChildren(collection, id, locale),
		})),
	});
	const children = new Map(expanded.map((id, i) => [id, queries[i]]));
	const rows = new Map<string, HierarchyRow>();
	const items: ContentItem[] = [];
	function visit(item: ContentItem, depth: number) {
		if (rows.has(item.id)) throw new Error("Duplicate entry in collection hierarchy");
		const branch = children.get(item.id);
		rows.set(item.id, { depth, expanded: !!branch, loading: !!branch?.isPending });
		items.push(item);
		for (const child of branch?.data ?? []) visit(child, depth + 1);
	}
	if (enabled) for (const root of roots) visit(root, 0);
	function toggle(id: string) {
		if (!children.has(id)) {
			setExpanded((previous) => [...previous, id]);
			return;
		}
		const descendants = new Set<string>();
		function close(parent: string) {
			if (descendants.has(parent)) return;
			descendants.add(parent);
			for (const child of children.get(parent)?.data ?? []) close(child.id);
		}
		close(id);
		setExpanded((previous) => previous.filter((item) => !descendants.has(item)));
	}
	return { items, rows, toggle, error: queries.find((q) => q.error)?.error };
}
