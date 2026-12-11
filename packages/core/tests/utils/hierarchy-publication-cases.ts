import type { Kysely } from "kysely";
import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleContentList, handleContentPublish } from "../../src/api/handlers/content.js";
import { handleContentUnpublish, handleContentDelete } from "../../src/api/handlers/content.js";
import { handleSchemaCollectionUpdate } from "../../src/api/handlers/schema.js";
import { encodeRev } from "../../src/api/rev.js";
import { contentListQuery } from "../../src/api/schemas/content.js";
import { ContentRepository } from "../../src/database/repositories/content.js";
import { RelationRepository } from "../../src/database/repositories/relation.js";
import type { ContentItem } from "../../src/database/repositories/types.js";
import type { Database } from "../../src/database/types.js";
import { setI18nConfig } from "../../src/i18n/config.js";
import { interpolateUrlPattern } from "../../src/i18n/resolve.js";
import { emdashLoader } from "../../src/loader.js";
import { runWithContext } from "../../src/request-context.js";
import { setRoomNotifier } from "../../src/rooms/notifications.js";
import { SchemaRegistry } from "../../src/schema/registry.js";
import { compileUrlPattern } from "../../src/schema/url-pattern.js";
import { createTestRuntime } from "./mcp-runtime.js";
import { RecordingNotifier } from "./room-notifier.js";

