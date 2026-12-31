
/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "419a2763cf0dfc0567ef6401a51c91aa45bf537b7be1b4a5cf6eae1470ed8310",
	to: "66ccfb023b983077eb79da856b3e9bf3098a611373ed1b6867d05019facdcb6e",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex) {
	await knex.schema.createTable("review_labels_labels", table => {
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("label", "varchar(120)");
			column.notNullable();
		}
	});
}

/**
 * Refuses automatic rollback because generated MariaDB DDL is forward-only.
 *
 * @param _knex - Unused Knex connection supplied by the migration runner.
 * @returns Promise that always rejects before performing database DDL.
 */
export function down(_knex) {
	return Promise.reject(new Error('Generated database migrations are forward-only.'));
}
