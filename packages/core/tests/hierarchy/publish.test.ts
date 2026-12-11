import { hierarchyPublicationCases } from "../utils/hierarchy-publication-cases.js";
import {
	describeEachDialect,
	setupForDialect,
	teardownForDialect,
	type DialectTestContext,
} from "../utils/test-db.js";

describeEachDialect("hierarchical collections", (dialect) => {
	let ctx: DialectTestContext;
	hierarchyPublicationCases(
		async () => {
			ctx = await setupForDialect(dialect);
			return ctx.db;
		},
		async () => teardownForDialect(ctx),
	);
});