export function hierarchyPublicationCases(
	setup: () => Promise<Kysely<Database>>,
	teardown: (db: Kysely<Database>) => Promise<void>,
) {
	let db: Kysely<Database>;
	let repo: ContentRepository;
	let relations: RelationRepository;
	let parent: ContentItem;
	let child: ContentItem;

	beforeEach(async () => {
		db = await setup();
		setI18nConfig(null);
		const registry = new SchemaRegistry(db);
		await registry.createCollection({
			slug: "docs",
			label: "Docs",
			supports: ["revisions"],
			urlPattern: "/docs/{path}",
			hierarchyRelation: "tree",
		});
		await registry.createField("docs", { slug: "title", label: "Title", type: "string" });
		relations = new RelationRepository(db);
		await relations.create({
			slug: "tree",
			parentCollection: "docs",
			childCollection: "docs",
			parentLabel: "Parent",
			childLabel: "Children",
			maxParentsPerChild: 1,
		});
		await registry.createField("docs", {
			slug: "children",
			label: "Children",
			type: "reference",
			validation: { relation: "tree", relationSide: "parent", targetCollection: "docs" },
		});
		await registry.createField("docs", {
			slug: "parent",
			label: "Parent",
			type: "reference",
			validation: { relation: "tree", relationSide: "child", targetCollection: "docs" },
		});
		repo = new ContentRepository(db);
		parent = await repo.create({
			type: "docs",
			slug: "product",
			status: "published",
			data: { title: "Product" },
		});
		child = await repo.create({
			type: "docs",
			slug: "product/getting-started",
			status: "published",
			data: { title: "Getting started" },
		});
		await relations.setChildren("tree", parent.translationGroup!, [child.translationGroup!]);
	});
	afterEach(async () => {
		await teardown(db);
	});

	describe("hierarchical publication", () => {
		it("reads the saved visible parent before and after a move back", async () => {
			const other = await repo.create({
				type: "docs",
				slug: "other",
				status: "published",
				data: { title: "Other" },
			});
			const read = (id: string) => repo.findHierarchyOwner("docs", id, { status: "published" });
			expect(await read(parent.id)).toEqual({ parentGroups: [] });
			expect(await read("missing")).toBeNull();
			const runtime = createTestRuntime(db);
			let previous = parent;
			for (const target of [other, parent]) {
				expect(
					await runtime.handleContentUpdate("docs", child.id, {
						data: {},
						references: { parent: [target.id] },
					}),
				).toMatchObject({ success: true });
				expect(await read(child.id)).toEqual({ parentGroups: [previous.translationGroup] });
				expect(await runtime.handleContentPublish("docs", child.id)).toMatchObject({
					success: true,
				});
				expect(await read(child.id)).toEqual({ parentGroups: [target.translationGroup] });
				previous = target;
			}
			await repo.update("docs", parent.id, { status: "draft" });
			expect(await read(child.id)).toEqual({ parentGroups: [] });
			expect(await read(parent.id)).toBeNull();
		});
		it("preserves a custom hierarchy_has_children field alongside the computed expand flag", async () => {
			await new SchemaRegistry(db).createField("docs", {
				slug: "hierarchy_has_children",
				label: "Review status",
				type: "string",
			});
			await repo.update("docs", parent.id, { data: { hierarchy_has_children: "Approved" } });
			await repo.update("docs", child.id, { data: { hierarchy_has_children: "Needs review" } });

			const list = (hierarchyParent?: string) =>
				handleContentList(db, "docs", {
					hierarchyParent,
					hierarchyRoot: hierarchyParent === undefined,
				});
			expect(await list()).toMatchObject({
				success: true,
				data: {
					items: [
						{ id: parent.id, hasChildren: true, data: { hierarchy_has_children: "Approved" } },
					],
				},
			});
			expect(await list(parent.id)).toMatchObject({
				success: true,
				data: {
					items: [
						{ id: child.id, hasChildren: false, data: { hierarchy_has_children: "Needs review" } },
					],
				},
			});
		});

		it("lists top-level Docs separately from children of a Doc with the literal ID root", async () => {
			const products = await repo.create({
				id: "root",
				type: "docs",
				slug: "products",
				data: { title: "Products" },
			});
			const camera = await repo.create({ type: "docs", slug: "camera", data: { title: "Camera" } });
			await relations.setChildren("tree", products.translationGroup!, [
				camera.translationGroup!,
				parent.translationGroup!,
			]);
			const list = (query: Record<string, string>) =>
				handleContentList(db, "docs", contentListQuery.parse(query));
			expect(await list({ hierarchyRoot: "true" })).toMatchObject({
				success: true,
				data: { total: 1, items: [{ id: "root", hasChildren: true }] },
			});
			const first = await list({ hierarchyParent: "root", limit: "1" });
			expect(first).toMatchObject({
				success: true,
				data: { total: 2, items: [{ id: camera.id }] },
			});
			if (!first.success || !first.data.nextCursor) throw new Error("Missing child cursor");
			expect(
				await list({ hierarchyParent: "root", limit: "1", cursor: first.data.nextCursor }),
			).toMatchObject({ success: true, data: { items: [{ id: parent.id }] } });
			expect(await list({ hierarchyRoot: "false", page: "1" })).toMatchObject({
				success: true,
				data: { total: 4 },
			});
			expect(await list({ hierarchyRoot: "true", hierarchyParent: "root" })).toMatchObject({
				success: false,
				error: { code: "VALIDATION_ERROR" },
			});
		});

		it("pages roots independently from children and follows the authorized, saved sibling order", async () => {
			const draft = await repo.create({
				type: "docs",
				slug: "setup",
				status: "draft",
				data: { title: "Getting started" },
			});
			await relations.setChildren("tree", parent.translationGroup!, [
				draft.translationGroup!,
				child.translationGroup!,
			]);
			const list = (hierarchyParent?: string, status?: string, page = 1) =>
				handleContentList(db, "docs", {
					hierarchyParent,
					hierarchyRoot: hierarchyParent === undefined,
					page,
					limit: 1,
					status,
				});
			expect(await list()).toMatchObject({
				success: true,
				data: { total: 1, items: [{ id: parent.id, hasChildren: true }] },
			});
			expect(await list(parent.id)).toMatchObject({
				success: true,
				data: { total: 2, items: [{ id: draft.id, hasChildren: false }] },
			});
			expect(await list(parent.id, undefined, 2)).toMatchObject({
				success: true,
				data: { total: 2, items: [{ id: child.id }] },
			});
			expect(await list(parent.id, "published")).toMatchObject({
				success: true,
				data: { total: 1, items: [{ id: child.id }] },
			});
			await relations.setChildren("tree", parent.translationGroup!, [draft.translationGroup!]);
			expect(await list(parent.id, "published")).toMatchObject({
				success: true,
				data: { total: 0, items: [] },
			});
			const rootIds = [parent.id, child.id].toSorted();
			for (const [index, id] of rootIds.entries()) {
				expect(await list(undefined, "published", index + 1)).toMatchObject({
					success: true,
					data: { total: 2, items: [{ id, hasChildren: false }] },
				});
			}
		});
		it("matches the ordinary list's locale aliases for roots, children and expand arrows", async () => {
			// Older sites can have rows stamped with the Astro code instead of its configured path.
			await sql`UPDATE ec_docs SET locale = 'en-US' WHERE id IN (${parent.id}, ${child.id})`.execute(
				db,
			);
			const spanish = await repo.create({
				type: "docs",
				locale: "es",
				slug: "guia",
				status: "published",
				data: { title: "Guía" },
			});
			await relations.setChildren("tree", child.translationGroup!, [spanish.translationGroup!]);
			setI18nConfig({
				defaultLocale: "en",
				locales: ["en", "es"],
				localeAliases: { "en-US": "en" },
			});
			try {
				for (const locale of ["en", "en-US"]) {
					const flat = await handleContentList(db, "docs", { locale, page: 1 });
					if (!flat.success) throw new Error(flat.error.message);
					expect(flat.data.items.map((item) => item.id).toSorted()).toEqual(
						[parent.id, child.id].toSorted(),
					);
					const list = (hierarchyParent?: string) =>
						handleContentList(db, "docs", {
							locale,
							hierarchyParent,
							hierarchyRoot: hierarchyParent === undefined,
							page: 1,
						});
					expect(await list()).toMatchObject({
						success: true,
						data: { total: 1, items: [{ id: parent.id, hasChildren: true }] },
					});
					expect(await list(parent.id)).toMatchObject({
						success: true,
						data: { total: 1, items: [{ id: child.id, hasChildren: false }] },
					});
					expect(await list(child.id)).toMatchObject({
						success: true,
						data: { total: 0, items: [] },
					});
				}
				expect(
					await handleContentList(db, "docs", { locale: "es", hierarchyRoot: true, page: 1 }),
				).toMatchObject({
					success: true,
					data: { total: 1, items: [{ id: spanish.id, hasChildren: false }] },
				});
			} finally {
				setI18nConfig(null);
			}
		});

		it("continues from a child's current saved position after siblings are inserted or removed", async () => {
			const add = (slug: string) =>
				repo.create({ type: "docs", slug, status: "published", data: { title: slug } });
			const before = await add("before");
			const after = await add("after");
			const inserted = await add("inserted");
			const save = (docs: ContentItem[]) =>
				relations.setChildren(
					"tree",
					parent.translationGroup!,
					docs.map((doc) => doc.translationGroup!),
				);
			const list = (cursor?: string) =>
				handleContentList(db, "docs", { hierarchyParent: parent.id, limit: 2, cursor });
			await save([before, child, after]);
			const first = await list();
			expect(first).toMatchObject({
				success: true,
				data: { items: [{ id: before.id }, { id: child.id }], total: 3 },
			});
			if (!first.success || !first.data.nextCursor) throw new Error("Missing child cursor");
			const cursor = first.data.nextCursor;
			await save([inserted, before, child, after]);
			expect(await list(cursor)).toMatchObject({
				success: true,
				data: { items: [{ id: after.id }], nextCursor: undefined },
			});
			await save([child, after]);
			expect(await list(cursor)).toMatchObject({
				success: true,
				data: { items: [{ id: after.id }] },
			});
			await save([after]);
			expect(await list(cursor)).toMatchObject({
				success: false,
				error: { code: "INVALID_CURSOR" },
			});
		});

		it("rejects a moved page boundary and returns all 120 children on a fresh read", async () => {
			const children = [child];
			for (let i = 1; i < 120; i++) {
				children.push(await repo.create({ type: "docs", slug: "guide-" + i, data: {} }));
			}
			const groups = children.map((doc) => doc.translationGroup!);
			const save = (order: string[]) =>
				relations.setChildren("tree", parent.translationGroup!, order);
			const list = (cursor?: string) =>
				handleContentList(db, "docs", { hierarchyParent: parent.id, limit: 100, cursor });
			await save(groups);
			const first = await list();
			if (!first.success || !first.data.nextCursor) throw new Error("Missing first page");
			expect(first.data.items.map((doc) => doc.translationGroup)).toEqual(groups.slice(0, 100));

			for (const newIndex of [110, 119]) {
				const reordered = groups.filter((_, i) => i !== 99);
				reordered.splice(newIndex, 0, groups[99]!);
				await save(reordered);
				expect(await list(first.data.nextCursor)).toMatchObject({
					success: false,
					error: { code: "INVALID_CURSOR" },
				});
				const fresh = await list();
				if (!fresh.success || !fresh.data.nextCursor) throw new Error("Missing refreshed page");
				const tail = await list(fresh.data.nextCursor);
				if (!tail.success) throw new Error("Could not load remaining children");
				expect(
					[...fresh.data.items, ...tail.data.items].map((doc) => doc.translationGroup),
				).toEqual(reordered);
			}
		});

		it("rejects the third-page cursor after deleting Doc 200 of 201", async () => {
			const docs = [child];
			for (let n = 2; n <= 201; n++) {
				docs.push(
					await repo.create({ type: "docs", slug: "doc-" + n, data: { title: "Doc " + n } }),
				);
			}
			await relations.setChildren(
				"tree",
				parent.translationGroup!,
				docs.map((doc) => doc.translationGroup!),
			);
			const list = (cursor?: string) =>
				handleContentList(db, "docs", { hierarchyParent: parent.id, limit: 100, cursor });
			const first = await list();
			if (!first.success || !first.data.nextCursor) throw new Error("Missing second page");
			const second = await list(first.data.nextCursor);
			if (!second.success || !second.data.nextCursor) throw new Error("Missing third page");
			expect([...first.data.items, ...second.data.items].map((doc) => doc.id)).toEqual(
				docs.slice(0, 200).map((doc) => doc.id),
			);

			const deleted = docs[199]!;
			expect(await handleContentDelete(db, "docs", deleted.id)).toMatchObject({
				success: true,
				data: { deleted: true },
			});
			expect(await list(second.data.nextCursor)).toMatchObject({
				success: false,
				error: { code: "INVALID_CURSOR" },
			});
			const refreshed = await list();
			if (!refreshed.success || !refreshed.data.nextCursor)
				throw new Error("Missing refreshed second page");
			expect(refreshed.data.nextCursor).toBe(first.data.nextCursor);
			const last = await list(refreshed.data.nextCursor);
			if (!last.success) throw new Error("Failed to load refreshed second page");
			expect(last.data.nextCursor).toBeUndefined();
			expect([...refreshed.data.items, ...last.data.items].map((doc) => doc.id)).toEqual(
				docs.filter((doc) => doc.id !== deleted.id).map((doc) => doc.id),
			);
		}, 30_000);

		it("matches the reference order for tied children across cursor and numbered pages", async () => {
			// Make document ID order the reverse of relationship ID order.
			const second = await repo.create({
				id: "00000000000000000000000000",
				type: "docs",
				slug: "second",
				data: {},
			});
			await relations.setChildren("tree", parent.translationGroup!, [
				child.translationGroup!,
				second.translationGroup!,
			]);
			await db
				.updateTable("_emdash_content_references")
				.set({ sort_order: 0 })
				.where("parent_group", "=", parent.translationGroup!)
				.execute();
			await db
				.updateTable("_emdash_content_references")
				.set({ id: "ZZZZZZZZZZZZZZZZZZZZZZZZZZ" })
				.where("parent_group", "=", parent.translationGroup!)
				.where("child_group", "=", second.translationGroup!)
				.execute();
			const references = await relations.getChildrenPage("tree", parent.translationGroup!);
			const expected = references.items.map((ref) => ref.childGroup);
			expect(expected).toEqual([child.translationGroup, second.translationGroup]);
			const params = { hierarchyParent: parent.id, limit: 1 };
			const first = await handleContentList(db, "docs", params);
			if (!first.success || !first.data.nextCursor) throw new Error("Missing child cursor");
			const next = await handleContentList(db, "docs", {
				...params,
				cursor: first.data.nextCursor,
			});
			const numbered = await handleContentList(db, "docs", { ...params, page: 2 });
			if (!next.success || !numbered.success) throw new Error("Failed to list children");
			expect(next.data.items).toHaveLength(1);
			expect(next.data.items).toEqual(numbered.data.items);
			expect([...first.data.items, ...next.data.items].map((doc) => doc.translationGroup)).toEqual(
				expected,
			);
			const together = await handleContentList(db, "docs", { ...params, page: 1, limit: 2 });
			expect(together).toMatchObject({
				success: true,
				data: { items: expected.map((translationGroup) => ({ translationGroup })) },
			});
			expect(next.data.nextCursor).toBeUndefined();
		});
		it("keeps visible entries reachable when their parent falls outside the list filter", async () => {
			await repo.update("docs", parent.id, { status: "draft" });
			const options = { limit: 20, offset: 0, status: "published", locale: "en" };
			expect(await repo.findHierarchySiblings("docs", "tree", null, options)).toMatchObject({
				total: 1,
				items: [{ id: child.id, hasChildren: false }],
			});
			expect(await repo.findHierarchySiblings("docs", "tree", parent.id, options)).toEqual({
				total: 0,
				items: [],
			});
			expect(
				await repo.findHierarchySiblings("docs", "tree", null, { ...options, offset: 20 }),
			).toEqual({
				total: 1,
				items: [],
			});
		});
		it("uses the configured title field for automatically generated hierarchy segments", async () => {
			const registry = new SchemaRegistry(db);
			await registry.createField("docs", { slug: "name", label: "Name", type: "string" });
			await registry.updateCollection("docs", { titleField: "name" });
			const runtime = createTestRuntime(db);
			const result = await runtime.handleContentCreate("docs", {
				data: { name: "Camera Setup", title: "Shared title" },
				references: { parent: [parent.id] },
			});
			expect(result).toMatchObject({
				success: true,
				data: { item: { slug: "product/camera-setup" } },
			});
		});
		it("preserves sibling order for inverse references to another relation", async () => {
			await relations.create({
				slug: "related",
				parentCollection: "docs",
				childCollection: "docs",
				parentLabel: "Parent",
				childLabel: "Children",
			});
			const registry = new SchemaRegistry(db);
			await registry.createField("docs", {
				slug: "related_parent",
				label: "Related parent",
				type: "reference",
				validation: { relation: "related", relationSide: "child", targetCollection: "docs" },
			});
			const sibling = await repo.create({
				type: "docs",
				slug: "sibling",
				status: "published",
				data: { title: "Sibling" },
			});
			await relations.setChildren("related", parent.translationGroup!, [
				sibling.translationGroup!,
				child.translationGroup!,
			]);
			const runtime = createTestRuntime(db);
			expect(
				await runtime.handleContentUpdate("docs", child.id, {
					data: {},
					references: { related_parent: [parent.id] },
				}),
			).toMatchObject({ success: true });
			expect(await runtime.handleContentPublish("docs", child.id)).toMatchObject({ success: true });
			expect(
				(await relations.getChildren("related", parent.translationGroup!)).map(
					(edge) => edge.childGroup,
				),
			).toEqual([sibling.translationGroup, child.translationGroup]);
			const newcomer = await repo.create({
				type: "docs",
				slug: "newcomer",
				status: "published",
				data: { title: "Newcomer" },
			});
			expect(
				await runtime.handleContentUpdate("docs", newcomer.id, {
					data: {},
					references: { related_parent: [parent.id] },
				}),
			).toMatchObject({ success: true });
			expect(await runtime.handleContentPublish("docs", newcomer.id)).toMatchObject({
				success: true,
			});
			expect(
				(await relations.getChildren("related", parent.translationGroup!)).map(
					(edge) => edge.childGroup,
				),
			).toEqual([sibling.translationGroup, child.translationGroup, newcomer.translationGroup]);
		});
		it("renames the subtree and leaves redirects from both previous URLs", async () => {
			await repo.updateDraftAware("docs", parent.id, {
				slug: "renamed",
				data: { title: "Renamed" },
			});
			const published = await handleContentPublish(db, "docs", parent.id);
			expect(published).toMatchObject({
				success: true,
				data: { item: { slug: "renamed", data: { title: "Renamed" } } },
			});
			expect((await repo.findById("docs", child.id))?.slug).toBe("renamed/getting-started");
			const redirects = await db
				.selectFrom("_emdash_redirects")
				.select(["source", "destination"])
				.orderBy("source")
				.execute();
			expect(redirects).toEqual([
				{ source: "/docs/product", destination: "/docs/renamed" },
				{ source: "/docs/product/getting-started", destination: "/docs/renamed/getting-started" },
			]);
		});
		it("notifies open rooms and keeps the Astro base on both moved URLs", async () => {
			vi.stubEnv("BASE_URL", "/handbook/");
			const notifier = new RecordingNotifier();
			try {
				await repo.updateDraftAware("docs", parent.id, { slug: "renamed" });
				setRoomNotifier(notifier);
				expect(await handleContentPublish(db, "docs", parent.id)).toMatchObject({ success: true });
				expect(await notifier.rooms()).toEqual(
					expect.arrayContaining([
						["docs:" + parent.id, ["publishedAt"]],
						["docs:" + child.id, []],
					]),
				);
				const redirect = await db
					.selectFrom("_emdash_redirects")
					.select("destination")
					.where("source", "=", "/handbook/docs/product/getting-started")
					.executeTakeFirstOrThrow();
				expect(redirect.destination).toBe("/handbook/docs/renamed/getting-started");
			} finally {
				vi.unstubAllEnvs();
				setRoomNotifier(null);
			}
		});
		it("rejects a conflicting unpublished child slug without changing the parent", async () => {
			await repo.updateDraftAware("docs", child.id, { slug: "product/intro" });
			await repo.updateDraftAware("docs", parent.id, { slug: "renamed" });
			const published = await handleContentPublish(db, "docs", parent.id);
			expect(published).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR" } });
			expect((await repo.findById("docs", parent.id))?.slug).toBe("product");
		});
		it("preserves the child's unpublished text and editor credits during the move", async () => {
			const draft = await repo.updateDraftAware("docs", child.id, {
				slug: child.slug!,
				data: { title: "Unpublished edit" },
			});
			const credits = { kind: "autosave", edited_by: JSON.stringify(["editor-1", "editor-2"]) };
			await db
				.updateTable("revisions")
				.set(credits)
				.where("id", "=", draft.draftRevisionId!)
				.execute();
			await repo.updateDraftAware("docs", parent.id, { slug: "renamed" });
			expect(await handleContentPublish(db, "docs", parent.id)).toMatchObject({ success: true });
			const moved = await repo.findById("docs", child.id);
			expect(moved?.data.title).toBe("Getting started");
			expect(moved?.draftRevisionId).toBeTruthy();
			const revisionCredits = (id: string) =>
				db
					.selectFrom("revisions")
					.select(["kind", "edited_by"])
					.where("id", "=", id)
					.executeTakeFirstOrThrow();
			expect(await revisionCredits(moved!.draftRevisionId!)).toEqual(credits);
			expect(await handleContentPublish(db, "docs", child.id)).toMatchObject({
				success: true,
				data: { item: { slug: "renamed/getting-started", data: { title: "Unpublished edit" } } },
			});
			const published = await repo.findById("docs", child.id);
			expect(await revisionCredits(published!.liveRevisionId!)).toEqual(credits);
		});
		it("moves a child through the native draft reference field, then flattens redirects after another move", async () => {
			const other = await repo.create({
				type: "docs",
				slug: "other",
				status: "published",
				data: { title: "Other" },
			});
			const runtime = createTestRuntime(db);
			expect(
				await runtime.handleContentUpdate("docs", child.id, {
					data: {},
					references: { parent: [other.id] },
				}),
			).toMatchObject({ success: true });
			expect((await repo.findById("docs", child.id))?.slug).toBe("product/getting-started");
			expect(await runtime.handleContentPublish("docs", child.id)).toMatchObject({ success: true });
			expect((await repo.findById("docs", child.id))?.slug).toBe("other/getting-started");
			expect(
				await runtime.handleContentUpdate("docs", other.id, { data: {}, slugSegment: "renamed" }),
			).toMatchObject({ success: true });
			expect(await runtime.handleContentPublish("docs", other.id)).toMatchObject({ success: true });
			const redirects = await db
				.selectFrom("_emdash_redirects")
				.select(["source", "destination"])
				.where("source", "=", "/docs/product/getting-started")
				.execute();
			expect(redirects).toEqual([
				{ source: "/docs/product/getting-started", destination: "/docs/renamed/getting-started" },
			]);
		});
		it("restores the original URL when a child is moved back", async () => {
			const other = await repo.create({
				type: "docs",
				slug: "other",
				status: "published",
				data: { title: "Other" },
			});
			const runtime = createTestRuntime(db);
			for (const target of [other, parent]) {
				expect(
					await runtime.handleContentUpdate("docs", child.id, {
						data: {},
						references: { parent: [target.id] },
					}),
				).toMatchObject({ success: true });
				expect(await runtime.handleContentPublish("docs", child.id)).toMatchObject({
					success: true,
				});
			}
			expect((await repo.findById("docs", child.id))?.slug).toBe("product/getting-started");
			const redirects = await db
				.selectFrom("_emdash_redirects")
				.select(["source", "destination"])
				.where("source", "in", ["/docs/product/getting-started", "/docs/other/getting-started"])
				.execute();
			expect(redirects).toEqual([
				{ source: "/docs/other/getting-started", destination: "/docs/product/getting-started" },
			]);
		});
		it("preserves sibling order when a child republishes its unchanged parent selection", async () => {
			const sibling = await repo.create({
				type: "docs",
				slug: "product/first",
				status: "published",
				data: { title: "First" },
			});
			await relations.setChildren("tree", parent.translationGroup!, [
				sibling.translationGroup!,
				child.translationGroup!,
			]);
			const runtime = createTestRuntime(db);
			expect(
				await runtime.handleContentUpdate("docs", child.id, {
					data: { title: "Edited" },
					references: { parent: [parent.id] },
				}),
			).toMatchObject({ success: true });
			expect(await runtime.handleContentPublish("docs", child.id)).toMatchObject({ success: true });
			const edges = await db
				.selectFrom("_emdash_content_references")
				.select(["child_group", "sort_order"])
				.where("parent_group", "=", parent.translationGroup!)
				.orderBy("sort_order")
				.execute();
			expect(edges).toEqual([
				{ child_group: sibling.translationGroup, sort_order: 0 },
				{ child_group: child.translationGroup, sort_order: 1 },
			]);
		});
		it("routes published API creation through hierarchy publication", async () => {
			const runtime = createTestRuntime(db);
			const result = await runtime.handleContentCreate("docs", {
				data: { title: "New guide" },
				slugSegment: "new-guide",
				status: "published",
				references: { parent: [parent.id] },
			});
			expect(result).toMatchObject({
				success: true,
				data: { item: { status: "published", slug: "product/new-guide" } },
			});
			if (!result.success) throw new Error("Creation failed");
			expect(result.data.item.liveRevisionId).toBeTruthy();
			const unpublished = await repo.create({
				type: "docs",
				slug: "unpublished",
				status: "draft",
				data: { title: "Unpublished" },
			});
			expect(
				await runtime.handleContentCreate("docs", {
					data: { title: "Hidden guide" },
					slugSegment: "hidden-guide",
					status: "published",
					references: { parent: [unpublished.id] },
				}),
			).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR" } });
			expect((await repo.findBySlug("docs", "unpublished/hidden-guide"))?.status).toBe("draft");
		});
		it("resolves pending paths only for their scoped preview token", async () => {
			const runtime = createTestRuntime(db);
			expect(
				await runtime.handleContentUpdate("docs", child.id, { slugSegment: "new-guide" }),
			).toMatchObject({ success: true });
			const saved = await repo.findById("docs", child.id);
			const loader = emdashLoader();
			const read = (preview?: { collection: string; id: string }) =>
				runWithContext({ db, editMode: false, preview }, () =>
					loader.loadEntry!({
						filter: { type: "docs", id: "product/new-guide", revisionId: saved!.draftRevisionId! },
					}),
				);
			expect(await read()).toBeUndefined();
			expect(await read({ collection: "docs", id: parent.id })).toBeUndefined();
			expect(await read({ collection: "docs", id: child.id })).toMatchObject({
				id: "product/new-guide",
				data: { title: "Getting started" },
			});
		});
		it("rejects cycles in draft reference edits", async () => {
			const runtime = createTestRuntime(db);
			expect(
				await runtime.handleContentUpdate("docs", parent.id, {
					data: {},
					references: { parent: [child.id] },
				}),
			).toMatchObject({ success: false, error: { code: "VALIDATION_ERROR" } });
			expect((await repo.findById("docs", parent.id))?.draftRevisionId).toBeNull();
		});
		it("blocks removal of a parent until published descendants are unpublished", async () => {
			expect(await handleContentUnpublish(db, "docs", parent.id)).toMatchObject({ success: false });
			expect(await handleContentDelete(db, "docs", parent.id)).toMatchObject({
				success: false,
				error: {
					code: "VALIDATION_ERROR",
					message: "Move or unpublish the published descendants before removing their parent",
				},
			});
			expect(await handleContentUnpublish(db, "docs", child.id)).toMatchObject({ success: true });
			expect(await handleContentUnpublish(db, "docs", parent.id)).toMatchObject({ success: true });
		});
		it("keeps pending and published URLs separate in the admin response", async () => {
			const runtime = createTestRuntime(db);
			expect(
				await runtime.handleContentUpdate("docs", parent.id, { slugSegment: "renamed" }),
			).toMatchObject({ success: true });
			const result = await runtime.handleContentGet("docs", parent.id);
			expect(result).toMatchObject({
				success: true,
				data: { item: { slug: "product", draftSlug: "renamed" } },
			});
		});
		it("allows duplicate leaf names in separate products through native content creation", async () => {
			const other = await repo.create({
				type: "docs",
				slug: "other",
				status: "published",
				data: { title: "Other" },
			});
			const runtime = createTestRuntime(db);
			const result = await runtime.handleContentCreate("docs", {
				data: { title: "Getting started" },
				slugSegment: "getting-started",
				references: { parent: [other.id] },
			});
			expect(result).toMatchObject({
				success: true,
				data: { item: { slug: "other/getting-started" } },
			});
			if (result.success)
				expect(await runtime.handleContentPublish("docs", result.data.item.id)).toMatchObject({
					success: true,
				});
		});
		it("rejects a move that would change another author's URL without permission", async () => {
			await repo.updateDraftAware("docs", parent.id, { slug: "renamed" });
			expect(
				await handleContentPublish(db, "docs", parent.id, { actor: { id: "author", role: 30 } }),
			).toMatchObject({ success: false });
			expect((await repo.findById("docs", child.id))?.slug).toBe("product/getting-started");
		});
		it("rejects multilingual hierarchy before changing any URLs", async () => {
			setI18nConfig({ defaultLocale: "en", locales: ["en", "es"] });
			await repo.updateDraftAware("docs", parent.id, { slug: "renamed" });
			expect(await handleContentPublish(db, "docs", parent.id)).toMatchObject({ success: false });
			expect((await repo.findById("docs", parent.id))?.slug).toBe("product");
			setI18nConfig(null);
		});
		it("opts path encoding in without changing legacy slug encoding", () => {
			expect(
				interpolateUrlPattern({
					pattern: "/docs/{path}",
					collection: "docs",
					slug: "product/introducción",
					id: "id",
				}),
			).toBe("/docs/product/introducci%C3%B3n");
			expect(
				interpolateUrlPattern({
					pattern: "/docs/{slug}",
					collection: "docs",
					slug: "product/start",
					id: "id",
				}),
			).toBe("/docs/product%2Fstart");
			expect(compileUrlPattern("/docs/{path}").regex.exec("/docs/product/start")?.[1]).toBe(
				"product/start",
			);
			expect(compileUrlPattern("/docs/{slug}").regex.test("/docs/product/start")).toBe(false);
		});
		it("activates existing flat content explicitly without publishing its body draft", async () => {
			const registry = new SchemaRegistry(db);
			await registry.createCollection({
				slug: "legacy",
				label: "Legacy",
				supports: ["revisions"],
				urlPattern: "/legacy/{slug}",
			});
			await registry.createField("legacy", { slug: "title", label: "Title", type: "string" });
			await relations.create({
				slug: "legacy_tree",
				parentCollection: "legacy",
				childCollection: "legacy",
				parentLabel: "Parent",
				childLabel: "Children",
				maxParentsPerChild: 1,
			});
			const root = await repo.create({
				type: "legacy",
				slug: "product",
				status: "published",
				data: { title: "Product" },
			});
			const leaf = await repo.create({
				type: "legacy",
				slug: "start",
				status: "published",
				data: { title: "Start" },
			});
			await relations.setChildren("legacy_tree", root.translationGroup!, [leaf.translationGroup!]);
			await repo.updateDraftAware("legacy", leaf.id, { data: { title: "Unpublished" } });
			expect(
				await handleSchemaCollectionUpdate(db, "legacy", {
					hierarchyRelation: "legacy_tree",
					urlPattern: "/legacy/{path}",
				}),
			).toMatchObject({ success: true });
			expect(await repo.findById("legacy", leaf.id)).toMatchObject({
				slug: "product/start",
				data: { title: "Start" },
			});
			expect(
				await db
					.selectFrom("_emdash_redirects")
					.select(["source", "destination"])
					.where("source", "=", "/legacy/start")
					.execute(),
			).toEqual([{ source: "/legacy/start", destination: "/legacy/product/start" }]);
		});

		it("rolls back real content, revisions, references, and redirects when a later statement fails", async () => {
			await repo.updateDraftAware("docs", parent.id, { slug: "renamed" });
			const before = await db.selectFrom("revisions").selectAll().orderBy("id").execute();
			await sql`CREATE UNIQUE INDEX fail_hierarchy_redirect ON _emdash_redirects(group_name)
			WHERE source IN ('/docs/product', '/docs/product/getting-started')`.execute(db);
			expect(await handleContentPublish(db, "docs", parent.id)).toMatchObject({ success: false });
			expect((await repo.findById("docs", parent.id))?.slug).toBe("product");
			expect((await repo.findById("docs", child.id))?.slug).toBe("product/getting-started");
			expect(await db.selectFrom("revisions").selectAll().orderBy("id").execute()).toEqual(before);
			expect(await db.selectFrom("_emdash_redirects").selectAll().execute()).toEqual([]);
		});
		it("rejects stale publication revisions and commits exactly one competing move", async () => {
			await repo.updateDraftAware("docs", parent.id, { slug: "renamed" });
			const pending = await repo.findById("docs", parent.id);
			const revision = encodeRev(pending!);
			const outcomes = await Promise.all([
				handleContentPublish(db, "docs", parent.id, { _rev: revision }),
				handleContentPublish(db, "docs", parent.id, { _rev: revision }),
			]);
			expect(outcomes.filter((result) => result.success)).toHaveLength(1);
			expect(outcomes.filter((result) => !result.success)).toHaveLength(1);
			expect((await repo.findById("docs", child.id))?.slug).toBe("renamed/getting-started");
		});
	});
}
