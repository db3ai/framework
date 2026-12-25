import mount from './workspace-memo.mjs';

const choice = document.querySelector('#workspace');
const status = document.querySelector('#workspace-status');
const panel = document.querySelector('#workspace-notes');
let view;

/** Opens the selected workspace under its current owner and plugin activation. */
async function openWorkspace() {
	view?.abort();
	panel.replaceChildren();
	status.textContent = '';
	if (!choice.value) return;
	view = new AbortController();
	const { signal } = view;
	const selected = document.createElement('div');
	panel.append(selected);
	status.textContent = 'Opening Workspace Notes…';
	try {
		await mount(selected, { scope: { type: 'organization', id: choice.value }, signal });
		if (!signal.aborted) status.textContent = '';
	} catch {
		if (!signal.aborted) status.textContent = 'Workspace Notes is unavailable for this workspace.';
	}
}

/** Populates the selector from the current session's workspace directory. */
async function listWorkspaces() {
	try {
		const reply = await fetch('/api/note-workspaces', { signal: AbortSignal.timeout(10_000) });
		if (reply.status === 401) {
			status.textContent = 'Sign in to open your workspaces.';
			return;
		}
		if (!reply.ok) throw new Error('Workspace directory unavailable.');
		const { workspaces } = await reply.json();
		choice.replaceChildren(new Option('Choose a workspace', ''), ...workspaces.map(workspace => new Option(workspace.name, workspace.id)));
		choice.closest('label').hidden = workspaces.length === 0;
		status.textContent = workspaces.length ? '' : 'You have no workspaces yet.';
	} catch {
		status.textContent = 'Your workspaces could not be loaded.';
	}
}

choice.addEventListener('change', openWorkspace);
window.addEventListener('pagehide', () => view?.abort());
window.addEventListener('pageshow', event => { if (event.persisted) void openWorkspace(); });
void listWorkspaces();
