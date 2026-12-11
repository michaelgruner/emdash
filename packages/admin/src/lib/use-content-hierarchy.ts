import { t } from "@lingui/core/macro";
import { useQueries, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { ApiResponseError, type FindManyResult } from "./api/client.js";
import { fetchContentList, fetchHierarchyOwner, type ContentItem } from "./api/content.js";

export interface HierarchyRow {
	depth: number;
	expanded: boolean;
	loading: boolean;
}

export interface BranchContinuation {
	parent: ContentItem;
	depth: number;
	loading: boolean;
	action: { type: "more" | "reload" } | { type: "retry"; error: Error };
	load: () => void;
}

function isInvalidCursor(error: Error | null | undefined) {
	return error instanceof ApiResponseError && error.code === "INVALID_CURSOR";
}

interface BranchPage {
	parent: string;
	cursor?: string;
}

function branchKey(collection: string, locale: string | undefined, { parent, cursor }: BranchPage) {
	return ["content", collection, "hierarchy-children", locale, parent, cursor];
}

// Keep expansion across root pages, but only observe requests reachable from the current one.
function visiblePages(
	client: QueryClient,
	collection: string,
	locale: string | undefined,
	roots: ContentItem[],
	expanded: BranchPage[],
) {
	const requested = new Map<string, Set<string | undefined>>();
	for (const { parent, cursor } of expanded) {
		const cursors = requested.get(parent) ?? new Set<string | undefined>();
		cursors.add(cursor);
		requested.set(parent, cursors);
	}
	const visible: BranchPage[] = [];
	function visit(parent: string) {
		const cursors = requested.get(parent);
		if (!cursors) return;
		requested.delete(parent);
		let cursor: string | undefined;
		while (cursors.delete(cursor)) {
			const page = { parent, cursor };
			visible.push(page);
			const data = client.getQueryData<FindManyResult<ContentItem>>(
				branchKey(collection, locale, page),
			);
			if (!data) break;
			if (requested.size) for (const child of data.items) visit(child.id);
			cursor = data.nextCursor;
			if (!cursor) break;
		}
	}
	for (const root of roots) visit(root.id);
	return visible;
}

type Page = FindManyResult<ContentItem>;

interface Source {
	key: QueryKey;
	group: string | null;
	items: ContentItem[];
}
interface Duplicate {
	item: ContentItem;
	first: Source;
	second: Source;
}

function useResolveDuplicate(
	client: QueryClient,
	collection: string,
	locale: string | undefined,
	conflict?: Duplicate,
) {
	const id = conflict?.item.id;
	const first = conflict?.first;
	const second = conflict?.second;
	// Query objects identify the exact cached pages across renders and root pagination.
	const cache = client.getQueryCache();
	const firstQuery = first && cache.find({ queryKey: first.key, exact: true });
	const secondQuery = second && cache.find({ queryKey: second.key, exact: true });
	const firstItems = first?.items,
		secondItems = second?.items;
	const firstGroup = first?.group,
		secondGroup = second?.group;
	const [failure, setFailure] = useState<{
		id: string;
		first: ContentItem[];
		second: ContentItem[];
		error: Error;
		invalid: boolean;
	}>();
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		if (!id || !firstQuery || !secondQuery || !firstItems || !secondItems) return;
		let active = true;
		const fail = (error: Error, invalid: boolean) =>
			setFailure({ id, first: firstItems, second: secondItems, error, invalid });
		void fetchHierarchyOwner(collection, id, locale).then(
			(owner) => {
				if (!active) return;
				if (owner && owner.parentGroups.length > 1) {
					fail(new Error(t`Duplicate entry in collection hierarchy`), true);
					return;
				}
				// No visible parent is a root. An invisible or deleted entry belongs to neither page.
				const group = owner ? (owner.parentGroups[0] ?? null) : undefined;
				for (const [query, items, sourceGroup] of [
					[firstQuery, firstItems, firstGroup],
					[secondQuery, secondItems, secondGroup],
				] as const) {
					if (sourceGroup === group) continue;
					client.setQueryData<Page>(query.queryKey, (current) => {
						if (current?.items !== items) return undefined;
						return {
							...current,
							items: items.filter((item) => item.id !== id),
							...(current.total !== undefined && { total: current.total - 1 }),
						};
					});
				}
				if (firstGroup === group && secondGroup === group) {
					// The same owner can occur in overlapping cached pages. A repeat within
					// a single server response, however, cannot be explained by a move.
					if (firstQuery === secondQuery)
						fail(new Error(t`Duplicate entry in collection hierarchy`), true);
					else {
						void client.invalidateQueries({ queryKey: firstQuery.queryKey, exact: true });
						void client.invalidateQueries({ queryKey: secondQuery.queryKey, exact: true });
					}
				}
				return;
			},
			(error: Error) => {
				if (active) fail(error, false);
			},
		);
		return () => {
			active = false;
		};
	}, [
		client,
		collection,
		locale,
		id,
		firstQuery,
		secondQuery,
		firstItems,
		secondItems,
		firstGroup,
		secondGroup,
		attempt,
	]);
	const current =
		failure && failure.id === id && failure.first === firstItems && failure.second === secondItems
			? failure
			: undefined;
	return {
		failure: current,
		retry: () => {
			setFailure(undefined);
			setAttempt((n) => n + 1);
		},
	};
}

