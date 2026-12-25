import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "b07d951d76c347551db1499683fccb84841868c70e5fdd6a5c33d9aa2b839a47",
	to: "cd38b04fb0693051ad760ecd290467806784a78d6f10d188a6ea2634cd30c319",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("job_run_attempts", table => {
		{
			const column = table.specificType("attempt", "int");
			column.notNullable();
		}
		{
			const column = table.specificType("completed_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("delivery_id", "varchar(100)");
			column.notNullable();
		}
		{
			const column = table.specificType("error", "longtext");
			column.nullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("run_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("started_at", "timestamp");
			column.notNullable();
		}
		{
			const column = table.specificType("status", "varchar(30)");
			column.notNullable();
		}
		{
			const column = table.specificType("tenant_id", "varchar(100)");
			column.notNullable();
		}
		table.index("run_id", "job_run_attempts_run_id_index");
		table.index("tenant_id", "job_run_attempts_tenant_id_index");
	});

	await knex.schema.createTable("job_run_events", table => {
		{
			const column = table.specificType("attempt", "int");
			column.notNullable();
			column.defaultTo(0);
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("data", "json");
			column.nullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("level", "varchar(255)");
			column.notNullable();
			column.defaultTo("info");
		}
		{
			const column = table.specificType("message", "varchar(1024)");
			column.notNullable();
		}
		{
			const column = table.specificType("run_id", "varchar(26)");
			column.notNullable();
		}
		{
			const column = table.specificType("tenant_id", "varchar(100)");
			column.notNullable();
		}
		table.index("run_id", "job_run_events_run_id_index");
		table.index("tenant_id", "job_run_events_tenant_id_index");
	});

	await knex.schema.createTable("job_runs", table => {
		{
			const column = table.specificType("actor_id", "varchar(100)");
			column.nullable();
		}
		{
			const column = table.specificType("attempt_count", "int");
			column.notNullable();
			column.defaultTo(0);
		}
		{
			const column = table.specificType("cancel_requested_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("completed", "int");
			column.notNullable();
			column.defaultTo(0);
			column.comment("Job-owned processed unit count, e.g. pages scanned or 1 for one operation; not a completion flag.");
		}
		{
			const column = table.specificType("completed_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("delivery_key", "varchar(36)");
			column.nullable();
		}
		{
			const column = table.specificType("error", "longtext");
			column.nullable();
		}
		{
			const column = table.specificType("failures", "int");
			column.notNullable();
			column.defaultTo(0);
			column.comment("Job-owned failed unit count; units may also be counted as completed. Job failure is recorded in status.");
		}
		{
			const column = table.specificType("heartbeat_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("input", "json");
			column.notNullable();
			column.comment("Immutable application inputs captured when the run is created.");
		}
		{
			const column = table.specificType("job_type", "varchar(200)");
			column.notNullable();
		}
		{
			const column = table.specificType("lease_token", "varchar(36)");
			column.nullable();
		}
		{
			const column = table.specificType("parent_run_id", "varchar(26)");
			column.nullable();
		}
		{
			const column = table.specificType("queued_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("result", "json");
			column.nullable();
			column.comment("Application outcome or result summary, separate from mutable progress state.");
		}
		{
			const column = table.specificType("stage", "varchar(200)");
			column.nullable();
			column.comment("Job-owned current phase; lifecycle outcome is stored in status.");
		}
		{
			const column = table.specificType("started_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("state", "json");
			column.notNullable();
			column.comment("Mutable application checkpoint for progress, diagnosis and explicit recovery; may contain private data.");
		}
		{
			const column = table.specificType("status", "varchar(255)");
			column.notNullable();
			column.defaultTo("waiting");
		}
		{
			const column = table.specificType("subject_id", "varchar(100)");
			column.nullable();
		}
		{
			const column = table.specificType("tenant_id", "varchar(100)");
			column.notNullable();
		}
		{
			const column = table.specificType("total", "int");
			column.nullable();
			column.comment("Planned units in the same measure as completed; null when unknown.");
		}
		{
			const column = table.specificType("trigger", "varchar(40)");
			column.notNullable();
			column.defaultTo("manual");
		}
		{
			const column = table.specificType("updated_at", "timestamp");
			column.nullable();
		}
		table.index("job_type", "job_runs_job_type_index");
		table.index("parent_run_id", "job_runs_parent_run_id_index");
		table.index("status", "job_runs_status_index");
		table.index(["subject_id", "id"], "job_runs_subject_history");
		table.index(["tenant_id", "id"], "job_runs_tenant_history");
	});
}

/**
 * Refuses automatic rollback because generated MariaDB DDL is forward-only.
 *
 * @param _knex - Unused Knex connection supplied by the migration runner.
 * @returns Promise that always rejects before performing database DDL.
 */
export function down(_knex: Knex): Promise<void> {
	return Promise.reject(new Error('Generated database migrations are forward-only.'));
}
