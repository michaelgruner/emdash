import { i18n, setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { page, userEvent } from "vitest/browser";

import { ContentList } from "../../src/components/ContentList";
import type { ListPagination } from "../../src/components/ListPaginationFooter";
import type { ContentItem, TrashedContentItem } from "../../src/lib/api";
import { ApiResponseError } from "../../src/lib/api/client.js";
import * as contentApi from "../../src/lib/api/content.js";
import type {
	ContentListColumnCellContext,
	ContentListColumnExtension,
} from "../../src/lib/content-list-columns.js";
import { PluginAdminProvider, type PluginAdmins } from "../../src/lib/plugin-context.js";
import { useContentHierarchy } from "../../src/lib/use-content-hierarchy.js";
import { messages as enMessages } from "../../src/locales/en/messages.mjs";
import { render } from "../utils/render.tsx";

const NO_RESULTS_PATTERN = /No results for/;
const HAS_MORE_ITEMS_PATTERN = /21\+ items/;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const NO_POSTS_YET_REGEX = /No posts yet/;
const MOVE_TO_TRASH_CONFIRMATION_REGEX = /Move "Post" to trash/;
const PERMANENT_DELETE_CONFIRMATION_REGEX = /Permanently delete "Old Post"/;

vi.mock("../../src/lib/api/content.js", { spy: true });

vi.mock("@tanstack/react-router", async () => {
	const actual = await vi.importActual("@tanstack/react-router");
	return {
		...actual,
		Link: ({
			children,
			to,
			params,
			...props
		}: {
			children: React.ReactNode;
			to?: string;
			params?: Record<string, string>;
			[key: string]: unknown;
		}) => (
			<a
				href={
					typeof to === "string"
						? to
								.replace("$collection", params?.collection ?? "$collection")
								.replace("$id", params?.id ?? "$id")
						: "#"
				}
				{...props}
			>
				{children}
			</a>
		),
	};
});

function makeItem(overrides: Partial<ContentItem> = {}): ContentItem {
	return {
		id: "item_01",
		type: "posts",
		slug: "hello-world",
		status: "draft",
		data: { title: "Hello World" },
		authorId: "user_01",
		createdAt: "2025-01-01T00:00:00Z",
		updatedAt: "2025-01-02T00:00:00Z",
		publishedAt: null,
		scheduledAt: null,
		liveRevisionId: null,
		draftRevisionId: "rev_01",
		...overrides,
	};
}

function makeTrashedItem(overrides: Partial<TrashedContentItem> = {}): TrashedContentItem {
	return {
		...makeItem(),
		deletedAt: "2025-01-03T00:00:00Z",
		...overrides,
	};
}

/** The first row's cell in the column with this header. */
function firstRowCell(column: string) {
	const header = page
		.getByRole("columnheader", { name: column, exact: true })
		.element() as HTMLTableCellElement;
	const row = header.closest("table")!.tBodies[0]!.rows[0]!;
	return page.elementLocator(row.cells[header.cellIndex]!);
}

const defaultProps = {
	collection: "posts",
	collectionLabel: "Posts",
	items: [] as ContentItem[],
};

describe("ContentList", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe("rendering items", () => {
		it("expands each product independently and keeps matching child titles linked to separate entries", async () => {
			const root = (id: string) => makeItem({ id, hasChildren: true, data: { title: id } });
			const roots = [root("Products")];
			const productsRequest = Promise.withResolvers<void>();
			const entries: Record<string, ContentItem[]> = {
				Products: [root("Camera"), root("Inference")],
				Camera: [makeItem({ id: "camera-build", data: { title: "Building the Project" } })],
				Inference: [makeItem({ id: "inference-build", data: { title: "Building the Project" } })],
			};
			const fetch = vi
				.spyOn(contentApi, "fetchContentList")
				.mockImplementation(async (_, params) => {
					if (params?.hierarchyParent === "Products") await productsRequest.promise;
					const items = entries[params!.hierarchyParent!]!;
					return { items, total: items.length };
				});
			function Browser() {
				const tree = useContentHierarchy("docs", "en", roots, true, ["test-roots"]);
				return (
					<ContentList {...defaultProps} collection="docs" items={tree.items} hierarchy={tree} />
				);
			}
			try {
				const screen = await render(<Browser />);
				const expand = (title: string) => screen.getByRole("button", { name: "Expand " + title });
				await expand("Products").click();
				const loading = screen
					.getByRole("button", { name: "Collapse Products" })
					.getByRole("status");
				await expect.element(loading).toBeVisible();
				productsRequest.resolve();
				await expect.element(expand("Camera")).toBeVisible();
				await expect.element(loading).not.toBeInTheDocument();
				await expand("Camera").click();
				await expand("Inference").click();
				const links = screen.getByRole("link", { name: "Building the Project", exact: true });
				await expect.element(links.nth(1)).toBeVisible();
				expect(links.elements().map((a) => a.getAttribute("href"))).toEqual([
					"/content/docs/camera-build",
					"/content/docs/inference-build",
				]);
				await screen.getByRole("button", { name: "Collapse Camera" }).click();
				await expect.element(links).toHaveAttribute("href", "/content/docs/inference-build");
				await screen.getByRole("button", { name: "Collapse Products" }).click();
				await expect.element(links).not.toBeInTheDocument();
				expect(fetch).toHaveBeenCalledTimes(3);
			} finally {
				fetch.mockRestore();
			}
		});
		it.each(["load more", "boundary removed", "boundary moved"])(
			"loads large branches on demand (%s)",
			async (scenario) => {
				const parent = makeItem({ id: "parent", hasChildren: true, data: { title: "Tutorials" } });
				const roots = [parent];
				const docs = Array.from({ length: 101 }, (_, i) =>
					makeItem({ id: String(i), data: { title: "Guide " + (i + 1) } }),
				);
				let changed = false;
				const fetch = vi
					.spyOn(contentApi, "fetchContentList")
					.mockImplementation(async (_, params) => {
						expect(params?.hierarchyParent).toBe(parent.id);
						if (changed) {
							if (params?.cursor === "after-100")
								throw new ApiResponseError(400, "INVALID_CURSOR", "Missing cursor");
							const remaining = docs.filter((doc) => doc.id !== "99");
							if (scenario === "boundary removed")
								return { items: remaining, total: remaining.length };
							return params?.cursor === "after-101"
								? { items: [docs[99]!] }
								: { items: remaining, total: 101, nextCursor: "after-101" };
						}
						return params?.cursor === "after-100"
							? { items: docs.slice(100) }
							: { items: docs.slice(0, 100), total: docs.length, nextCursor: "after-100" };
					});
				const pagination: ListPagination = {
					page: 1,
					perPage: 20,
					totalCount: 1,
					isPending: false,
					onPageChange: vi.fn(),
					onPageSizeChange: vi.fn(),
				};
				function Browser() {
					const tree = useContentHierarchy("docs", "en", roots, true, ["test-roots"]);
					return (
						<ContentList
							{...defaultProps}
							items={tree.items}
							hierarchy={tree}
							pagination={pagination}
						/>
					);
				}
				try {
					const screen = await render(<Browser />);
					await screen.getByRole("button", { name: "Expand Tutorials" }).click();
					const more = screen.getByRole("button", { name: "Load more children of Tutorials" });
					await expect.element(more).toBeVisible();
					await expect
						.element(screen.getByRole("link", { name: "Guide 100", exact: true }))
						.toBeVisible();
					await expect
						.element(screen.getByRole("link", { name: "Guide 101", exact: true }))
						.not.toBeInTheDocument();
					expect(fetch).toHaveBeenCalledTimes(1);
					changed = scenario !== "load more";
					await more.click();
					if (changed) {
						await expect
							.element(screen.getByRole("link", { name: "Guide 100", exact: true }))
							.not.toBeInTheDocument();
					}
					await expect
						.element(screen.getByRole("link", { name: "Guide 101", exact: true }))
						.toBeVisible();
					if (scenario === "boundary moved") {
						await more.click();
						await expect
							.element(screen.getByRole("link", { name: "Guide 100", exact: true }))
							.toBeVisible();
						const guides = screen
							.getByRole("link", { name: /^Guide / })
							.elements()
							.map((link) => link.textContent);
						expect(guides).toEqual(
							[...docs.slice(0, 99), docs[100]!, docs[99]!].map((doc) => doc.data.title),
						);
					}
					await expect.element(more).not.toBeInTheDocument();
					expect(fetch).toHaveBeenCalledTimes(scenario === "boundary moved" ? 4 : changed ? 3 : 2);
				} finally {
					fetch.mockRestore();
				}
			},
		);
		it("discards the cached second page when Doc 200 of 201 is deleted", async () => {
			const roots = [makeItem({ id: "product", hasChildren: true, data: { title: "Product" } })];
			const docs = Array.from({ length: 201 }, (_, i) =>
				makeItem({ id: String(i + 1), data: { title: "Doc " + (i + 1) } }),
			);
			let saved = docs;
			const fetch = vi
				.spyOn(contentApi, "fetchContentList")
				.mockImplementation(async (_, params) => {
					expect(params?.hierarchyParent).toBe("product");
					if (!params?.cursor)
						return { items: saved.slice(0, 100), total: saved.length, nextCursor: "after-100" };
					if (params.cursor === "after-100")
						return {
							items: saved.slice(100, 200),
							nextCursor: saved.length > 200 ? "after-200" : undefined,
						};
					expect(params.cursor).toBe("after-200");
					throw new ApiResponseError(400, "INVALID_CURSOR", "Deleted page boundary");
				});
			// A cached second page must be discarded even if it would otherwise remain fresh.
			const client = new QueryClient({
				defaultOptions: { queries: { staleTime: Infinity, retry: false } },
			});
			function Browser() {
				const tree = useContentHierarchy("docs", "en", roots, true, ["test-roots"]);
				return (
					<ContentList
						{...defaultProps}
						collection="docs"
						items={tree.items}
						hierarchy={tree}
						pagination={{
							page: 1,
							perPage: 20,
							totalCount: roots.length,
							isPending: false,
							onPageChange: vi.fn(),
							onPageSizeChange: vi.fn(),
						}}
					/>
				);
			}
			try {
				const screen = await render(
					<QueryClientProvider client={client}>
						<Browser />
					</QueryClientProvider>,
				);
				const more = screen.getByRole("button", { name: "Load more children of Product" });
				const visibleDocs = () =>
					screen
						.getByRole("link", { name: /^Doc [0-9]+$/ })
						.elements()
						.map((link) => link.textContent);
				await screen.getByRole("button", { name: "Expand Product" }).click();
				await more.click();
				await vi.waitFor(() =>
					expect(visibleDocs()).toEqual(docs.slice(0, 200).map((doc) => doc.data.title)),
				);
				saved = docs.filter((doc) => doc.id !== "200");
				await more.click();
				await vi.waitFor(() =>
					expect(visibleDocs()).toEqual(docs.slice(0, 100).map((doc) => doc.data.title)),
				);
				await more.click();
				await vi.waitFor(() => expect(visibleDocs()).toEqual(saved.map((doc) => doc.data.title)));
				await expect.element(more).not.toBeInTheDocument();
				await expect
					.element(screen.getByRole("button", { name: "Reload children of Product" }))
					.not.toBeInTheDocument();
				expect(fetch.mock.calls.map(([, params]) => params?.cursor)).toEqual([
					undefined,
					"after-100",
					"after-200",
					undefined,
					"after-100",
				]);
			} finally {
				fetch.mockRestore();
				client.clear();
			}
		});

		it.each(["expand", "load more"])(
			"keeps the tree visible and retries only the failed branch page (%s)",
			async (scenario) => {
				const doc = (id: string, hasChildren = false) =>
					makeItem({ id, data: { title: id }, hasChildren });
				const roots = [doc("Products", true), doc("Tutorials", true)];
				const attempts: Array<[string, string | undefined]> = [];
				let fail = true;
				const fetch = vi
					.spyOn(contentApi, "fetchContentList")
					.mockImplementation(async (_, params) => {
						const parent = params!.hierarchyParent!;
						attempts.push([parent, params?.cursor]);
						if (parent === "Products") return { items: [doc("Camera")] };
						if (scenario === "load more" && !params?.cursor)
							return { items: [doc("First tutorial")], nextCursor: "next" };
						if (fail) throw new Error("Request failed");
						return { items: [doc("Last tutorial")] };
					});
				function Browser() {
					const tree = useContentHierarchy("docs", "en", roots, true, ["test-roots"]);
					if (tree.error) return <div>{tree.error.message}</div>;
					return <ContentList {...defaultProps} items={tree.items} hierarchy={tree} />;
				}
				try {
					const screen = await render(<Browser />);
					await screen.getByRole("button", { name: "Expand Products" }).click();
					await expect.element(screen.getByRole("link", { name: "Camera" })).toBeVisible();
					await screen.getByRole("button", { name: "Expand Tutorials" }).click();
					if (scenario === "load more")
						await screen.getByRole("button", { name: "Load more children of Tutorials" }).click();
					const retry = screen.getByRole("button", { name: "Retry loading children of Tutorials" });
					await expect.element(retry).toBeVisible();
					await expect.element(screen.getByRole("alert")).toHaveTextContent("Request failed");
					await expect.element(screen.getByRole("link", { name: "Camera" })).toBeVisible();
					if (scenario === "load more")
						await expect
							.element(screen.getByRole("link", { name: "First tutorial" }))
							.toBeVisible();
					const before = attempts.length;
					fail = false;
					await retry.click();
					await expect.element(screen.getByRole("link", { name: "Last tutorial" })).toBeVisible();
					await expect.element(retry).not.toBeInTheDocument();
					expect(attempts.slice(before)).toEqual([
						["Tutorials", scenario === "load more" ? "next" : undefined],
					]);
				} finally {
					fetch.mockRestore();
				}
			},
		);

		it("does not refetch a branch from a previous root page", async () => {
			const roots = ["Products", "Tutorials"].map((id) =>
				makeItem({ id, data: { title: id }, hasChildren: true }),
			);
			const fetch = vi
				.spyOn(contentApi, "fetchContentList")
				.mockResolvedValue({ items: [makeItem({ id: "guide", data: { title: "Guide" } })] });
			function Browser() {
				const [rootPage, setRootPage] = React.useState(0);
				const [refreshed, setRefreshed] = React.useState(false);
				const client = useQueryClient();
				const current = [roots[rootPage]!];
				const tree = useContentHierarchy("docs", "en", current, true, ["test-roots"]);
				return (
					<>
						<button onClick={() => setRootPage(1)}>Next root</button>
						<button
							onClick={async () => {
								await client.invalidateQueries({ queryKey: ["content", "docs"] });
								setRefreshed(true);
							}}
						>
							Refresh visible
						</button>
						{refreshed && <span>Refreshed</span>}
						<ContentList {...defaultProps} items={tree.items} hierarchy={tree} />
					</>
				);
			}
			try {
				const screen = await render(<Browser />);
				await screen.getByRole("button", { name: "Expand Products" }).click();
				await expect.element(screen.getByRole("link", { name: "Guide" })).toBeVisible();
				await screen.getByRole("button", { name: "Next root" }).click();
				await expect.element(screen.getByRole("link", { name: "Tutorials" })).toBeVisible();
				await screen.getByRole("button", { name: "Refresh visible" }).click();
				await expect.element(screen.getByText("Refreshed")).toBeVisible();
				expect(fetch).toHaveBeenCalledTimes(1);
			} finally {
				fetch.mockRestore();
			}
		});
		it.each([
			"between parents",
			"from the root",
			"moved back",
			"lookup retry",
			"duplicate on the server",
		] as const)("resolves conflicting snapshots using the saved parent (%s)", async (scenario) => {
			const doc = (id: string, hasChildren = false) =>
				makeItem({ id, hasChildren, data: { title: id } });
			const guide = doc("Building the Project");
			const products = [doc("Camera", true), doc("Inference", true)];
			const source = scenario === "from the root" ? "root" : "Camera";
			const entries: Record<string, ContentItem[]> = {
				root: [...products],
				Camera: [],
				Inference: [],
			};
			entries[source]!.push(guide);
			const fetch = vi
				.spyOn(contentApi, "fetchContentList")
				.mockImplementation(async (_, params) => {
					const items = [...entries[params?.hierarchyRoot ? "root" : params!.hierarchyParent!]!];
					return { items, total: items.length };
				});
			let release!: () => void;
			const pending = new Promise<void>((resolve) => {
				release = resolve;
			});
			const lookup = vi.spyOn(contentApi, "fetchHierarchyOwner").mockImplementation(async () => {
				await pending;
				return {
					parentGroups: ["Camera", "Inference"].filter((key) => entries[key]!.includes(guide)),
				};
			});
			if (scenario === "lookup retry")
				lookup.mockRejectedValueOnce(new Error("Could not read parent"));
			function Browser() {
				const roots = useQuery({
					queryKey: ["test-roots"],
					queryFn: () => contentApi.fetchContentList("docs", { hierarchyRoot: true }),
				});
				const tree = useContentHierarchy("docs", "en", roots.data?.items ?? [], true, [
					"test-roots",
				]);
				if (tree.error) return <div role="alert">{tree.error.message}</div>;
				return (
					<ContentList {...defaultProps} collection="docs" items={tree.items} hierarchy={tree} />
				);
			}
			try {
				const screen = await render(<Browser />);
				if (source !== "root") await screen.getByRole("button", { name: "Expand Camera" }).click();
				const guideLink = screen.getByRole("link", { name: guide.id, exact: true });
				await expect.element(guideLink).toBeVisible();
				if (scenario !== "duplicate on the server") {
					entries[source] = entries[source]!.filter((entry) => entry.id !== guide.id);
				}
				entries.Inference = [guide];
				await screen.getByRole("button", { name: "Expand Inference" }).click();
				await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith("docs", guide.id, "en"));
				if (scenario === "moved back") {
					entries.Inference = [];
					entries.Camera = [guide];
				}
				release();
				if (scenario === "lookup retry") {
					await expect
						.element(screen.getByRole("alert"))
						.toHaveTextContent("Could not read parent");
					await screen
						.getByRole("button", { name: "Retry loading children of " + guide.id })
						.click();
				}
				if (scenario === "duplicate on the server") {
					await expect.element(screen.getByRole("alert")).toHaveTextContent(/duplicate/i);
				} else {
					const parent = scenario === "moved back" ? "Camera" : "Inference";
					await vi.waitFor(() => {
						expect(guideLink.elements()).toHaveLength(1);
						expect(
							guideLink.element().closest("tr")?.previousElementSibling?.textContent,
						).toContain(parent);
					});
					await screen.getByRole("button", { name: "Collapse " + parent }).click();
					await expect.element(guideLink).not.toBeInTheDocument();
				}
				expect(lookup).toHaveBeenCalledTimes(scenario === "lookup retry" ? 2 : 1);
				expect(fetch).toHaveBeenCalledTimes(source === "root" ? 2 : 3);
			} finally {
				release();
				lookup.mockRestore();
				fetch.mockRestore();
			}
		});
		it("renders items in table with data.title", async () => {
			const items = [makeItem({ id: "1", data: { title: "My Post" } })];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			await expect.element(screen.getByText("My Post")).toBeInTheDocument();
		});

		it("links published translations to their locale-prefixed path", async () => {
			const items = [
				makeItem({
					status: "published",
					slug: "polski-test",
					locale: "pl",
					data: { title: "Polski test" },
				}),
			];
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={items}
					urlPattern="/posts/{slug}"
					i18n={{
						defaultLocale: "en",
						locales: ["en", "pl"],
						prefixDefaultLocale: false,
					}}
				/>,
			);

			await screen.getByRole("button", { name: "Actions for Polski test" }).click();
			await expect
				.element(screen.getByRole("menuitem", { name: "View published" }))
				.toHaveAttribute("href", "/pl/posts/polski-test");
		});

		it("links published entries under the site base", async () => {
			const items = [makeItem({ status: "published", slug: "hello", data: { title: "Hello" } })];
			const screen = await render(
				<ContentList {...defaultProps} items={items} urlPattern="/posts/{slug}" basePath="/blog" />,
			);

			await screen.getByRole("button", { name: "Actions for Hello" }).click();
			await expect
				.element(screen.getByRole("menuitem", { name: "View published" }))
				.toHaveAttribute("href", "/blog/posts/hello");
		});

		it("falls back to data.name when title is missing", async () => {
			const items = [makeItem({ id: "1", data: { name: "Named Item" } })];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			await expect.element(screen.getByText("Named Item")).toBeInTheDocument();
		});

		it("falls back to slug when title and name are missing", async () => {
			const items = [makeItem({ id: "1", slug: "my-slug", data: {} })];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			await expect.element(screen.getByText("my-slug")).toBeInTheDocument();
		});

		it("falls back to id when title, name, and slug are missing", async () => {
			const items = [makeItem({ id: "item_xyz", slug: null, data: {} })];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			await expect.element(screen.getByText("item_xyz")).toBeInTheDocument();
		});

		it("renders multiple items", async () => {
			const items = [
				makeItem({ id: "1", data: { title: "First" } }),
				makeItem({ id: "2", data: { title: "Second" } }),
				makeItem({ id: "3", data: { title: "Third" } }),
			];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			await expect.element(screen.getByText("First")).toBeInTheDocument();
			await expect.element(screen.getByText("Second")).toBeInTheDocument();
			await expect.element(screen.getByText("Third")).toBeInTheDocument();
		});

		it("renders configured custom fields using their field metadata", async () => {
			const items = [
				makeItem({
					data: {
						title: "Support request",
						ticket_number: "SUP-1042",
						priority: "urgent",
						labels: ["bug", "unknown"],
						vip: true,
					},
				}),
			];
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={items}
					listColumns={[
						{ slug: "ticket_number", label: "Ticket", kind: "string" },
						{
							slug: "priority",
							label: "Priority",
							kind: "select",
							options: [{ value: "urgent", label: "Urgent" }],
						},
						{
							slug: "labels",
							label: "Labels",
							kind: "multiSelect",
							options: [{ value: "bug", label: "Bug" }],
						},
						{ slug: "vip", label: "VIP", kind: "boolean" },
					]}
				/>,
			);

			await expect.element(screen.getByText("SUP-1042")).toBeInTheDocument();
			await expect.element(screen.getByText("Urgent")).toBeInTheDocument();
			await expect.element(screen.getByText("Bug, unknown")).toBeInTheDocument();
			await expect.element(screen.getByText("Yes")).toBeInTheDocument();
		});

		it("formats numeric, datetime, boolean, and missing custom-field values", async () => {
			const openedAt = "2025-01-02T00:00:00.000Z";
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[
						makeItem({
							updatedAt: "2025-03-04T00:00:00.000Z",
							data: {
								title: "Invoice",
								amount: 12345.67,
								opened_at: openedAt,
								paid: false,
								owner: null,
							},
						}),
					]}
					listColumns={[
						{ slug: "amount", label: "Amount", kind: "number" },
						{ slug: "opened_at", label: "Opened", kind: "datetime" },
						{ slug: "paid", label: "Paid", kind: "boolean" },
						{ slug: "owner", label: "Owner", kind: "string" },
					]}
				/>,
			);

			await expect
				.element(screen.getByText(new Intl.NumberFormat("en").format(12345.67)))
				.toBeInTheDocument();
			await expect
				.element(screen.getByText(new Intl.DateTimeFormat("en").format(new Date(openedAt))))
				.toBeInTheDocument();
			await expect.element(screen.getByText("No", { exact: true })).toBeInTheDocument();
			await expect.element(screen.getByText("Not set")).toBeInTheDocument();
		});

		it("does not expose unconfigured custom-field data", async () => {
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[
						makeItem({ data: { title: "Support request", priority: "urgent", secret: "Hidden" } }),
					]}
					listColumns={[{ slug: "priority", label: "Priority", kind: "string" }]}
				/>,
			);

			await expect.element(screen.getByText("urgent")).toBeInTheDocument();
			expect(screen.getByText("Hidden").query()).toBeNull();
		});
	});

	describe("empty states", () => {
		it("shows empty message for All tab", async () => {
			const screen = await render(<ContentList {...defaultProps} items={[]} />);
			await expect.element(screen.getByText(NO_POSTS_YET_REGEX)).toBeInTheDocument();
			await expect.element(screen.getByText("Create your first one")).toBeInTheDocument();
		});

		it("shows empty trash message in Trash tab", async () => {
			const screen = await render(<ContentList {...defaultProps} items={[]} trashedItems={[]} />);
			// Switch to Trash tab
			await screen.getByText("Trash").click();
			await expect.element(screen.getByText("Trash is empty")).toBeInTheDocument();
		});
	});

	describe("tab switching", () => {
		it("defaults to All tab", async () => {
			const items = [makeItem()];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			// Items should be visible (All tab active)
			await expect.element(screen.getByText("Hello World")).toBeInTheDocument();
		});

		it("switches to Trash tab", async () => {
			const trashed = [
				makeTrashedItem({
					id: "t1",
					data: { title: "Deleted Post" },
				}),
			];
			const screen = await render(
				<ContentList {...defaultProps} items={[makeItem()]} trashedItems={trashed} />,
			);
			await screen.getByText("Trash").click();
			await expect.element(screen.getByText("Deleted Post")).toBeInTheDocument();
		});

		it("shows trash count badge when items are trashed", async () => {
			const screen = await render(
				<ContentList {...defaultProps} items={[]} trashedItems={[]} trashedCount={42} />,
			);
			await expect.element(screen.getByText("42")).toBeInTheDocument();
		});

		it("shows each trashed item's locale when i18n is configured", async () => {
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[]}
					trashedItems={[makeTrashedItem({ id: "t1", locale: "fr" })]}
					i18n={{ defaultLocale: "en", locales: ["en", "fr"] }}
					activeLocale="fr"
					onLocaleChange={() => {}}
				/>,
			);
			await screen.getByText("Trash").click();
			await expect
				.element(screen.getByRole("columnheader", { name: "Locale" }))
				.toBeInTheDocument();
			await expect
				.element(screen.getByRole("cell", { name: "fr", exact: true }))
				.toBeInTheDocument();
		});

		it("omits the trash locale column on a single-locale site", async () => {
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[]}
					trashedItems={[makeTrashedItem({ id: "t1", locale: "en" })]}
				/>,
			);
			await screen.getByText("Trash").click();
			expect(screen.getByRole("columnheader", { name: "Locale" }).query()).toBeNull();
		});
	});

	describe("status badges", () => {
		it.each([
			["draft", "Draft"],
			["published", "Published"],
			["scheduled", "Scheduled"],
			["archived", "Archived"],
		] as const)("shows the normalized %s status with its icon", async (status, label) => {
			const items = [makeItem({ id: "1", status })];
			await render(<ContentList {...defaultProps} items={items} />);
			const badge = firstRowCell("Status").getByText(label).element();

			expect(badge.querySelector("svg")).not.toBeNull();
		});

		it("keeps status icons before their labels in Arabic RTL mode", async () => {
			const previousLanguage = document.documentElement.lang;
			const previousDirection = document.documentElement.dir;
			document.documentElement.lang = "ar";
			document.documentElement.dir = "rtl";

			try {
				const items = [makeItem({ id: "1", status: "draft" })];
				await render(<ContentList {...defaultProps} items={items} />);
				const badge = firstRowCell("Status").getByText("Draft").element();
				const icon = badge.querySelector("svg");
				const textNode = [...badge.childNodes].find(
					(node) => node.nodeType === Node.TEXT_NODE && node.textContent?.includes("Draft"),
				);

				expect(icon).not.toBeNull();
				expect(textNode).toBeDefined();
				const textRange = document.createRange();
				textRange.selectNode(textNode!);
				expect(icon!.getBoundingClientRect().left).toBeGreaterThan(
					textRange.getBoundingClientRect().left,
				);
			} finally {
				document.documentElement.lang = previousLanguage;
				document.documentElement.dir = previousDirection;
			}
		});

		it("shows the Pending changes companion badge when revisions differ", async () => {
			const items = [
				makeItem({
					id: "1",
					status: "published",
					draftRevisionId: "rev_draft",
					liveRevisionId: "rev_live",
				}),
			];
			await render(<ContentList {...defaultProps} items={items} />);
			const badge = firstRowCell("Status").getByText("Pending changes").element();
			expect(badge.querySelector("svg")).not.toBeNull();
		});

		it("does not show pending badge when the entry has never been published", async () => {
			const items = [
				makeItem({
					id: "1",
					status: "scheduled",
					draftRevisionId: "rev_draft",
					liveRevisionId: null,
				}),
			];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			expect(screen.getByText("Pending changes").query()).toBeNull();
		});

		it("does not show pending badge when revisions match", async () => {
			const items = [
				makeItem({
					id: "1",
					status: "published",
					draftRevisionId: "rev_same",
					liveRevisionId: "rev_same",
				}),
			];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			expect(screen.getByText("Pending changes").query()).toBeNull();
		});

		it("renders unknown status names without treating object properties as lifecycle states", async () => {
			const items = [makeItem({ id: "1", status: "toString" })];
			await render(<ContentList {...defaultProps} items={items} />);

			await expect
				.element(firstRowCell("Status").getByText("toString", { exact: true }))
				.toBeInTheDocument();
		});
	});

	describe("status filter", () => {
		it("shows icons with the selected status and each lifecycle option", async () => {
			const screen = await render(
				<ContentList {...defaultProps} statusFilter="draft" onStatusFilterChange={vi.fn()} />,
			);
			const filter = screen.getByRole("combobox", { name: "Filter by status" });

			expect(filter.element().querySelector("svg")).not.toBeNull();
			await filter.click();

			for (const label of ["Published", "Draft", "Scheduled", "Archived"]) {
				const option = screen.getByRole("option", { name: label });
				await expect.element(option).toBeInTheDocument();
				expect(option.element().querySelector("svg")).not.toBeNull();
			}
		});

		it("opens the date range calendar and clears the active range", async () => {
			const onDateFilterChange = vi.fn();
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[makeItem()]}
					statusFilter="all"
					onStatusFilterChange={vi.fn()}
					dateFilter={{ field: "createdAt", from: "2026-08-10", to: "2026-08-18" }}
					onDateFilterChange={onDateFilterChange}
				/>,
			);

			await screen.getByRole("button", { name: /Filter by date range:/ }).click();
			await expect.element(screen.getByText("Choose a date range")).toBeInTheDocument();

			await screen.getByRole("button", { name: "Clear", exact: true }).click();
			expect(onDateFilterChange).toHaveBeenCalledWith({
				field: "createdAt",
				from: "",
				to: "",
			});
		});

		it("supports an upper-bound-only date filter", async () => {
			const onDateFilterChange = vi.fn();
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[makeItem()]}
					statusFilter="all"
					onStatusFilterChange={vi.fn()}
					dateFilter={{ field: "createdAt", from: "2026-08-18", to: "2026-08-18" }}
					onDateFilterChange={onDateFilterChange}
				/>,
			);

			await screen.getByRole("button", { name: /Filter by date range:/ }).click();
			await screen.getByRole("button", { name: "Use as end date" }).click();

			expect(onDateFilterChange).toHaveBeenCalledWith({
				field: "createdAt",
				from: "",
				to: "2026-08-18",
			});
		});

		it("edits an upper-bound-only filter without converting it to a range", async () => {
			const onDateFilterChange = vi.fn();
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[makeItem()]}
					statusFilter="all"
					onStatusFilterChange={vi.fn()}
					dateFilter={{ field: "createdAt", from: "", to: "2026-08-18" }}
					onDateFilterChange={onDateFilterChange}
				/>,
			);

			await screen.getByRole("button", { name: /Filter by date range:/ }).click();
			await screen.getByRole("button", { name: /August 20.*2026/ }).click();

			expect(onDateFilterChange).toHaveBeenCalledWith({
				field: "createdAt",
				from: "",
				to: "2026-08-20",
			});
		});

		it("uses the active admin locale and direction in the calendar", async () => {
			const previousLocale = i18n.locale;
			i18n.load("ar", {});
			i18n.activate("ar");

			try {
				const screen = await render(
					<ContentList
						{...defaultProps}
						items={[makeItem()]}
						statusFilter="all"
						onStatusFilterChange={vi.fn()}
						dateFilter={{ field: "createdAt", from: "2026-08-18", to: "" }}
						onDateFilterChange={vi.fn()}
					/>,
				);

				await screen.getByRole("button", { name: /Filter by date range:/ }).click();
				await expect.element(screen.getByText("أغسطس 2026")).toBeInTheDocument();
				await expect
					.element(screen.getByRole("button", { name: "اذهب إلى الشهر التالي" }))
					.toBeInTheDocument();
				expect(
					getComputedStyle(screen.getByRole("grid", { name: "أغسطس 2026" }).element()).direction,
				).toBe("rtl");
			} finally {
				i18n.activate(previousLocale);
			}
		});
	});

	describe("delete confirmation", () => {
		it("shows delete confirmation dialog with item title", async () => {
			const onDelete = vi.fn();
			const items = [makeItem({ id: "item_1", data: { title: "Post" } })];
			const screen = await render(
				<ContentList {...defaultProps} items={items} onDelete={onDelete} />,
			);

			await screen.getByRole("button", { name: "Actions for Post" }).click();
			await screen.getByRole("menuitem", { name: "Move to trash" }).click();

			// Dialog should appear with confirmation text
			await expect.element(screen.getByText("Move to Trash?")).toBeInTheDocument();
			await expect.element(screen.getByText(MOVE_TO_TRASH_CONFIRMATION_REGEX)).toBeInTheDocument();
			// Confirm and Cancel buttons should be visible
			await expect
				.element(screen.getByRole("button", { name: "Move to Trash" }))
				.toBeInTheDocument();
			await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
		});

		it("returns focus to the row's menu button when the dialog closes", async () => {
			const items = [makeItem({ id: "item_1", data: { title: "Post" } })];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			const trigger = screen.getByRole("button", { name: "Actions for Post" });

			await trigger.click();
			await screen.getByRole("menuitem", { name: "Move to trash" }).click();
			await expect.element(screen.getByRole("dialog", { name: "Move to Trash?" })).toBeVisible();
			await userEvent.keyboard("{Escape}");

			await expect
				.element(screen.getByRole("dialog", { name: "Move to Trash?" }))
				.not.toBeInTheDocument();
			await expect.element(trigger).toHaveFocus();
		});

		it("moves focus to the next row's menu button when the trashed row leaves with its dialog", async () => {
			function TrashableList() {
				const [items, setItems] = React.useState(
					[1, 2, 3].map((n) => makeItem({ id: `item_${n}`, data: { title: `Post ${n}` } })),
				);
				return (
					<ContentList
						{...defaultProps}
						items={items}
						onDelete={(id) => setItems((current) => current.filter((item) => item.id !== id))}
					/>
				);
			}
			const screen = await render(<TrashableList />);
			const actions = (title: string) =>
				screen.getByRole("button", { name: `Actions for ${title}`, exact: true });
			await userEvent.hover(document.body);
			actions("Post 2").element().focus();
			await userEvent.keyboard("{Enter}");
			await expect.element(screen.getByRole("menuitem").first()).toHaveFocus();
			await userEvent.keyboard("{End}{Enter}");
			const dialog = screen.getByRole("dialog", { name: "Move to Trash?" });
			await expect.element(dialog).toBeVisible();
			dialog.getByRole("button", { name: "Move to Trash" }).element().focus();

			await userEvent.keyboard("{Enter}");

			await expect.element(actions("Post 2")).not.toBeInTheDocument();
			await expect.element(actions("Post 3")).toHaveFocus();
		});

		it("closes the dialog when the user confirms", async () => {
			const onDelete = vi.fn();
			const items = [makeItem({ id: "item_1", data: { title: "Post" } })];
			const screen = await render(
				<ContentList {...defaultProps} items={items} onDelete={onDelete} />,
			);

			await screen.getByRole("button", { name: "Actions for Post" }).click();
			await screen.getByRole("menuitem", { name: "Move to trash" }).click();
			await expect.element(screen.getByRole("dialog", { name: "Move to Trash?" })).toBeVisible();
			// Direct DOM click to bypass Base UI inert overlay
			screen.getByRole("button", { name: "Move to Trash" }).element().click();

			expect(onDelete).toHaveBeenCalledWith("item_1");
			await expect
				.element(screen.getByRole("dialog", { name: "Move to Trash?" }))
				.not.toBeInTheDocument();
		});
	});

	describe("permanent delete", () => {
		it("shows permanent delete dialog with item title", async () => {
			const onPermanentDelete = vi.fn();
			const trashed = [
				makeTrashedItem({
					id: "t1",
					data: { title: "Old Post" },
				}),
			];
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[]}
					trashedItems={trashed}
					onPermanentDelete={onPermanentDelete}
				/>,
			);

			// Switch to trash tab
			await screen.getByText("Trash").click();

			await screen.getByRole("button", { name: "Actions for Old Post" }).click();
			await screen.getByRole("menuitem", { name: "Delete permanently" }).click();

			// Dialog should appear with correct text
			await expect.element(screen.getByText("Delete Permanently?")).toBeInTheDocument();
			await expect
				.element(screen.getByText(PERMANENT_DELETE_CONFIRMATION_REGEX))
				.toBeInTheDocument();
			await expect
				.element(screen.getByRole("button", { name: "Delete Permanently" }))
				.toBeInTheDocument();
		});

		it("closes the dialog when the user confirms", async () => {
			const onPermanentDelete = vi.fn();
			const trashed = [makeTrashedItem({ id: "t1", data: { title: "Old Post" } })];
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[]}
					trashedItems={trashed}
					onPermanentDelete={onPermanentDelete}
				/>,
			);

			await screen.getByText("Trash").click();
			await screen.getByRole("button", { name: "Actions for Old Post" }).click();
			await screen.getByRole("menuitem", { name: "Delete permanently" }).click();
			await expect
				.element(screen.getByRole("dialog", { name: "Delete Permanently?" }))
				.toBeVisible();
			// Direct DOM click to bypass Base UI inert overlay
			screen.getByRole("button", { name: "Delete Permanently" }).element().click();

			expect(onPermanentDelete).toHaveBeenCalledWith("t1");
			await expect
				.element(screen.getByRole("dialog", { name: "Delete Permanently?" }))
				.not.toBeInTheDocument();
		});
	});

	describe("confirmations wait for their request", () => {
		function heldRequest() {
			let finish = () => {};
			const request = vi.fn(
				() =>
					new Promise<void>((resolve) => {
						finish = resolve;
					}),
			);
			return { request, finish: () => finish() };
		}

		it("keeps Move to Trash? open, showing progress, until the request lands", async () => {
			const { request, finish } = heldRequest();
			const items = [makeItem({ id: "item_1", data: { title: "Post" } })];
			const screen = await render(
				<ContentList {...defaultProps} items={items} onDelete={request} />,
			);

			await screen.getByRole("button", { name: "Actions for Post" }).click();
			await screen.getByRole("menuitem", { name: "Move to trash" }).click();
			const dialog = screen.getByRole("dialog", { name: "Move to Trash?" });
			await expect.element(dialog).toBeVisible();
			dialog.getByRole("button", { name: "Move to Trash" }).element().click();

			await expect
				.element(dialog.getByRole("button", { name: "Moving to trash..." }))
				.toBeDisabled();
			await expect.element(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
			finish();
			await expect.element(dialog).not.toBeInTheDocument();
			expect(request).toHaveBeenCalledOnce();
		});

		it("shows a request that throws at once in Move to Trash?, and lets it close", async () => {
			const request = vi.fn(() => {
				throw new Error("Trash is unavailable");
			});
			const items = [makeItem({ id: "item_1", data: { title: "Post" } })];
			const screen = await render(
				<ContentList {...defaultProps} items={items} onDelete={request} />,
			);

			await screen.getByRole("button", { name: "Actions for Post" }).click();
			await screen.getByRole("menuitem", { name: "Move to trash" }).click();
			const dialog = screen.getByRole("dialog", { name: "Move to Trash?" });
			await expect.element(dialog).toBeVisible();
			dialog.getByRole("button", { name: "Move to Trash" }).element().click();

			await expect.element(dialog.getByText("Trash is unavailable")).toBeVisible();
			const cancel = dialog.getByRole("button", { name: "Cancel" });
			await expect.element(cancel).toBeEnabled();
			cancel.element().click();
			await expect.element(dialog).not.toBeInTheDocument();
		});

		it("keeps Delete Permanently? open, showing progress, until the request lands", async () => {
			const { request, finish } = heldRequest();
			const trashed = [makeTrashedItem({ id: "t1", data: { title: "Old Post" } })];
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[]}
					trashedItems={trashed}
					onPermanentDelete={request}
				/>,
			);

			await screen.getByText("Trash").click();
			await screen.getByRole("button", { name: "Actions for Old Post" }).click();
			await screen.getByRole("menuitem", { name: "Delete permanently" }).click();
			const dialog = screen.getByRole("dialog", { name: "Delete Permanently?" });
			await expect.element(dialog).toBeVisible();
			dialog.getByRole("button", { name: "Delete Permanently" }).element().click();

			await expect.element(dialog.getByRole("button", { name: "Deleting..." })).toBeDisabled();
			await expect.element(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
			await userEvent.keyboard("{Escape}");
			await expect.element(dialog).toBeVisible();
			finish();
			await expect.element(dialog).not.toBeInTheDocument();
			expect(request).toHaveBeenCalledOnce();
		});
	});

	describe("restore", () => {
		it("calls onRestore when Restore is chosen from the row menu", async () => {
			const onRestore = vi.fn();
			const trashed = [
				makeTrashedItem({
					id: "t1",
					data: { title: "Restorable" },
				}),
			];
			const screen = await render(
				<ContentList {...defaultProps} items={[]} trashedItems={trashed} onRestore={onRestore} />,
			);

			await screen.getByText("Trash").click();
			await screen.getByRole("button", { name: "Actions for Restorable" }).click();
			await screen.getByRole("menuitem", { name: "Restore" }).click();

			expect(onRestore).toHaveBeenCalledWith("t1");
		});
	});

	describe("duplicate", () => {
		it("calls onDuplicate when Duplicate is chosen from the row menu", async () => {
			const onDuplicate = vi.fn();
			const items = [makeItem({ id: "item_1", data: { title: "Copyable" } })];
			const screen = await render(
				<ContentList {...defaultProps} items={items} onDuplicate={onDuplicate} />,
			);

			await screen.getByRole("button", { name: "Actions for Copyable" }).click();
			await screen.getByRole("menuitem", { name: "Duplicate" }).click();

			expect(onDuplicate).toHaveBeenCalledWith("item_1");
		});
	});

	describe("load more", () => {
		it("shows Load More button when hasMore is true", async () => {
			const onLoadMore = vi.fn();
			const items = [makeItem()];
			const screen = await render(
				<ContentList {...defaultProps} items={items} hasMore={true} onLoadMore={onLoadMore} />,
			);
			await expect.element(screen.getByRole("button", { name: "Load More" })).toBeInTheDocument();
		});

		it("does not show Load More when hasMore is false", async () => {
			const items = [makeItem()];
			const screen = await render(<ContentList {...defaultProps} items={items} hasMore={false} />);
			expect(screen.getByRole("button", { name: "Load More" }).query()).toBeNull();
		});

		it("auto-fetches when user navigates to the last client-side page", async () => {
			const onLoadMore = vi.fn();
			// 21 items = 2 pages of 20; user starts on page 0 (not the last page)
			const items = Array.from({ length: 21 }, (_, i) => makeItem({ id: `item_${i}` }));
			const screen = await render(
				<ContentList {...defaultProps} items={items} hasMore={true} onLoadMore={onLoadMore} />,
			);

			// On mount, page 0 is not the last page — no fetch yet
			expect(onLoadMore).not.toHaveBeenCalled();

			// Navigate to page 2 (the last page)
			await screen.getByRole("button", { name: "Next page" }).click();

			expect(onLoadMore).toHaveBeenCalledOnce();
		});

		it("does not auto-fetch when a search query is active", async () => {
			const onLoadMore = vi.fn();
			// 21 items so pagination exists, but search will collapse to 1 result / 1 page
			const items = [
				...Array.from({ length: 20 }, (_, i) =>
					makeItem({ id: `item_${i}`, data: { title: `Post ${i}` } }),
				),
				makeItem({ id: "unique", data: { title: "Unique Title" } }),
			];
			const screen = await render(
				<ContentList {...defaultProps} items={items} hasMore={true} onLoadMore={onLoadMore} />,
			);

			// No fetch on mount (page 0 is not the last page with 21 items)
			expect(onLoadMore).not.toHaveBeenCalled();

			// Search collapses results to 1 item — totalPages becomes 1, but should NOT fetch
			await screen.getByRole("searchbox").fill("Unique Title");

			expect(onLoadMore).not.toHaveBeenCalled();
		});

		it("shows '+' suffix on item count when hasMore is true and no search is active", async () => {
			const items = Array.from({ length: 21 }, (_, i) => makeItem({ id: `item_${i}` }));
			const screen = await render(<ContentList {...defaultProps} items={items} hasMore={true} />);

			await expect.element(screen.getByText(HAS_MORE_ITEMS_PATTERN)).toBeInTheDocument();
		});

		it("calls onLoadMore when Load More is clicked", async () => {
			const onLoadMore = vi.fn();
			const items = [makeItem()];
			const screen = await render(
				<ContentList {...defaultProps} items={items} hasMore={true} onLoadMore={onLoadMore} />,
			);

			// With 1 item and hasMore=true, the auto-fetch effect fires on mount
			// because page 0 is already the last client-side page.
			// The button click adds a second call on top of that.
			expect(onLoadMore).toHaveBeenCalledOnce();

			await screen.getByRole("button", { name: "Load More" }).click();

			expect(onLoadMore).toHaveBeenCalledTimes(2);
		});
	});

	describe("header", () => {
		it("shows collection label as heading", async () => {
			const screen = await render(<ContentList {...defaultProps} collectionLabel="Articles" />);
			await expect.element(screen.getByRole("heading", { name: "Articles" })).toBeInTheDocument();
		});

		it("shows Add New link", async () => {
			const screen = await render(<ContentList {...defaultProps} />);
			await expect.element(screen.getByText("Add New")).toBeInTheDocument();
		});
	});

	describe("search", () => {
		it("shows search input when items exist", async () => {
			const items = [makeItem({ id: "1", data: { title: "Post" } })];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			await expect
				.element(screen.getByRole("searchbox", { name: "Search posts" }))
				.toBeInTheDocument();
		});

		it("keeps the collection label capitalized for a German admin", async () => {
			const previousLocale = i18n.locale;
			i18n.load("de", {});
			i18n.activate("de");

			try {
				const items = [makeItem({ id: "1", data: { title: "Beitrag" } })];
				const screen = await render(
					<ContentList {...defaultProps} collectionLabel="Beiträge" items={items} />,
				);
				await expect
					.element(screen.getByRole("searchbox"))
					.toHaveAttribute("placeholder", "Search Beiträge...");
			} finally {
				i18n.activate(previousLocale);
			}
		});

		it("hides search input when no items", async () => {
			const screen = await render(<ContentList {...defaultProps} items={[]} />);
			expect(screen.getByRole("searchbox").query()).toBeNull();
		});

		it("filters items by title", async () => {
			const items = [
				makeItem({ id: "1", data: { title: "Alpha post" } }),
				makeItem({ id: "2", data: { title: "Beta post" } }),
				makeItem({ id: "3", data: { title: "Gamma post" } }),
			];
			const screen = await render(<ContentList {...defaultProps} items={items} />);

			await screen.getByRole("searchbox").fill("beta");

			await expect.element(screen.getByText("Beta post")).toBeInTheDocument();
			expect(screen.getByText("Alpha post").query()).toBeNull();
			expect(screen.getByText("Gamma post").query()).toBeNull();
		});

		it("shows no results message when search has no matches", async () => {
			const items = [makeItem({ id: "1", data: { title: "Hello" } })];
			const screen = await render(<ContentList {...defaultProps} items={items} />);

			await screen.getByRole("searchbox").fill("zzzzz");

			await expect.element(screen.getByText(NO_RESULTS_PATTERN)).toBeInTheDocument();
		});

		// #1219: when the caller opts into server-side search it reports the
		// (debounced) query and must NOT also filter the loaded page client-side
		// (the server already returned the matching rows).
		it("reports the query upward and does not client-filter in server mode", async () => {
			const onSearchChange = vi.fn();
			const items = [
				makeItem({ id: "1", data: { title: "Alpha post" } }),
				makeItem({ id: "2", data: { title: "Beta post" } }),
			];
			const screen = await render(
				<ContentList {...defaultProps} items={items} onSearchChange={onSearchChange} />,
			);

			await screen.getByRole("searchbox").fill("beta");

			// Debounced callback fires with the typed term.
			await vi.waitFor(() => {
				expect(onSearchChange).toHaveBeenCalledWith("beta");
			});

			// Server mode shows whatever `items` the caller supplied — it does not
			// hide "Alpha post" by filtering locally.
			await expect.element(screen.getByText("Alpha post")).toBeInTheDocument();
			await expect.element(screen.getByText("Beta post")).toBeInTheDocument();
		});

		// #1219: in server mode a zero-match query empties `items`. The search box
		// must stay mounted so the user can clear the query.
		it("keeps the search input mounted in server mode when there are no items", async () => {
			const onSearchChange = vi.fn();
			const screen = await render(
				<ContentList {...defaultProps} items={[]} onSearchChange={onSearchChange} />,
			);
			await expect
				.element(screen.getByRole("searchbox", { name: "Search posts" }))
				.toBeInTheDocument();
		});

		// #1219: a zero-match server search must not show "Create your first one"
		// (there is content, it just doesn't match), it must report the query.
		it("shows a no-results message, not the empty state, for a zero-match server search", async () => {
			const onSearchChange = vi.fn();
			const screen = await render(
				<ContentList {...defaultProps} items={[]} total={0} onSearchChange={onSearchChange} />,
			);

			await screen.getByRole("searchbox").fill("zzzzz");

			await expect.element(screen.getByText(NO_RESULTS_PATTERN)).toBeInTheDocument();
			expect(screen.getByText("Create your first one").query()).toBeNull();
		});

		// #1219: the match count must come from the server `total`, not the loaded
		// page length, otherwise it undercounts when matches span multiple pages.
		it("counts server-search matches using total, not the loaded page", async () => {
			const onSearchChange = vi.fn();
			const items = Array.from({ length: 20 }, (_, i) =>
				makeItem({ id: `item_${i}`, data: { title: `Post ${i}` } }),
			);
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={items}
					total={143}
					hasMore={true}
					onSearchChange={onSearchChange}
				/>,
			);

			await screen.getByRole("searchbox").fill("post");

			await expect.element(screen.getByText(/143 items matching "post"/)).toBeInTheDocument();
		});
	});

	describe("pagination", () => {
		it("explains the bulk tag limit before opening the dialog", async () => {
			const items = Array.from({ length: 51 }, (_, index) =>
				makeItem({ id: `item_${index}`, data: { title: `Post ${index}` } }),
			);
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={items}
					bulkTagTaxonomies={[{ name: "tag", label: "Tags", labelSingular: "Tag" }]}
				/>,
			);
			for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
				await screen.getByRole("checkbox", { name: "Select all on this page" }).click();
				if (pageIndex < 2) await screen.getByRole("button", { name: "Next page" }).click();
			}
			await expect.element(screen.getByRole("button", { name: "Add tag" })).toBeDisabled();
			await expect
				.element(screen.getByRole("status"))
				.toHaveTextContent("Select up to 50 posts at a time.");
			await screen.getByRole("checkbox", { name: "Select Post 50" }).click();
			await expect.element(screen.getByRole("button", { name: "Add tag" })).toBeEnabled();
		});

		it("shows pagination when items exceed page size", async () => {
			const items = Array.from({ length: 25 }, (_, i) =>
				makeItem({ id: `item_${i}`, data: { title: `Post ${i}` } }),
			);
			const screen = await render(<ContentList {...defaultProps} items={items} />);

			await expect.element(screen.getByText("1 / 2")).toBeInTheDocument();
			await expect.element(screen.getByRole("button", { name: "Next page" })).toBeInTheDocument();
		});

		it("does not show pagination when items fit on one page", async () => {
			const items = [makeItem({ id: "1", data: { title: "Post" } })];
			const screen = await render(<ContentList {...defaultProps} items={items} />);
			expect(screen.getByRole("button", { name: "Next page" }).query()).toBeNull();
		});

		it("navigates between pages", async () => {
			const items = Array.from({ length: 25 }, (_, i) =>
				makeItem({ id: `item_${i}`, data: { title: `Post ${i}` } }),
			);
			const screen = await render(<ContentList {...defaultProps} items={items} />);

			// Page 1 should show Post 0
			await expect.element(screen.getByText("Post 0")).toBeInTheDocument();

			// Go to page 2
			await screen.getByRole("button", { name: "Next page" }).click();

			await expect.element(screen.getByText("2 / 2")).toBeInTheDocument();
			// Post 20 should be on page 2
			await expect.element(screen.getByText("Post 20")).toBeInTheDocument();
			// Post 0 should not be visible
			expect(screen.getByText("Post 0").query()).toBeNull();
		});

		// Regression: before this change `totalPages` was derived only from
		// loaded items, so the denominator grew in increments of 5 (API
		// fetches 100, page size 20 → 5 client pages per fetch). When the
		// parent supplies an authoritative `total`, the denominator must
		// reflect it from the first render.
		it("uses `total` as a stable denominator instead of items.length", async () => {
			// Only the first 20 items have been loaded, but the server knows
			// there are 143 total.
			const items = Array.from({ length: 20 }, (_, i) =>
				makeItem({ id: `item_${i}`, data: { title: `Post ${i}` } }),
			);
			const screen = await render(
				<ContentList {...defaultProps} items={items} total={143} hasMore={true} />,
			);

			// 143 / 20 = 8 pages. The denominator should read 8, not "/5".
			await expect.element(screen.getByText("1 / 8")).toBeInTheDocument();
		});
	});

	describe("legacy selection", () => {
		it("drops a selected row that leaves the loaded list", async () => {
			const first = makeItem({ id: "a", data: { title: "Alpha" } });
			const second = makeItem({ id: "b", data: { title: "Bravo" } });
			const screen = await render(
				<ContentList {...defaultProps} items={[first, second]} onBulkDelete={vi.fn()} />,
			);
			await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
			await screen.getByRole("checkbox", { name: "Select Bravo" }).click();

			await screen.rerender(
				<ContentList {...defaultProps} items={[second]} onBulkDelete={vi.fn()} />,
			);

			await expect.element(screen.getByText("1 selected")).toBeInTheDocument();
		});
	});

	describe("bulk delete", () => {
		it("closes the confirmation dialog when the user confirms", async () => {
			const onBulkDelete = vi.fn((ids: string[]) => Promise.resolve(ids));
			const items = [makeItem({ id: "a", data: { title: "Alpha" } })];
			const screen = await render(
				<ContentList {...defaultProps} items={items} onBulkDelete={onBulkDelete} />,
			);
			await screen.getByRole("checkbox", { name: "Select Alpha" }).click();

			await screen.getByRole("button", { name: "Move to trash", exact: true }).click();
			await expect.element(screen.getByRole("dialog", { name: "Move to Trash?" })).toBeVisible();
			// Direct DOM click to bypass Base UI inert overlay
			screen.getByRole("button", { name: "Move to Trash", exact: true }).element().click();

			expect(onBulkDelete).toHaveBeenCalledWith(["a"]);
			await expect
				.element(screen.getByRole("dialog", { name: "Move to Trash?" }))
				.not.toBeInTheDocument();
			await expect.element(screen.getByText("1 selected")).toBeInTheDocument();
		});

		it("moves the selected entries to trash with Enter", async () => {
			const onBulkDelete = vi.fn((ids: string[]) => Promise.resolve(ids));
			const items = [
				makeItem({ id: "a", data: { title: "Alpha" } }),
				makeItem({ id: "b", data: { title: "Bravo" } }),
			];
			const screen = await render(
				<ContentList {...defaultProps} items={items} onBulkDelete={onBulkDelete} />,
			);
			await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
			await screen.getByRole("checkbox", { name: "Select Bravo" }).click();
			screen.getByRole("button", { name: "Move to trash", exact: true }).element().focus();

			await userEvent.keyboard("{Enter}");
			await expect
				.element(
					screen
						.getByRole("dialog", { name: "Move to Trash?" })
						.getByRole("button", { name: "Move to Trash", exact: true }),
				)
				.toHaveFocus();
			await userEvent.keyboard("{Enter}");

			expect(onBulkDelete).toHaveBeenCalledWith(["a", "b"]);
		});
	});

	describe("bulk publish and set to draft", () => {
		const items = [
			makeItem({ id: "a", data: { title: "Alpha" } }),
			makeItem({ id: "b", data: { title: "Bravo" } }),
		];

		it("publishes the selected entries with Enter", async () => {
			const onBulkPublish = vi.fn((_ids: string[]) => Promise.resolve([]));
			const screen = await render(
				<ContentList {...defaultProps} items={items} onBulkPublish={onBulkPublish} />,
			);
			await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
			await screen.getByRole("checkbox", { name: "Select Bravo" }).click();
			screen.getByRole("button", { name: "Publish", exact: true }).element().focus();

			await userEvent.keyboard("{Enter}");
			const dialog = screen.getByRole("dialog", { name: "Publish 2 items?" });
			await expect
				.element(dialog.getByRole("button", { name: "Publish", exact: true }))
				.toHaveFocus();
			expect(onBulkPublish).not.toHaveBeenCalled();
			await userEvent.keyboard("{Enter}");

			expect(onBulkPublish).toHaveBeenCalledWith(["a", "b"]);
			await expect.element(dialog).not.toBeInTheDocument();
		});

		it("opens bulk Publish on Cancel when a selected entry is scheduled", async () => {
			const onBulkPublish = vi.fn((_ids: string[]) => Promise.resolve([]));
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[
						items[0]!,
						{ ...items[1]!, status: "scheduled", scheduledAt: "2099-01-01T00:00:00Z" },
					]}
					onBulkPublish={onBulkPublish}
				/>,
			);
			await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
			await screen.getByRole("checkbox", { name: "Select Bravo" }).click();
			screen.getByRole("button", { name: "Publish", exact: true }).element().focus();

			await userEvent.keyboard("{Enter}");
			const dialog = screen.getByRole("dialog", { name: "Publish 2 items?" });
			await expect.element(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus();
			await expect
				.element(dialog)
				.toHaveTextContent("This removes their schedules and publishes them immediately.");
			await userEvent.keyboard("{Enter}");

			await expect.element(dialog).not.toBeInTheDocument();
			expect(onBulkPublish).not.toHaveBeenCalled();
		});

		it("opens bulk Set to draft on Cancel when a selected entry is scheduled", async () => {
			const onBulkUnpublish = vi.fn((_ids: string[]) => Promise.resolve([]));
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[
						items[0]!,
						{ ...items[1]!, status: "scheduled", scheduledAt: "2099-01-01T00:00:00Z" },
					]}
					onBulkUnpublish={onBulkUnpublish}
				/>,
			);
			await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
			await screen.getByRole("checkbox", { name: "Select Bravo" }).click();
			screen.getByRole("button", { name: "Set to draft", exact: true }).element().focus();

			await userEvent.keyboard("{Enter}");
			const dialog = screen.getByRole("dialog", { name: "Set 2 items to draft?" });
			await expect.element(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus();
			await expect.element(dialog).toHaveTextContent("This removes their schedules.");
			await userEvent.keyboard("{Enter}");

			await expect.element(dialog).not.toBeInTheDocument();
			expect(onBulkUnpublish).not.toHaveBeenCalled();
		});

		it("sets the selected entries to draft with Enter", async () => {
			const onBulkUnpublish = vi.fn((_ids: string[]) => Promise.resolve([]));
			const screen = await render(
				<ContentList {...defaultProps} items={items} onBulkUnpublish={onBulkUnpublish} />,
			);
			await screen.getByRole("checkbox", { name: "Select Alpha" }).click();
			screen.getByRole("button", { name: "Set to draft", exact: true }).element().focus();

			await userEvent.keyboard("{Enter}");
			const dialog = screen.getByRole("dialog", { name: "Set 1 item to draft?" });
			await expect
				.element(dialog.getByRole("button", { name: "Set to draft", exact: true }))
				.toHaveFocus();
			expect(onBulkUnpublish).not.toHaveBeenCalled();
			await userEvent.keyboard("{Enter}");

			expect(onBulkUnpublish).toHaveBeenCalledWith(["a"]);
			await expect.element(dialog).not.toBeInTheDocument();
		});
	});

	describe("numbered pages", () => {
		function makePagination(overrides: Partial<ListPagination> = {}): ListPagination {
			return {
				page: 1,
				perPage: 20,
				totalCount: 143,
				isPending: false,
				onPageChange: vi.fn(),
				onPageSizeChange: vi.fn(),
				...overrides,
			};
		}

		function makePosts(from: number, count: number) {
			return Array.from({ length: count }, (_, index) =>
				makeItem({ id: `post_${from + index}`, data: { title: `Post ${from + index}` } }),
			);
		}

		it("renders the whole server page with the media footer", async () => {
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={makePosts(1, 50)}
					pagination={makePagination({ perPage: 50 })}
					hasMore
					onLoadMore={vi.fn()}
				/>,
			);

			await expect.element(screen.getByText("Showing 1-50 of 143")).toBeInTheDocument();
			await expect.element(screen.getByText("Post 50")).toBeInTheDocument();
			await expect
				.element(screen.getByRole("navigation", { name: "Posts pagination" }))
				.toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Load More" }).query()).toBeNull();
		});

		it("shows the loading row, not the empty state, while an empty page loads", async () => {
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[]}
					pagination={makePagination({ totalCount: 0, isPending: true })}
				/>,
			);

			await expect.element(screen.getByText("Loading...")).toBeInTheDocument();
			expect(screen.getByText(NO_POSTS_YET_REGEX).query()).toBeNull();
			expect(screen.getByRole("navigation", { name: "Posts pagination" }).query()).toBeNull();
		});

		it("keeps the sort headers usable but locks the rows while a page loads", async () => {
			const posts = makePosts(1, 2);
			const props = {
				...defaultProps,
				items: posts,
				sort: { field: "updatedAt", direction: "desc" } as const,
				onSortChange: vi.fn(),
				onBulkDelete: vi.fn(),
			};
			const screen = await render(<ContentList {...props} pagination={makePagination()} />);
			const sortByTitle = screen.getByRole("button", { name: "Title" });
			sortByTitle.element().focus();

			await screen.rerender(
				<ContentList {...props} pagination={makePagination({ isPending: true })} />,
			);
			// The browser moves focus out of an inert subtree on its next rendering update.
			await new Promise(requestAnimationFrame);
			await new Promise(requestAnimationFrame);

			expect(document.activeElement).toBe(sortByTitle.element());
			const rowCheckbox = screen.getByRole("checkbox", { name: "Select Post 1" }).element();
			rowCheckbox.focus();
			expect(document.activeElement).not.toBe(rowCheckbox);
		});

		it("keeps selections from other pages for bulk actions", async () => {
			const onBulkPublish = vi.fn().mockResolvedValue([]);
			const props = { ...defaultProps, onBulkPublish };
			const screen = await render(
				<ContentList {...props} items={makePosts(1, 20)} pagination={makePagination()} />,
			);
			await screen.getByRole("checkbox", { name: "Select Post 3" }).click();

			await screen.rerender(
				<ContentList
					{...props}
					items={makePosts(21, 20)}
					pagination={makePagination({ page: 2 })}
				/>,
			);
			await screen.getByRole("checkbox", { name: "Select Post 22" }).click();
			await screen.getByRole("button", { name: "Publish", exact: true }).click();
			const confirm = screen
				.getByRole("dialog", { name: "Publish 2 items?" })
				.getByRole("button", { name: "Publish", exact: true });
			await expect.element(confirm).toBeVisible();
			confirm.element().click();

			expect(onBulkPublish).toHaveBeenCalledWith(["post_3", "post_22"]);
		});

		it.each([
			["the status filter", { statusFilter: "draft" as const }],
			["the collection", { collection: "pages", collectionLabel: "Pages" }],
		])("clears selections when %s changes", async (_change, changedProps) => {
			const props = {
				...defaultProps,
				items: makePosts(1, 2),
				onBulkDelete: vi.fn(),
				onStatusFilterChange: vi.fn(),
				pagination: makePagination(),
			};
			const screen = await render(<ContentList {...props} />);
			await screen.getByRole("checkbox", { name: "Select Post 1" }).click();
			await expect.element(screen.getByText("1 selected")).toBeInTheDocument();

			await screen.rerender(<ContentList {...props} {...changedProps} />);

			await expect.element(screen.getByText("1 selected")).not.toBeInTheDocument();
		});

		it("lists rows selected on another page in the bulk-tag dialog", async () => {
			const props = {
				...defaultProps,
				bulkTagTaxonomies: [{ name: "tag", label: "Tags", labelSingular: "Tag" }],
			};
			const screen = await render(
				<ContentList {...props} items={makePosts(1, 20)} pagination={makePagination()} />,
			);
			await screen.getByRole("checkbox", { name: "Select Post 3" }).click();
			await screen.rerender(
				<ContentList
					{...props}
					items={makePosts(21, 20)}
					pagination={makePagination({ page: 2 })}
				/>,
			);

			await screen.getByRole("button", { name: "Add tag" }).click();

			await expect
				.element(screen.getByRole("dialog").getByText("Post 3", { exact: true }))
				.toBeInTheDocument();
		});

		it("pages the trash with its own footer", async () => {
			const trashedItems = Array.from({ length: 20 }, (_, index) =>
				makeTrashedItem({ id: `trashed_${index}`, data: { title: `Old ${index}` } }),
			);
			const screen = await render(
				<ContentList
					{...defaultProps}
					trashedItems={trashedItems}
					trashedCount={25}
					trashPagination={makePagination({ totalCount: 25 })}
					hasMoreTrashed
					onLoadMoreTrashed={vi.fn()}
				/>,
			);

			await screen.getByRole("tab", { name: /Trash/ }).click();

			await expect.element(screen.getByText("Showing 1-20 of 25")).toBeInTheDocument();
			await expect
				.element(screen.getByRole("navigation", { name: "Trash pagination" }))
				.toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Load More" }).query()).toBeNull();
		});
	});

	describe("date column sources", () => {
		it.each([
			["publishedAt", "3/14/2015"],
			["createdAt", "1/1/2020"],
			["updatedAt", "9/1/2026"],
			["event_date", "7/4/2018"],
		])("displays and sorts by %s", async (dateField, expectedDate) => {
			const onSortChange = vi.fn();
			const screen = await render(
				<ContentList
					{...defaultProps}
					dateField={dateField}
					items={[
						makeItem({
							data: {
								title: "Archive article",
								event_date: "2018-07-04",
								publishedAt: "1999-01-01",
							},
							publishedAt: "2015-03-15 02:00:00",
							createdAt: "2020-01-01 12:00:00",
							updatedAt: "2026-09-01 12:00:00",
						}),
					]}
					sort={{ field: dateField, direction: "desc" }}
					onSortChange={onSortChange}
				/>,
			);
			await expect.element(firstRowCell("Date")).toHaveTextContent(expectedDate);
			await expect
				.element(screen.getByRole("columnheader", { name: "Date", exact: true }))
				.toHaveAttribute("aria-sort", "descending");
			await screen.getByRole("button", { name: "Date", exact: true }).click();
			expect(onSortChange).toHaveBeenCalledWith({ field: dateField, direction: "asc" });
		});

		it.each([undefined, "publishedAt", "event_date"])(
			"falls back to last updated for a missing %s date",
			async (dateField) => {
				await render(
					<ContentList
						{...defaultProps}
						dateField={dateField}
						items={[makeItem({ updatedAt: "2026-09-01 12:00:00" })]}
					/>,
				);
				await expect.element(firstRowCell("Date")).toHaveTextContent("9/1/2026");
			},
		);
	});

	it.each(["publishedAt", "event_date"])("falls back for an invalid %s date", async (dateField) => {
		await render(
			<ContentList
				{...defaultProps}
				dateField={dateField}
				items={[
					makeItem({
						publishedAt: "not-a-date",
						data: { title: "Post", event_date: "not-a-date" },
						updatedAt: "2026-09-01 12:00:00",
					}),
				]}
			/>,
		);
		await expect.element(firstRowCell("Date")).toHaveTextContent("9/1/2026");
	});

	describe("sortable headers", () => {
		it("calls onSortChange when a header is clicked", async () => {
			const onSortChange = vi.fn();
			const items = [makeItem({ id: "1", data: { title: "Post" } })];
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={items}
					sort={{ field: "updatedAt", direction: "desc" }}
					onSortChange={onSortChange}
				/>,
			);

			await screen.getByRole("button", { name: "Title" }).click();

			expect(onSortChange).toHaveBeenCalledWith({ field: "title", direction: "desc" });
		});

		it("toggles direction when clicking the active column", async () => {
			const onSortChange = vi.fn();
			const items = [makeItem({ id: "1", data: { title: "Post" } })];
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={items}
					sort={{ field: "title", direction: "desc" }}
					onSortChange={onSortChange}
				/>,
			);

			await screen.getByRole("button", { name: "Title", exact: true }).click();

			expect(onSortChange).toHaveBeenCalledWith({ field: "title", direction: "asc" });
		});

		it("exposes sort state via aria-sort on the active header", async () => {
			const items = [makeItem({ id: "1", data: { title: "Post" } })];
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={items}
					sort={{ field: "title", direction: "asc" }}
					onSortChange={vi.fn()}
				/>,
			);

			const titleHeader = screen.getByRole("columnheader", { name: "Title", exact: true });
			const statusHeader = screen.getByRole("columnheader", { name: "Status", exact: true });
			await expect.element(titleHeader).toHaveAttribute("aria-sort", "ascending");
			// Inactive columns explicitly advertise "none" so the header still
			// announces as sortable.
			await expect.element(statusHeader).toHaveAttribute("aria-sort", "none");
		});

		it("falls back to static headers when onSortChange is not provided", async () => {
			const items = [makeItem({ id: "1", data: { title: "Post" } })];
			const screen = await render(<ContentList {...defaultProps} items={items} />);

			// The header must not render as a button — it's just a label.
			expect(screen.getByRole("button", { name: "Title" }).query()).toBeNull();
		});

		it("keeps configured custom columns display-only", async () => {
			const screen = await render(
				<ContentList
					{...defaultProps}
					items={[makeItem({ data: { title: "Post", priority: "urgent" } })]}
					listColumns={[{ slug: "priority", label: "Priority", kind: "string" }]}
					sort={{ field: "title", direction: "asc" }}
					onSortChange={vi.fn()}
				/>,
			);

			await expect
				.element(screen.getByRole("columnheader", { name: "Priority" }))
				.toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Priority" }).query()).toBeNull();
		});
	});

	describe("trusted plugin columns", () => {
		function listWithColumns(
			columns: readonly ContentListColumnExtension[],
			props: Partial<React.ComponentProps<typeof ContentList>> = {},
		) {
			const pluginAdmins: PluginAdmins = {
				"editorial-workflow": { contentListColumns: columns },
			};
			return (
				<PluginAdminProvider pluginAdmins={pluginAdmins}>
					<ContentList
						{...defaultProps}
						items={[makeItem({ data: { title: "Plugin Post", reviewStatus: "Needs review" } })]}
						pluginStates={{ "editorial-workflow": { enabled: true } }}
						{...props}
					/>
				</PluginAdminProvider>
			);
		}

		function renderWithColumns(
			columns: readonly ContentListColumnExtension[],
			props: Partial<React.ComponentProps<typeof ContentList>> = {},
		) {
			return render(listWithColumns(columns, props));
		}

		it("renders contributed headers and cells inside the host table", async () => {
			function ReviewStatusCell({ item }: { item: ContentItem }) {
				return <span>{String(item.data.reviewStatus)}</span>;
			}

			const screen = await renderWithColumns([
				{
					id: "review-status",
					label: "Review status",
					cell: ReviewStatusCell,
				},
			]);

			await expect
				.element(screen.getByRole("columnheader", { name: "Review status" }))
				.toBeVisible();
			await expect.element(screen.getByText("Needs review")).toBeVisible();
			await expect.element(screen.getByText("Plugin Post")).toBeVisible();
		});

		it("renders an untranslated label without invoking Lingui's compiler", async () => {
			const localI18n = setupI18n({ locale: "en", messages: { en: enMessages } });
			localI18n.setMessagesCompiler(undefined as never);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				const screen = await render(
					listWithColumns([{ id: "review-status", label: "Review status", cell: () => null }]),
					{
						wrapper: ({ children }) => <I18nProvider i18n={localI18n}>{children}</I18nProvider>,
					},
				);

				await expect
					.element(screen.getByRole("columnheader", { name: "Review status" }))
					.toBeVisible();
				expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("Review status"));
			} finally {
				warn.mockRestore();
			}
		});

		it("translates a contributed label found in the active catalog", async () => {
			const localI18n = setupI18n({
				locale: "en",
				messages: { en: { ...enMessages, "Review status": ["Prüfstatus"] } },
			});
			localI18n.setMessagesCompiler(undefined as never);
			const screen = await render(
				listWithColumns([{ id: "review-status", label: "Review status", cell: () => null }]),
				{
					wrapper: ({ children }) => <I18nProvider i18n={localI18n}>{children}</I18nProvider>,
				},
			);

			await expect.element(screen.getByRole("columnheader", { name: "Prüfstatus" })).toBeVisible();
		});

		it("updates contributed header labels when the shared catalog changes", async () => {
			const previousLocale = i18n.locale;
			const translatedLabel = "حالة المراجعة";

			try {
				const screen = await renderWithColumns([
					{ id: "review-status", label: "Review status", cell: () => null },
				]);
				await expect
					.element(screen.getByRole("columnheader", { name: "Review status" }))
					.toBeVisible();

				i18n.load("ar", { "Review status": translatedLabel });
				i18n.activate("ar");

				await expect
					.element(screen.getByRole("columnheader", { name: translatedLabel }))
					.toBeVisible();
				await expect.element(screen.getByText(translatedLabel)).toBeVisible();
			} finally {
				i18n.activate(previousLocale);
			}
		});

		it("localizes a contributed header's render fallback", async () => {
			const previousLocale = i18n.locale;
			const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
			const translatedLabel = "حالة المراجعة";
			i18n.load("ar", { "Review status": translatedLabel });
			i18n.activate("ar");

			function BrokenHeader(): React.ReactNode {
				throw new Error("render failed");
			}

			try {
				const screen = await renderWithColumns([
					{
						id: "review-status",
						label: "Review status",
						header: BrokenHeader,
						cell: () => null,
					},
				]);

				await expect.element(screen.getByText(translatedLabel)).toBeVisible();
			} finally {
				i18n.activate(previousLocale);
				error.mockRestore();
			}
		});

		it("passes the current visible page to contributed cells", async () => {
			const pages: string[][] = [];
			const items = Array.from({ length: 21 }, (_, index) =>
				makeItem({
					id: `item-${index}`,
					data: { title: `Post ${index + 1}` },
				}),
			);
			function PageCell({ item, visibleItems }: ContentListColumnCellContext) {
				if (item.id === "item-0" || item.id === "item-20") {
					pages.push(visibleItems.map((visibleItem) => visibleItem.id));
				}
				return null;
			}

			const screen = await renderWithColumns(
				[{ id: "page", label: "Page context", cell: PageCell }],
				{ items },
			);

			expect(pages).toContainEqual(items.slice(0, 20).map((item) => item.id));
			await screen.getByRole("button", { name: "Next page" }).click();
			await expect.element(screen.getByText("Post 21")).toBeVisible();
			expect(pages).toContainEqual(["item-20"]);
		});

		it("preserves contributed cell state when an existing row updates", async () => {
			let mounts = 0;
			function StatefulCell({ item }: ContentListColumnCellContext) {
				const [mount] = React.useState(() => ++mounts);
				return (
					<span>
						{String(item.data.title)}:mount-{mount}
					</span>
				);
			}
			const columns = [{ id: "stateful", label: "Stateful", cell: StatefulCell }] as const;
			const screen = await renderWithColumns(columns, {
				items: [
					makeItem({
						id: "item-1",
						updatedAt: "2025-01-02T00:00:00Z",
						data: { title: "Before update" },
					}),
				],
			});

			await expect.element(screen.getByText("Before update:mount-1")).toBeVisible();
			await screen.rerender(
				listWithColumns(columns, {
					items: [
						makeItem({
							id: "item-1",
							updatedAt: "2025-01-03T00:00:00Z",
							data: { title: "After update" },
						}),
					],
				}),
			);

			await expect.element(screen.getByText("After update:mount-1")).toBeVisible();
			expect(mounts).toBe(1);
		});

		it("retries a failed cell when an existing row updates", async () => {
			const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
			let shouldThrow = true;
			function FlakyCell({ item }: ContentListColumnCellContext) {
				if (shouldThrow) throw new Error("render failed");
				return <span data-testid="flaky-cell">{String(item.data.title)}</span>;
			}
			const columns = [{ id: "flaky", label: "Flaky", cell: FlakyCell }] as const;
			const screen = await renderWithColumns(columns, {
				items: [
					makeItem({
						id: "item-1",
						updatedAt: "2025-01-02T00:00:00Z",
						data: { title: "Before update" },
					}),
				],
			});

			await expect.element(screen.getByText("Plugin column unavailable")).toBeInTheDocument();
			shouldThrow = false;
			await screen.rerender(
				listWithColumns(columns, {
					items: [
						makeItem({
							id: "item-1",
							updatedAt: "2025-01-03T00:00:00Z",
							data: { title: "After update" },
						}),
					],
				}),
			);

			await expect.element(screen.getByTestId("flaky-cell")).toHaveTextContent("After update");
			error.mockRestore();
		});

		it("keeps configured and plugin columns aligned in rows and empty states", async () => {
			function ReviewStatusCell({ item }: { item: ContentItem }) {
				return <span>{String(item.data.reviewStatus)}</span>;
			}
			const columns = [
				{
					id: "review-status",
					label: "Review status",
					cell: ReviewStatusCell,
				},
			] as const;
			const listColumns = [{ slug: "ticket_number", label: "Ticket", kind: "string" }];
			const screen = await renderWithColumns(columns, {
				items: [
					makeItem({
						data: {
							title: "Plugin Post",
							ticket_number: "SUP-1042",
							reviewStatus: "Needs review",
						},
					}),
				],
				listColumns,
			});

			await expect.element(screen.getByRole("columnheader", { name: "Ticket" })).toBeVisible();
			await expect
				.element(screen.getByRole("columnheader", { name: "Review status" }))
				.toBeVisible();
			await expect.element(screen.getByText("SUP-1042")).toBeVisible();
			await expect.element(screen.getByText("Needs review")).toBeVisible();

			await screen.rerender(listWithColumns(columns, { items: [], isLoading: true, listColumns }));
			await expect
				.element(screen.getByRole("cell", { name: "Loading..." }))
				.toHaveAttribute("colspan", "6");
		});

		it("isolates broken headers and cells while healthy columns and core rows remain", async () => {
			const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
			function Broken(): React.ReactNode {
				throw new Error("render failed");
			}
			function HealthyCell() {
				return <span>Healthy value</span>;
			}

			const screen = await renderWithColumns([
				{ id: "broken", label: "Broken fallback", header: Broken, cell: Broken },
				{ id: "healthy", label: "Healthy", cell: HealthyCell },
			]);

			await expect.element(screen.getByText("Broken fallback")).toBeVisible();
			const unavailableCell = screen.getByRole("cell", {
				name: "Plugin column unavailable",
			});
			await expect.element(unavailableCell).toHaveTextContent("-");
			const visualFallback = unavailableCell.element().querySelector('[aria-hidden="true"]');
			expect(visualFallback).toHaveTextContent("-");
			await expect.element(screen.getByText("Healthy value")).toBeVisible();
			await expect.element(screen.getByText("Plugin Post")).toBeVisible();
			expect(error).toHaveBeenCalled();
			error.mockRestore();
		});

		it("retries a failed cell when the row locale changes", async () => {
			const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
			let shouldThrow = true;
			function LocaleCell({ item }: { item: ContentItem }) {
				if (shouldThrow) throw new Error("render failed");
				return <span>{item.locale}</span>;
			}
			const columns = [{ id: "locale", label: "Locale", cell: LocaleCell }] as const;
			const screen = await renderWithColumns(columns, {
				items: [makeItem({ locale: "en" })],
			});

			await expect.element(screen.getByText("Plugin column unavailable")).toBeInTheDocument();
			shouldThrow = false;
			await screen.rerender(listWithColumns(columns, { items: [makeItem({ locale: "fr" })] }));

			await expect.element(screen.getByText("fr")).toBeVisible();
			error.mockRestore();
		});

		it("extends loading and empty-state colspans", async () => {
			function Cell(): React.ReactNode {
				return null;
			}
			const screen = await renderWithColumns(
				[{ id: "review-status", label: "Review status", cell: Cell }],
				{
					items: [],
					isLoading: true,
				},
			);

			await expect
				.element(screen.getByRole("cell", { name: "Loading..." }))
				.toHaveAttribute("colspan", "5");
		});

		it("does not render contributed columns in Trash", async () => {
			function Cell() {
				return <span>Plugin value</span>;
			}
			const screen = await renderWithColumns(
				[{ id: "review-status", label: "Review status", cell: Cell }],
				{
					trashedItems: [makeTrashedItem({ data: { title: "Deleted" } })],
				},
			);

			await screen.getByText("Trash").click();
			await expect
				.element(firstRowCell("Title").getByText("Deleted", { exact: true }))
				.toBeVisible();
			expect(screen.getByRole("columnheader", { name: "Review status" }).query()).toBeNull();
			expect(screen.getByText("Plugin value").query()).toBeNull();
		});
	});
});
