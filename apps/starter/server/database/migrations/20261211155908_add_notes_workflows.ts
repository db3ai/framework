import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "49fb510a632e2417e14e7a01b7ede3f1e20a2233bfe005f212d8cc0d2ae4d1a3",
	to: "abfa02284762012623023d2f0c6649267b8df468f1e963d88ca98889b21db2d2",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("flow_run_events", table => {
		{
			const column = table.specificType("created_at", "timestamp(3)");
			column.nullable();
		}
		{
			const column = table.specificType("data", "longtext");
			column.nullable();
			column.comment("Optional structured event or diagnostic data.");
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
			column.comment("Stable flow run event ULID.");
		}
		{
			const column = table.specificType("level", "varchar(20)");
			column.nullable();
			column.comment("Optional block log severity.");
		}
		{
			const column = table.specificType("message", "varchar(1024)");
			column.notNullable();
			column.comment("Human-readable timeline or diagnostic message.");
		}
		{
			const column = table.specificType("run_id", "char(26)");
			column.notNullable();
			column.comment("Flow run that owns this event.");
		}
		{
			const column = table.specificType("sequence", "int unsigned");
			column.notNullable();
			column.comment("Monotonic zero-based ordering within the flow run.");
		}
		{
			const column = table.specificType("step_run_id", "char(26)");
			column.nullable();
			column.comment("Block step associated with this event, when applicable.");
		}
		{
			const column = table.specificType("type", "varchar(40)");
			column.notNullable();
			column.comment("Lifecycle or log event type.");
		}
		table.index("created_at", "flow_run_events_created_at_index");
		table.index("run_id", "flow_run_events_run_id_index");
		table.unique(["run_id", "sequence"], "flow_run_events_run_sequence_unique");
		table.index("step_run_id", "flow_run_events_step_run_id_index");
		table.index("type", "flow_run_events_type_index");
		table.comment("Ordered flow lifecycle and block log entries used by run timelines.");
	});

	await knex.schema.createTable("flow_runs", table => {
		{
			const column = table.specificType("completed_at", "timestamp(3)");
			column.nullable();
			column.comment("Time the run completed or failed.");
		}
		{
			const column = table.specificType("created_at", "timestamp(3)");
			column.nullable();
		}
		{
			const column = table.specificType("definition_revision", "varchar(64)");
			column.notNullable();
			column.comment("SHA-256 revision of the source definition used for this run.");
		}
		{
			const column = table.specificType("definition_snapshot", "longtext");
			column.notNullable();
			column.comment("Immutable normalized flow definition executed by this run.");
		}
		{
			const column = table.specificType("error", "longtext");
			column.nullable();
			column.comment("Structured terminal error when the run fails.");
		}
		{
			const column = table.specificType("flow_id", "varchar(26)");
			column.notNullable();
			column.comment("Stable ULID from the source flow definition.");
		}
		{
			const column = table.specificType("flow_name", "varchar(255)");
			column.notNullable();
			column.comment("Flow name captured when this run was created.");
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
			column.comment("Stable flow run ULID.");
		}
		{
			const column = table.specificType("input", "longtext");
			column.notNullable();
			column.comment("Validated public input supplied to the root block.");
		}
		{
			const column = table.specificType("output", "longtext");
			column.nullable();
			column.comment("Validated public output produced by the terminal block.");
		}
		{
			const column = table.specificType("parent_block_id", "varchar(64)");
			column.nullable();
			column.comment("Flow-backed block occurrence (ULID) or step name in the parent run.");
		}
		{
			const column = table.specificType("parent_run_id", "char(26)");
			column.nullable();
			column.comment("Parent flow run waiting for this nested invocation.");
		}
		{
			const column = table.specificType("replay_definition", "varchar(20)");
			column.nullable();
			column.comment("Definition source selected when this run replays an earlier invocation.");
		}
		{
			const column = table.specificType("replay_of_run_id", "char(26)");
			column.nullable();
			column.comment("Earlier flow run replayed by this invocation, when applicable.");
		}
		{
			const column = table.specificType("started_at", "timestamp(3)");
			column.nullable();
			column.comment("Time the first block began execution.");
		}
		{
			const column = table.specificType("status", "varchar(20)");
			column.notNullable();
			column.defaultTo("queued");
			column.comment("Current durable lifecycle state for the flow invocation.");
		}
		{
			const column = table.specificType("updated_at", "timestamp(3)");
			column.nullable();
		}
		table.index("completed_at", "flow_runs_completed_at_index");
		table.index("created_at", "flow_runs_created_at_index");
		table.index("definition_revision", "flow_runs_definition_revision_index");
		table.index("flow_id", "flow_runs_flow_id_index");
		table.index("parent_block_id", "flow_runs_parent_block_id_index");
		table.index("parent_run_id", "flow_runs_parent_run_id_index");
		table.index("replay_of_run_id", "flow_runs_replay_of_run_id_index");
		table.index("started_at", "flow_runs_started_at_index");
		table.index("status", "flow_runs_status_index");
		table.comment("Durable flow invocation and immutable definition snapshot used for observability and replay.");
	});

	await knex.schema.createTable("flow_step_runs", table => {
		{
			const column = table.specificType("attempt", "int unsigned");
			column.notNullable();
			column.defaultTo(0);
			column.comment("Most recent queue attempt observed for this step.");
		}
		{
			const column = table.specificType("block_id", "varchar(64)");
			column.notNullable();
			column.comment("Block occurrence ULID (schema 1) or step name (schema 2) from the definition snapshot.");
		}
		{
			const column = table.specificType("block_name", "varchar(255)");
			column.notNullable();
			column.comment("Block instance or type name captured for run history.");
		}
		{
			const column = table.specificType("block_type", "varchar(160)");
			column.notNullable();
			column.comment("Registered executable block type used for this step.");
		}
		{
			const column = table.specificType("completed_at", "timestamp(3)");
			column.nullable();
			column.comment("Time the step completed or terminally failed.");
		}
		{
			const column = table.specificType("created_at", "timestamp(3)");
			column.nullable();
		}
		{
			const column = table.specificType("error", "longtext");
			column.nullable();
			column.comment("Structured error from the most recent failed attempt.");
		}
		{
			const column = table.specificType("exit", "varchar(64)");
			column.nullable();
			column.comment("Named exit the step took, for blocks with exits and failures routed to an error exit.");
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
			column.comment("Stable flow step-run ULID.");
		}
		{
			const column = table.specificType("input", "longtext");
			column.nullable();
			column.comment("Validated values supplied to the block function.");
		}
		{
			const column = table.specificType("nested_run_id", "char(26)");
			column.nullable();
			column.comment("Child flow run delegated to by this flow-backed block.");
		}
		{
			const column = table.specificType("output", "longtext");
			column.nullable();
			column.comment("Validated values returned by the block function.");
		}
		{
			const column = table.specificType("queue_job_id", "varchar(255)");
			column.nullable();
			column.comment("Driver-owned queue job id for the current step dispatch.");
		}
		{
			const column = table.specificType("run_id", "char(26)");
			column.notNullable();
			column.comment("Flow run that owns this block execution.");
		}
		{
			const column = table.specificType("sequence", "int unsigned");
			column.notNullable();
			column.comment("Zero-based position in the compiled sequential plan.");
		}
		{
			const column = table.specificType("started_at", "timestamp(3)");
			column.nullable();
			column.comment("Time the current or successful attempt began.");
		}
		{
			const column = table.specificType("status", "varchar(20)");
			column.notNullable();
			column.defaultTo("pending");
			column.comment("Current durable lifecycle state for this block execution.");
		}
		{
			const column = table.specificType("updated_at", "timestamp(3)");
			column.nullable();
		}
		table.index("block_type", "flow_step_runs_block_type_index");
		table.index("nested_run_id", "flow_step_runs_nested_run_id_index");
		table.index("queue_job_id", "flow_step_runs_queue_job_id_index");
		table.unique(["run_id", "block_id"], "flow_step_runs_run_block_unique");
		table.index("run_id", "flow_step_runs_run_id_index");
		table.unique(["run_id", "sequence"], "flow_step_runs_run_sequence_unique");
		table.index("status", "flow_step_runs_status_index");
		table.comment("Per-block flow execution input, output, error, queue identity, and timing.");
	});

	await knex.schema.createTable("flow_trigger_deliveries", table => {
		{
			const column = table.specificType("flow_id", "varchar(26)");
			column.notNullable();
			column.comment("Flow ULID the delivery started.");
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
			column.comment("Delivery ULID.");
		}
		{
			const column = table.specificType("idempotency_hash", "varchar(64)");
			column.notNullable();
			column.comment("SHA-256 of the sender's Idempotency-Key.");
		}
		{
			const column = table.specificType("payload_hash", "varchar(64)");
			column.notNullable();
			column.comment("SHA-256 of the canonical JSON body, to refuse a reused key with other inputs.");
		}
		{
			const column = table.specificType("run_id", "char(26)");
			column.notNullable();
			column.comment("Run the delivery started.");
		}
		{
			const column = table.specificType("trigger", "varchar(64)");
			column.notNullable();
			column.comment("Trigger name in the flow file.");
		}
		table.unique(["flow_id", "trigger", "idempotency_hash"], "flow_trigger_deliveries_key_unique");
		table.index("run_id", "flow_trigger_deliveries_run_id_index");
		table.comment("Webhook deliveries by idempotency key, so retries return the run they started.");
	});

	await knex.schema.alterTable("flow_run_events", table => {
		let foreign = table
			.foreign("run_id", "flow_run_events_run_id_foreign")
			.references("id")
			.inTable("flow_runs");

		foreign = foreign.onDelete("CASCADE");
	});

	await knex.schema.alterTable("flow_run_events", table => {
		let foreign = table
			.foreign("step_run_id", "flow_run_events_step_run_id_foreign")
			.references("id")
			.inTable("flow_step_runs");

		foreign = foreign.onDelete("CASCADE");
	});

	await knex.schema.alterTable("flow_runs", table => {
		let foreign = table
			.foreign("parent_run_id", "flow_runs_parent_run_id_foreign")
			.references("id")
			.inTable("flow_runs");

		foreign = foreign.onDelete("CASCADE");
	});

	await knex.schema.alterTable("flow_runs", table => {
		let foreign = table
			.foreign("replay_of_run_id", "flow_runs_replay_of_run_id_foreign")
			.references("id")
			.inTable("flow_runs");

		foreign = foreign.onDelete("SET NULL");
	});

	await knex.schema.alterTable("flow_step_runs", table => {
		let foreign = table
			.foreign("nested_run_id", "flow_step_runs_nested_run_id_foreign")
			.references("id")
			.inTable("flow_runs");

		foreign = foreign.onDelete("SET NULL");
	});

	await knex.schema.alterTable("flow_step_runs", table => {
		let foreign = table
			.foreign("run_id", "flow_step_runs_run_id_foreign")
			.references("id")
			.inTable("flow_runs");

		foreign = foreign.onDelete("CASCADE");
	});

	await knex.schema.alterTable("flow_trigger_deliveries", table => {
		let foreign = table
			.foreign("run_id", "flow_trigger_deliveries_run_id_foreign")
			.references("id")
			.inTable("flow_runs");

		foreign = foreign.onDelete("CASCADE");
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
