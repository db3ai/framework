/**
 * A PDF for the browser's own viewer: refuses bytes that do not start like a PDF, and labels
 * them `application/pdf` whatever the route said, so the browser shows them as a PDF and never
 * as a page that could run script.
 *
 * @param bytes - The file as read.
 */
export async function pdfBlob(bytes: Blob): Promise<Blob> {
	const start = new TextDecoder().decode(await bytes.slice(0, 1024).arrayBuffer());
	if (!start.includes('%PDF-')) throw new Error('This file is not a PDF.');
	return new Blob([bytes], { type: 'application/pdf' });
}
