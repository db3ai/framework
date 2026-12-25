import { createAgentConversation, type AgentClientState, type AgentConversationClient, type AgentRunState } from '@db3.ai/app/ai/client';
import { noteAssistantHttp, noteAssistantSocket, notesJson, NotesRequestError } from './noteAssistantTransport';
import { NoteAssistantTimeline } from './noteAssistantTimeline';

interface SavedConversation { id: string; title: string | null }

const idFormat = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const locationParams = new URL(location.href).searchParams;
const noteId = locationParams.get('note') ?? '';
const collection = '/api/notes/' + encodeURIComponent(noteId) + '/conversation';
const session = new AbortController();
const socket = noteAssistantSocket();
const title = element('note-title');
const error = element('error');
const assistant = element('assistant');
const conversations = element<HTMLSelectElement>('conversations');
const newConversation = element<HTMLButtonElement>('new-conversation');
const connection = element('connection');
const runState = element('run-state');
const older = element<HTMLButtonElement>('older');
const timeline = new NoteAssistantTimeline(element<HTMLOListElement>('timeline'));
const question = element<HTMLTextAreaElement>('question');
const send = element<HTMLButtonElement>('send');
const retry = element<HTMLButtonElement>('retry-send');
const stop = element<HTMLButtonElement>('stop');
let saved: SavedConversation[] = [];
let current = '';
let client: AgentConversationClient | undefined;
let detach: (() => void) | undefined;
let pendingText = '';
let stopping = false;
let olderLoading = false;
let closing = false;

/** Resolves an element defined by the shared Notes assistant page. */
function element<T extends HTMLElement = HTMLElement>(id: string): T {
	const result = document.getElementById(id);
	if (!result) throw new Error(`Missing Notes assistant control ${id}.`);
	return result as T;
}

/** Reads the saved conversation summaries through the current note owner's session. */
async function loadSaved(): Promise<void> {
	const result = await notesJson(collection, { signal: session.signal });
	if (!result || typeof result !== 'object' || !('conversations' in result) || !Array.isArray(result.conversations)) {
		throw new Error('The saved conversations could not be loaded.');
	}
	saved = result.conversations.filter((item: unknown): item is SavedConversation =>
		Boolean(item && typeof item === 'object' && 'id' in item && typeof item.id === 'string' &&
			idFormat.test(item.id) && 'title' in item && (item.title === null || typeof item.title === 'string')));
	renderSelections();
}

/** Retains a readable selection even for a bookmarked conversation outside the recent list. */
function renderSelections(): void {
	const options = saved.map(item => new Option(item.title || 'Untitled conversation', item.id));
	if (!current) options.unshift(new Option(options.length ? 'Choose a saved conversation' : 'No saved conversations', ''));
	else if (!saved.some(item => item.id === current)) options.unshift(new Option('Current conversation', current));
	conversations.replaceChildren(...options);
	conversations.value = current;
}

/** Keeps the URL suitable for refresh, bookmarks and recovering a response after a restart. */
function remember(id: string): void {
	current = id;
	const url = new URL(location.href);
	if (id) url.searchParams.set('conversation', id);
	else url.searchParams.delete('conversation');
	history.replaceState(null, '', url);
	renderSelections();
}

/** Presents connection and run states independently from the conversation text. */
function render(state: Readonly<AgentClientState>): void {
	const snapshot = state.snapshot;
	const run = snapshot?.run;
	if (state.connection === 'denied') {
		clearPrivateView('This conversation is unavailable. Return to Notes to sign in or choose another note.');
		return;
	}
	timeline.render(snapshot);
	connection.textContent = ({
		idle: '', connecting: 'Connecting…', connected: 'Live', disconnected: 'Reconnecting…',
	})[state.connection];
	const queued = snapshot?.queued ?? 0;
	const activity = snapshot?.activity?.label ?? '';
	const attention = snapshot?.attention;
	const status = !active(run) && attention?.kind === 'input'
		? attention.note || 'Needs your input.'
		: activity;
	runState.textContent = queued ? `${status || 'Queued'} · ${queued} waiting` : status;
	older.hidden = snapshot?.older === null || snapshot?.older === undefined;
	older.disabled = olderLoading || state.synchronizing;
	stop.hidden = !active(run);
	stop.disabled = stopping;
	question.disabled = Boolean(current && !snapshot && state.synchronizing);
	send.disabled = !state.canSend || question.disabled;
	retry.hidden = !state.canRetrySend;
	conversations.disabled = state.sending || conversations.options.length === 1 && !current;
	newConversation.disabled = state.sending || !current;
	const warning = run?.error?.code === 'context_length_exceeded'
		? 'The model reached its context limit. Send a shorter follow-up to continue.'
		: run?.error?.message;
	showError(state.error || warning || '');
}

/** Tests durable activity without inferring execution from a connected socket. */
function active(run: AgentRunState | null | undefined): boolean {
	return Boolean(run && ['queued', 'waiting', 'running'].includes(run.status));
}

