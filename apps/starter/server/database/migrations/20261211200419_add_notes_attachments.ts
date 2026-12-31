import type { Knex } from 'knex';

/** Knex migration settings for MariaDB non-transactional DDL. */
export const config = { transaction: false };

/** Expand keeps the previous release runnable on this schema; contract removes what it may use. */
export const phase = "expand";

/** Frozen schema lineage recorded when this migration was generated. */
export const schema = {
	from: "3a78dff2b3916cc281a18de8f6425ff29d456ad28c8c36d28422d0c38de6d1fb",
	to: "72a0235bebbbb31d31f1c2e8e2399f5b31ac6f312ba954e9165d477a998974e1",
};

/**
 * Applies this forward-only generated database migration.
 *
 * @param knex - Knex connection managed by the application migration runner.
 * @returns Promise that resolves after every schema operation completes.
 */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable("media_files", table => {
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("disk", "varchar(120)");
			column.notNullable();
			column.comment("Configured storage disk that contains the file bytes.");
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
			column.comment("Stable managed file id used by apps and media browser selections.");
		}
		{
			const column = table.specificType("item_id", "varchar(26)");
			column.nullable();
			column.comment("Id of the browser item this file is a version of; empty until a second version is stored. MediaManager.deleteItem removes every version.");
		}
		{
			const column = table.specificType("library_id", "char(26)");
			column.notNullable();
			column.comment("Media library that owns this file.");
		}
		{
			const column = table.specificType("meta_json", "json");
			column.nullable();
			column.comment("App-owned non-indexed file metadata such as dimensions, prompts, or provider ids.");
		}
		{
			const column = table.specificType("mime_type", "varchar(120)");
			column.notNullable();
			column.comment("MIME type recorded when the file was written.");
		}
		{
			const column = table.specificType("name", "varchar(255)");
			column.notNullable();
			column.comment("Display filename used by browser rows and downloads.");
		}
		{
			const column = table.specificType("path", "varchar(2048)");
			column.notNullable();
			column.comment("Storage path relative to the configured disk root.");
		}
		{
			const column = table.specificType("size", "bigint unsigned");
			column.notNullable();
			column.comment("File size in bytes.");
		}
		{
			const column = table.specificType("source", "varchar(120)");
			column.nullable();
			column.comment("Optional app-owned source label such as generated-image, upload, or export.");
		}
		{
			const column = table.specificType("updated_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("visibility", "varchar(255)");
			column.notNullable();
			column.defaultTo("private");
			column.comment("Storage visibility used when the file was written.");
		}
		table.index("disk", "media_files_disk_index");
		table.index("item_id", "media_files_item_id_index");
		table.index("library_id", "media_files_library_id_index");
		table.index(["library_id", "mime_type"], "media_files_library_mime_index");
		table.index(["library_id", "source"], "media_files_library_source_index");
		table.index("mime_type", "media_files_mime_type_index");
		table.index("source", "media_files_source_index");
		table.comment("Framework-managed storage file, optionally attached to one or more media browser items.");
	});

	await knex.schema.createTable("media_items", table => {
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("file_id", "char(26)");
			column.nullable();
			column.comment("Managed file shown by this item when type is file.");
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
			column.comment("Stable media browser item id.");
		}
		{
			const column = table.specificType("library_id", "char(26)");
			column.notNullable();
			column.comment("Media library that owns this browser item.");
		}
		{
			const column = table.specificType("meta_json", "json");
			column.nullable();
			column.comment("App-owned non-indexed browser item metadata.");
		}
		{
			const column = table.specificType("name", "varchar(255)");
			column.notNullable();
			column.comment("Display name rendered in media browser rows.");
		}
		{
			const column = table.specificType("parent_id", "char(26)");
			column.nullable();
			column.comment("Parent folder item. Root rows leave this empty.");
		}
		{
			const column = table.specificType("path", "varchar(2048)");
			column.notNullable();
			column.comment("Slash-prefixed browser path unique within the media library.");
		}
		{
			const column = table.specificType("root_id", "char(26)");
			column.nullable();
			column.comment("Root item for this tree. Root rows leave this empty.");
		}
		{
			const column = table.specificType("type", "varchar(20)");
			column.notNullable();
			column.comment("Browser item type: root, dir, or file.");
		}
		{
			const column = table.specificType("updated_at", "timestamp");
			column.nullable();
		}
		table.index("file_id", "media_items_file_id_index");
		table.index("library_id", "media_items_library_id_index");
		table.index(["library_id", "parent_id"], "media_items_library_parent_index");
		table.unique(["library_id", "path"], "media_items_library_path_unique");
		table.index(["library_id", "type"], "media_items_library_type_index");
		table.index("parent_id", "media_items_parent_id_index");
		table.index("root_id", "media_items_root_id_index");
		table.comment("Browser-visible media folder or file placement inside a scoped media library.");
	});

	await knex.schema.createTable("media_libraries", table => {
		{
			const column = table.specificType("created_at", "timestamp");
			column.nullable();
		}
		{
			const column = table.specificType("default_disk", "varchar(120)");
			column.nullable();
			column.comment("Optional storage disk used when callers do not choose a disk for new files.");
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
			column.comment("Stable media library id.");
		}
		{
			const column = table.specificType("library_key", "varchar(80)");
			column.notNullable();
			column.defaultTo("default");
			column.comment("Scope-local library key, such as default, generated-images, or reference-material.");
		}
		{
			const column = table.specificType("meta_json", "json");
			column.nullable();
			column.comment("App-owned non-indexed library metadata.");
		}
		{
			const column = table.specificType("name", "varchar(255)");
			column.notNullable();
			column.comment("Human-readable library name for administration and browser headings.");
		}
		{
			const column = table.specificType("path_prefix", "varchar(1024)");
			column.nullable();
			column.comment("Optional storage path prefix used for files written into this library.");
		}
		{
			const column = table.specificType("scope_id", "varchar(120)");
			column.notNullable();
			column.comment("Application-owned scope id. The media package treats this as an opaque string.");
		}
		{
			const column = table.specificType("scope_type", "varchar(120)");
			column.notNullable();
			column.comment("Application-owned scope type, for example app.website or app.organization.");
		}
		{
			const column = table.specificType("updated_at", "timestamp");
			column.nullable();
		}
		table.index(["scope_type", "scope_id"], "media_libraries_scope_index");
		table.unique(["scope_type", "scope_id", "library_key"], "media_libraries_scope_key_unique");
		table.index("scope_type", "media_libraries_scope_type_index");
		table.comment("Scoped namespace for framework-managed files and optional media-browser trees.");
	});

	await knex.schema.createTable("note_attachments", table => {
		{
			const column = table.specificType("file_id", "char(26)");
			column.notNullable();
			column.unique();
		}
		{
			const column = table.specificType("id", "char(26)");
			column.notNullable();
			column.primary();
		}
		{
			const column = table.specificType("note_id", "char(26)");
			column.notNullable();
		}
		table.index("file_id", "note_attachments_file_id_index");
		table.index("note_id", "note_attachments_note_id_index");
	});

	await knex.schema.alterTable("media_files", table => {
		let foreign = table
			.foreign("library_id", "media_files_library_id_foreign")
			.references("id")
			.inTable("media_libraries");

		foreign = foreign.onDelete("CASCADE");
	});

	await knex.schema.alterTable("media_items", table => {
		let foreign = table
			.foreign("file_id", "media_items_file_id_foreign")
			.references("id")
			.inTable("media_files");

		foreign = foreign.onDelete("CASCADE");
	});

	await knex.schema.alterTable("media_items", table => {
		let foreign = table
			.foreign("library_id", "media_items_library_id_foreign")
			.references("id")
			.inTable("media_libraries");

		foreign = foreign.onDelete("CASCADE");
	});

	await knex.schema.alterTable("media_items", table => {
		let foreign = table
			.foreign("parent_id", "media_items_parent_id_foreign")
			.references("id")
			.inTable("media_items");

		foreign = foreign.onDelete("CASCADE");
	});

	await knex.schema.alterTable("media_items", table => {
		let foreign = table
			.foreign("root_id", "media_items_root_id_foreign")
			.references("id")
			.inTable("media_items");

		foreign = foreign.onDelete("CASCADE");
	});

	await knex.schema.alterTable("note_attachments", table => {
		let foreign = table
			.foreign("file_id", "note_attachments_file_id_foreign")
			.references("id")
			.inTable("media_files");

		foreign = foreign.onDelete("CASCADE");
	});

	await knex.schema.alterTable("note_attachments", table => {
		let foreign = table
			.foreign("note_id", "note_attachments_note_id_foreign")
			.references("id")
			.inTable("notes");

		foreign = foreign.onDelete("RESTRICT");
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
