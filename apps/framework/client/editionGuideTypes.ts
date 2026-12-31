/** Identifiers shared by edition routes, previews, and search. */
export type FrameworkLanguage = 'typescript' | 'go' | 'rust' | 'python';

/** A stable heading inside a guide section. */
export interface EditionTopic {
	id: string;
	title: string;
	depth: 2 | 3;
}

/** A guide section compiled from the edition's authored Markdown. */
export interface EditionSection {
	id: string;
	title: string;
	description: string;
	topics: EditionTopic[];
	html: string;
	markdown: string;
}

/** One immutable guide source or published framework version. */
export interface EditionRelease {
	language: FrameworkLanguage;
	label: string;
	version: string;
	versionLabel: string;
	source: string;
	sha256: string;
	preview: boolean;
	sections: EditionSection[];
}

/** A guide page resolved against the finite edition catalogue. */
export interface EditionPage {
	release: EditionRelease;
	section: EditionSection;
}
