import type { DocArticle } from './docs';
import current from '../content/editions/typescript-0.2.0.json' with { type: 'json' };
import patch from '../content/editions/typescript-0.1.2.json' with { type: 'json' };
import maintenance from '../content/editions/typescript-0.1.1.json' with { type: 'json' };
import previous from '../content/editions/typescript-0.1.0.json' with { type: 'json' };

/** Reviewed tag snapshots in display order. Server and generator only. */
export const archives = [current, patch, maintenance, previous].map(snapshot => ({
	version: snapshot.tag.slice('framework-'.length),
	commit: snapshot.commit,
	sha256: snapshot.sha256,
	articles: snapshot.articles as unknown as DocArticle[],
}));