/** Shows the public message in the page's single error region. */
function showError(message: string): void {
	error.textContent = message;
	error.hidden = !message;
}

/** Removes all private browser projections, including labels and unsent input, after access loss. */
function clearPrivateView(message: string): void {
	assistant.hidden = true;
	timeline.render(null);
	title.textContent = '';
	saved = [];
	conversations.replaceChildren();
	question.value = '';
	pendingText = '';
	socket.close();
	showError(message);
}

/** Selects an existing conversation or installs a fresh composer, releasing only the prior viewer. */
async function selectConversation(id: string): Promise<void> {
	detach?.();
	client?.dispose();
	remember(id);
	pendingText = '';
	question.value = '';
	const selection = createAgentConversation({ view: 'conversation', http: noteAssistantHttp(collection), realtime: socket });
	client = selection;
	detach = selection.onChange(render);
	if (id) {
		try { await selection.open(id); } catch { /* The viewer exposes the failure in its state. */ }
	}
	if (selection === client && !closing && !assistant.hidden) {
		question.focus();
		if (id && selection.getState().snapshot?.attention) {
			void notesJson('/api/inbox/read?noteId=' + encodeURIComponent(noteId), {
				method: 'POST', signal: session.signal, headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ subject: `ai.conversation:${id}` }),
			}).catch(() => undefined);
		}
	}
}

/** Sends a new question or retries the previous transport outcome with its original key. */
async function submitQuestion(retryPending: boolean): Promise<void> {
	const selection = client;
	if (!selection) return;
	const state = selection.getState();
	if (retryPending ? !state.canRetrySend : !state.canSend) return;
	if (!retryPending) {
		pendingText = question.value.trim();
		if (!pendingText) return;
	}
	const sent = pendingText;
	try {
		const accepted = retryPending ? await selection.retrySend() : await selection.send(sent);
		if (selection !== client || closing || assistant.hidden) return;
		const isNew = accepted.conversationId !== current;
		remember(accepted.conversationId);
		render(selection.getState());
		if (question.value.trim() === sent) question.value = '';
		pendingText = '';
		question.focus();
		if (isNew) await loadSaved();
	} catch (cause) {
		if (selection !== client || closing || assistant.hidden) return;
		if (cause instanceof NotesRequestError && [401, 403, 404].includes(cause.status)) {
			clearPrivateView('This note is unavailable. Return to Notes to sign in or choose another note.');
		} else if (!selection.getState().error) showError(cause instanceof NotesRequestError ? cause.message : 'The message could not be submitted.');
	}
}

/** Opens older canonical entries and leaves the current execution attached. */
async function loadOlder(): Promise<void> {
	const selection = client;
	if (!selection || olderLoading) return;
	olderLoading = true;
	render(selection.getState());
	try { await selection.loadOlder(); } finally {
		olderLoading = false;
		if (selection === client && !closing) render(selection.getState());
	}
}

/** Stops saved execution explicitly and refreshes its acknowledged state. */
async function stopConversation(): Promise<void> {
	const selection = client;
	if (!selection || stopping) return;
	stopping = true;
	render(selection.getState());
	try { await selection.stop(); } catch { /* The viewer exposes the failure in its state. */ } finally {
		stopping = false;
		if (selection === client && !closing) render(selection.getState());
	}
}

/** Bootstraps only with a valid note and reopens the most recent saved conversation by default. */
async function openPage(): Promise<void> {
	try {
		if (!idFormat.test(noteId)) {
			showError('Open the assistant from a saved note.');
			return;
		}
		const note = await notesJson('/api/notes/' + encodeURIComponent(noteId), { signal: session.signal });
		if (!note || typeof note !== 'object' || !('note' in note) || !note.note ||
			typeof note.note !== 'object' || !('title' in note.note) || typeof note.note.title !== 'string') {
			throw new Error('The note could not be loaded.');
		}
		await loadSaved();
		title.textContent = note.note.title;
		assistant.hidden = false;
		const bookmark = locationParams.get('conversation') ?? '';
		await selectConversation(idFormat.test(bookmark) ? bookmark : saved[0]?.id ?? '');
	} catch (cause) {
		if (closing) return;
		const denied = cause instanceof NotesRequestError && [401, 403, 404].includes(cause.status);
		clearPrivateView(denied ? 'This note is unavailable. Return to Notes to sign in or choose another note.'
			: 'The Notes assistant could not be opened.');
	}
}

element<HTMLFormElement>('composer').addEventListener('submit', event => { event.preventDefault(); void submitQuestion(false); });
conversations.addEventListener('change', () => { if (conversations.value) void selectConversation(conversations.value); });
newConversation.addEventListener('click', () => { void selectConversation(''); });
retry.addEventListener('click', () => { void submitQuestion(true); });
stop.addEventListener('click', () => { void stopConversation(); });
older.addEventListener('click', () => { void loadOlder(); });
window.addEventListener('pagehide', () => {
	closing = true;
	session.abort();
	detach?.();
	client?.dispose();
	socket.close();
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
void openPage();
