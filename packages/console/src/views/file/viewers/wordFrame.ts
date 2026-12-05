/**
 * Inside the Word viewer's sandbox frame: draws a .docx as pages with docx-preview, then keeps
 * what it drew harmless however the document was written: no event attributes, frames or
 * forms, links only to web pages, email or places in the document, pictures only from it.
 */
import { renderAsync } from 'docx-preview';
import { serveSandbox } from '../sandbox/serveSandbox';

serveSandbox(async bytes => {
	await renderAsync(bytes, document.body, document.body, { useBase64URL: true, renderAltChunks: false, renderComments: false, experimental: false });
	for (const element of document.body.querySelectorAll('*')) {
		for (const attribute of [...element.attributes]) if (/^on/i.test(attribute.name) || attribute.name === 'srcdoc') element.removeAttribute(attribute.name);
		if (/^(script|iframe|object|embed|frame|base|meta|link|form)$/i.test(element.tagName)) { element.remove(); continue; }
		const href = element.getAttribute('href');
		if (href !== null) {
			// A srcdoc frame takes the app page's base URL, so a bare #bookmark would leave the document.
			if (href.startsWith('#')) { element.setAttribute('href', `about:srcdoc${href}`); element.setAttribute('target', '_self'); }
			else if (/^(https?:|mailto:)/i.test(href.trim())) { element.setAttribute('target', '_blank'); element.setAttribute('rel', 'noopener noreferrer'); }
			else element.removeAttribute('href');
		}
		const src = element.getAttribute('src');
		if (src !== null && !src.startsWith('data:')) element.removeAttribute('src');
	}
	return null;
});
