const preventFraming = {
	'Content-Security-Policy': "frame-ancestors 'none'",
};

/** Protects account settings pages and permits the merge page's identity chooser. */
export const accountPageHeaders: Readonly<Record<string, Record<string, string>>> = {
	'/auth/merge.html': {
		...preventFraming,
		'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
	},
	'/auth/sessions.html': preventFraming,
};