export function useContentHierarchy(
	collection: string,
	locale: string | undefined,
	roots: ContentItem[],
	enabled: boolean,
	rootKey: QueryKey,
) {
	const [expanded, setExpanded] = useState<BranchPage[]>([]);
	const [scope, setScope] = useState({ collection, locale });
	if (scope.collection !== collection || scope.locale !== locale) {
		setScope({ collection, locale });
		setExpanded([]);
	}
	const client = useQueryClient();
	const pages =
		enabled && expanded.length ? visiblePages(client, collection, locale, roots, expanded) : [];
	const queries = useQueries({
		queries: pages.map(({ parent, cursor }) => ({
			queryKey: branchKey(collection, locale, { parent, cursor }),
			queryFn: () =>
				fetchContentList(collection, { hierarchyParent: parent, locale, cursor, limit: 100 }),
		})),
	});
	const invalidIndex = queries.findIndex(
		(query, i) =>
			pages[i]!.cursor !== undefined && isInvalidCursor(query.error) && !query.isFetching,
	);
	const staleParent = pages[invalidIndex]?.parent;
	useEffect(() => {
		if (staleParent === undefined) return;
		const key = branchKey(collection, locale, { parent: staleParent });
		client.removeQueries({
			queryKey: key.slice(0, -1),
			predicate: (query) => query.queryKey.at(-1) !== undefined,
		});
		setExpanded((previous) =>
			previous.filter((page) => page.parent !== staleParent || page.cursor === undefined),
		);
		void client.invalidateQueries({ queryKey: key, exact: true });
	}, [client, collection, locale, staleParent]);
	const children = new Map<string, Map<string | undefined, (typeof queries)[number]>>();
	for (const [i, { parent, cursor }] of pages.entries()) {
		const branch = children.get(parent) ?? new Map<string | undefined, (typeof queries)[number]>();
		branch.set(cursor, queries[i]!);
		children.set(parent, branch);
	}
	const moreAfter = new Map<string, BranchContinuation[]>();
	function addControl(control: BranchContinuation) {
		const after = items.at(-1)!.id;
		const controls = moreAfter.get(after) ?? [];
		controls.push(control);
		moreAfter.set(after, controls);
	}
	const rows = new Map<string, HierarchyRow & { source: Source }>();
	let conflict: Duplicate | undefined;
	const items: ContentItem[] = [];
	function visit(item: ContentItem, depth: number, source: Source) {
		const existingRow = rows.get(item.id);
		if (existingRow) {
			conflict ??= { item, first: existingRow.source, second: source };
			return;
		}
		const branch = children.get(item.id);
		const head = branch?.get(undefined);
		rows.set(item.id, { depth, source, expanded: !!head, loading: !!head?.isPending });
		items.push(item);
		if (!head || !branch) return;
		const seenCursors = new Set<string>();
		let page = head;
		let pageCursor: string | undefined;
		for (;;) {
			if (page.data) {
				const childSource: Source = {
					key: branchKey(collection, locale, { parent: item.id, cursor: pageCursor }),
					group: item.translationGroup ?? item.id,
					items: page.data.items,
				};
				for (const child of page.data.items) visit(child, depth + 1, childSource);
			}
			if (page.error) {
				const { error, isFetching, refetch } = page;
				addControl({
					parent: item,
					depth: depth + 1,
					loading: isFetching,
					action: { type: "retry", error },
					load: () => {
						void refetch();
					},
				});
			}
			const cursor = page.data?.nextCursor;
			if (!cursor) return;
			const next = branch.get(cursor);
			// Separately cached pages may point back to an earlier page after a reorder.
			if (isInvalidCursor(next?.error)) return;
			const restart = seenCursors.has(cursor);
			if (!restart && next && (next.data || next.error)) {
				seenCursors.add(cursor);
				pageCursor = cursor;
				page = next;
				continue;
			}
			addControl({
				parent: item,
				depth: depth + 1,
				loading: head.isFetching || !!next?.isFetching,
				action: { type: restart ? "reload" : "more" },
				load() {
					if (restart) {
						setExpanded((previous) =>
							previous.filter((p) => p.parent !== item.id || p.cursor === undefined),
						);
						void head.refetch();
					} else {
						setExpanded((previous) =>
							previous.some((p) => p.parent === item.id && p.cursor === cursor)
								? previous
								: [...previous, { parent: item.id, cursor }],
						);
					}
				},
			});
			return;
		}
	}
	if (enabled) {
		const source: Source = { key: rootKey, group: null, items: roots };
		for (const root of roots) visit(root, 0, source);
	}
	const resolution = useResolveDuplicate(client, collection, locale, conflict);
	if (conflict && resolution.failure && !resolution.failure.invalid) {
		const controls = moreAfter.get(conflict.item.id) ?? [];
		controls.push({
			parent: conflict.item,
			depth: rows.get(conflict.item.id)!.depth + 1,
			loading: false,
			action: { type: "retry", error: resolution.failure.error },
			load: resolution.retry,
		});
		moreAfter.set(conflict.item.id, controls);
	}
	function toggle(id: string) {
		if (!children.has(id)) {
			setExpanded((previous) => [...previous, { parent: id }]);
			return;
		}
		const descendants = new Set<string>();
		function close(parent: string) {
			if (descendants.has(parent)) return;
			descendants.add(parent);
			for (const page of children.get(parent)?.values() ?? []) {
				for (const child of page.data?.items ?? []) close(child.id);
			}
		}
		close(id);
		setExpanded((previous) => previous.filter((item) => !descendants.has(item.parent)));
	}
	return {
		items,
		rows,
		moreAfter,
		toggle,
		error: resolution.failure?.invalid ? resolution.failure.error : undefined,
	};
}
