/** How the first bytes of an uploaded file are checked before anything is stored. */
type Signature = 'png' | 'jpeg' | 'webp' | 'gif' | 'pdf' | 'zip' | 'ole' | 'text' | 'isoMedia' | 'ebml';

/** One kind of file an upload can accept. */
export interface MediaUploadType {
	/** Lower-case extensions, without the dot, a file name may end in. */
	extensions: readonly string[];
	/** MIME type the file is stored with; never the one the browser declared. */
	mimeType: string;
	/** Short name used in refusals, such as "Word". */
	label: string;
	/** Check run on the first bytes. Text is also checked to be UTF-8 without NUL bytes to the end. */
	signature: Signature;
	/** Images are decoded and written again, which drops location data and anything hidden after the image. */
	image?: true;
}

/**
 * Every kind of file the framework can take in an upload, by name. A route or caller picks the
 * names it accepts; nothing else gets through.
 */
export const MEDIA_UPLOAD_TYPES = {
	png: { extensions: ['png'], mimeType: 'image/png', label: 'PNG', signature: 'png', image: true },
	jpeg: { extensions: ['jpg', 'jpeg'], mimeType: 'image/jpeg', label: 'JPEG', signature: 'jpeg', image: true },
	webp: { extensions: ['webp'], mimeType: 'image/webp', label: 'WebP', signature: 'webp', image: true },
	gif: { extensions: ['gif'], mimeType: 'image/gif', label: 'GIF', signature: 'gif', image: true },
	pdf: { extensions: ['pdf'], mimeType: 'application/pdf', label: 'PDF', signature: 'pdf' },
	docx: { extensions: ['docx'], mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', label: 'Word', signature: 'zip' },
	doc: { extensions: ['doc'], mimeType: 'application/msword', label: 'Word 97', signature: 'ole' },
	xlsx: { extensions: ['xlsx'], mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', label: 'Excel', signature: 'zip' },
	xls: { extensions: ['xls'], mimeType: 'application/vnd.ms-excel', label: 'Excel 97', signature: 'ole' },
	csv: { extensions: ['csv'], mimeType: 'text/csv', label: 'CSV', signature: 'text' },
	tsv: { extensions: ['tsv'], mimeType: 'text/tab-separated-values', label: 'TSV', signature: 'text' },
	markdown: { extensions: ['md', 'markdown'], mimeType: 'text/markdown', label: 'Markdown', signature: 'text' },
	text: { extensions: ['txt'], mimeType: 'text/plain', label: 'text', signature: 'text' },
	mp4: { extensions: ['mp4', 'm4v'], mimeType: 'video/mp4', label: 'MP4', signature: 'isoMedia' },
	mov: { extensions: ['mov', 'qt'], mimeType: 'video/quicktime', label: 'QuickTime', signature: 'isoMedia' },
	webm: { extensions: ['webm'], mimeType: 'video/webm', label: 'WebM', signature: 'ebml' },
} as const satisfies Record<string, MediaUploadType>;

/** Name of a kind of file an upload can accept. */
export type MediaUploadTypeName = keyof typeof MEDIA_UPLOAD_TYPES;

/** Images people attach, such as screenshots. */
export const IMAGE_UPLOAD_TYPES = ['png', 'jpeg', 'webp', 'gif'] as const satisfies readonly MediaUploadTypeName[];

/** Documents and spreadsheets: Word, PDF, Excel, CSV, Markdown and plain text. */
export const DOCUMENT_UPLOAD_TYPES = ['pdf', 'docx', 'doc', 'xlsx', 'xls', 'csv', 'tsv', 'markdown', 'text'] as const satisfies readonly MediaUploadTypeName[];

/** Videos people film or export: MP4, QuickTime (.mov, what iPhones record) and WebM. Stored as they arrive; nothing decodes them. */
export const VIDEO_UPLOAD_TYPES = ['mp4', 'mov', 'webm'] as const satisfies readonly MediaUploadTypeName[];

/** Bytes of the first part of a file read to check its signature. */
export const UPLOAD_SIGNATURE_BYTES = 12;

/**
 * Finds the accepted kind a file name says it is.
 *
 * @param name - File name as sent.
 * @param accepted - Kinds the caller takes.
 * @returns The kind, or undefined when the extension is not one of them.
 */
export function mediaUploadType(name: string, accepted: readonly MediaUploadTypeName[]): MediaUploadType | undefined {
	const found = mediaUploadTypeName(name, accepted);
	return found && MEDIA_UPLOAD_TYPES[found];
}

/**
 * Finds the name of the accepted kind a file name says it is, such as `mov`.
 *
 * @param name - File name as sent.
 * @param accepted - Kinds the caller takes.
 * @returns The kind's name, or undefined when the extension is not one of them.
 */
export function mediaUploadTypeName(name: string, accepted: readonly MediaUploadTypeName[]): MediaUploadTypeName | undefined {
	const extension = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
	if (!extension) return;
	return accepted.find(type => (MEDIA_UPLOAD_TYPES[type].extensions as readonly string[]).includes(extension));
}

/**
 * The `accept` list a file picker uses for some kinds, such as `.png,.jpg,…`.
 *
 * @param accepted - Kinds the upload takes.
 * @returns Comma-separated extensions with dots.
 */
export function mediaUploadAccept(accepted: readonly MediaUploadTypeName[]): string {
	return accepted.flatMap(type => MEDIA_UPLOAD_TYPES[type].extensions.map(extension => `.${extension}`)).join(',');
}

/**
 * Whether a file's first bytes are what its kind must start with. A renamed file is caught here,
 * before any of it is stored.
 *
 * @param type - Kind the name claims.
 * @param head - Up to {@link UPLOAD_SIGNATURE_BYTES} first bytes; fewer only when the file is shorter.
 */
export function matchesUploadSignature(type: MediaUploadType, head: Buffer): boolean {
	const starts = (...bytes: number[]) => head.length >= bytes.length && bytes.every((byte, index) => head[index] === byte);
	switch (type.signature) {
		case 'png': return starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
		case 'jpeg': return starts(0xff, 0xd8, 0xff);
		case 'webp': return head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
		case 'gif': return ['GIF87a', 'GIF89a'].includes(head.subarray(0, 6).toString('latin1'));
		case 'pdf': return head.subarray(0, 5).toString('latin1') === '%PDF-';
		case 'zip': return starts(0x50, 0x4b, 0x03, 0x04);
		case 'ole': return starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
		case 'text': return head.length > 0 && !head.includes(0);
		// MP4 and QuickTime are boxes: a 4-byte size, then a 4-byte type. Files start with `ftyp`;
		// older QuickTime files start straight with a movie, data, padding or preview box.
		case 'isoMedia': return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(head.subarray(4, 8).toString('latin1'));
		case 'ebml': return starts(0x1a, 0x45, 0xdf, 0xa3);
	}
}
