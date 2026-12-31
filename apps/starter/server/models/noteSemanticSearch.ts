import { createHash } from 'node:crypto';
import { Note } from './Note';
import { NoteSearchMatch } from './NoteSearchMatch';

/** Determines whether the retained vector fits the Notes cosine index. */
export function indexableNoteVector(vector: readonly number[]): boolean {
	return vector.length === 1536 && vector.every(value => Number.isFinite(Math.fround(value)))
		&& vector.some(value => Math.fround(value) !== 0);
}

/** Indexes only the current text of the same owned note, including under a concurrent edit. */
export async function indexNoteEmbedding(owner: string, note: string, source: string, model: string, vector: readonly number[]): Promise<void> {
	const hash = createHash('sha256').update(source).digest();
	await Note.getDb().raw(`INSERT INTO notes_semantic_embeddings (note_id,input_hash,model,embedding)
		SELECT id,?, ?,VEC_FromText(?) FROM notes
		WHERE id=? AND owner_id=? AND UNHEX(SHA2(CONCAT(title,CHAR(10,10),body),256))=?
		ON DUPLICATE KEY UPDATE input_hash=VALUES(input_hash),model=VALUES(model),embedding=VALUES(embedding)`,
		[hash, model, JSON.stringify(vector), note, owner, hash]);
}

/** Ranks current embeddings for the same owner and model, omitting the queried note. */
export async function relatedNotes(owner: string, note: string, model: string, vector: readonly number[], limit: number, maxDistance?: number) {
	const table = NoteSearchMatch.table;
	const rows = await NoteSearchMatch.query()
		.where('owner', owner)
		.where('model', model)
		.where('id', '!=', note)
		.whereVectorSimilarTo('embedding', vector, { maxDistance })
		.orderBy('id')
		.limit(limit)
		.toKnex()
		.select([`${table}.id`, `${table}.title`]) as Array<{ id: string; title: string; distance: number }>;
	return rows.map(({ id, title, distance }) => ({ id, title, distance: Number(distance) }));
}
