import type { Knex } from 'knex';

/** MariaDB applies this additive table and view outside a DDL transaction. */
export const config = { transaction: false };
export const phase = 'expand';

/** Adds a note-owned vector index and exposes only embeddings for the current saved text. */
export async function up(knex: Knex): Promise<void> {
	await knex.raw(`CREATE TABLE IF NOT EXISTS notes_semantic_embeddings (
		note_id CHAR(26) NOT NULL PRIMARY KEY,
		input_hash BINARY(32) NOT NULL,
		model VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
		embedding VECTOR(1536) NOT NULL,
		VECTOR INDEX note_cosine (embedding) DISTANCE=cosine,
		FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
	) ENGINE=InnoDB`);
	await knex.raw(`CREATE OR REPLACE SQL SECURITY INVOKER VIEW notes_semantic_search AS
		SELECT note.id, note.owner_id, note.title, entry.model, entry.embedding
		FROM notes AS note JOIN notes_semantic_embeddings AS entry ON entry.note_id=note.id
		WHERE entry.input_hash=UNHEX(SHA2(CONCAT(note.title,CHAR(10,10),note.body),256))`);
}

/** Keeps retained embeddings available when rolling back to an earlier application release. */
export async function down(): Promise<never> {
	throw new Error('Semantic index expansion preserves stored embeddings.');
}
