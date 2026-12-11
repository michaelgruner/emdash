import { Kysely, SqliteDialect } from "kysely";
import { expect, it } from "vitest";

import { NodeSqliteCompatDatabase } from "#node-sqlite";

import { runMigrations } from "../../../src/database/migrations/runner.js";
import { ContentRepository } from "../../../src/database/repositories/content.js";
import type { Database } from "../../../src/database/types.js";
import { SchemaRegistry } from "../../../src/schema/registry.js";

it.each([false, true])("uses indexed hierarchy lookups (ANALYZE: %s)", async (analyze) => {
	const sqlite = new NodeSqliteCompatDatabase(":memory:");
	const queries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
	const db = new Kysely<Database>({
		dialect: new SqliteDialect({ database: sqlite }),
		log(event) {
			if (event.level === "query") queries.push(event.query);
		},
	});
	const plans = () =>
		queries.map((query) => {
			const rows = sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
				.all(...query.parameters) as Array<{ detail: string }>;
			return rows.map((row) => row.detail).join("\n");
		});
	try {
		await runMigrations(db);
		await new SchemaRegistry(db).createCollection({ slug: "docs", label: "Docs" });
		const doc = sqlite.prepare("INSERT INTO ec_docs (id, translation_group) VALUES (?, ?)");
		const edge = sqlite.prepare(
			"INSERT INTO _emdash_content_references (id, relation_id, parent_group, child_group, sort_order) VALUES (?, 'tree', ?, ?, ?)",
		);
		// Mix legacy rows (group = entry ID) with rows whose group differs from their ID.
		const group = (i: number) => (i % 2 === 0 ? `doc-${i}` : `group-${i}`);
		sqlite.exec("BEGIN");
		for (let i = 0; i < 1000; i++) {
			doc.run(`doc-${i}`, i % 2 === 0 ? null : group(i));
			if (i > 0) edge.run(`edge-${i}`, group(Math.floor((i - 1) / 100)), group(i), i);
		}
		sqlite.exec("COMMIT");
		if (analyze) sqlite.exec("ANALYZE");

		const repo = new ContentRepository(db);
		queries.length = 0;
		const roots = await repo.findHierarchySiblings("docs", "tree", null, { limit: 20, offset: 0 });
		expect(roots).toMatchObject({ total: 1, items: [{ id: "doc-0", hasChildren: true }] });
		const rootPlans = plans();
		expect(rootPlans).toHaveLength(1);
		expect(rootPlans[0]).toContain("translation_group=?");
		expect(rootPlans[0].match(/SCAN ec_docs\b/g)?.length ?? 0).toBeLessThanOrEqual(1);

		queries.length = 0;
		const children = await repo.findHierarchySiblings("docs", "tree", "doc-1", {
			limit: 20,
			offset: 20,
		});
		expect(children.total).toBe(100);
		expect(children.items.map((row) => row.id)).toEqual(
			Array.from({ length: 20 }, (_, i) => `doc-${121 + i}`),
		);
		for (const plan of plans()) {
			expect(plan).toContain("parent_group=?");
			expect(plan).toContain("translation_group=?");
			expect(plan).not.toMatch(/SCAN (?:ec_docs|edge|doc|members)\b/);
		}
	} finally {
		await db.destroy();
	}
});
