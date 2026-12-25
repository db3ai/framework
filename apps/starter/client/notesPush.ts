import { disableWebPush, enableWebPush, webPushState, type PushState } from '@db3.ai/app/push/client';
import { api } from './api';

interface Device { id: string; label: string | null; lastUsedAt: string | null }
interface DeviceSettings { publicKey: string; devices: Device[] }
interface Note { id: string; title: string }
interface ReviewReceipt { channels: { push?: 'held' } }

const worker = '/push-worker.js';
const path = '/push/devices';
const status = document.querySelector<HTMLParagraphElement>('#push-status')!;
const controls = document.querySelector<HTMLElement>('#devices')!;
const enable = document.querySelector<HTMLButtonElement>('#enable-push')!;
const disable = document.querySelector<HTMLButtonElement>('#disable-push')!;
const devices = document.querySelector<HTMLUListElement>('#device-list')!;
const notes = document.querySelector<HTMLSelectElement>('#review-note')!;
const review = document.querySelector<HTMLFormElement>('#review-form')!;
const send = document.querySelector<HTMLButtonElement>('#send-review')!;
let settings: DeviceSettings | undefined;
let state: PushState = 'unsupported';
let busy = false;

/** Removes the browser's endpoint using the current session. */
async function removeBrowser(endpoint: string): Promise<void> {
	await api(path, { endpoint }, 'DELETE');
}

/** Reflects browser capability and refreshes the safe account device projection. */
function render() {
	controls.hidden = !settings;
	enable.disabled = busy || state === 'unsupported' || state === 'denied';
	disable.disabled = busy || state !== 'on';
	send.disabled = busy || !notes.value;
	const entries = settings?.devices.map(device => {
		const item = document.createElement('li');
		item.textContent = `${device.label || 'Browser'}${device.lastUsedAt ? ' · Delivery accepted ' + new Date(device.lastUsedAt).toLocaleString() : ''}`;
		return item;
	}) ?? [];
	if (!entries.length && settings) {
		const item = document.createElement('li');
		item.textContent = 'No devices enrolled.';
		entries.push(item);
	}
	devices.replaceChildren(...entries);
}

/** Keeps operations sequential and reports errors in the page's status region. */
async function perform(action: () => Promise<string>) {
	if (busy) return;
	busy = true;
	render();
	try { status.textContent = await action(); }
	catch (error) { status.textContent = error instanceof Error ? error.message : 'Device settings are unavailable.'; }
	finally { busy = false; render(); }
}

/** Loads authenticated settings and note choices and reads the current browser permission. */
async function load() {
	settings = await api<DeviceSettings>(path);
	const { notes: available } = await api<{ notes: Note[] }>('/notes');
	for (const note of available) notes.add(new Option(note.title, note.id));
	state = await webPushState(worker);
	if (state === 'denied') return 'Notifications are blocked in your browser settings.';
	if (state === 'unsupported') return 'Web Push is unavailable in this browser.';
	return state === 'on' ? 'This browser has a push subscription.' : 'Enable this browser to receive Notes notifications.';
}

/** Requests permission from the click and saves the resulting device for the current account. */
async function enroll() {
	if (!settings) return 'Device settings are unavailable.';
	state = await enableWebPush({
		serviceWorker: worker, publicKey: settings.publicKey,
		/** Saves the browser-issued subscription from the authenticated tab. */
		save: async subscription => { await api(path, { subscription, label: 'This browser' }); },
		remove: removeBrowser,
	});
	settings = await api<DeviceSettings>(path);
	if (state === 'denied') return 'Notifications are blocked in your browser settings.';
	return state === 'on' ? 'This browser is enrolled.' : 'This browser is waiting for notification permission.';
}

/** Forgets the current device on the server and in the browser. */
async function forget() {
	state = await disableWebPush({ serviceWorker: worker, remove: removeBrowser });
	settings = await api<DeviceSettings>(path);
	return 'Notifications are off on this browser.';
}

/** Files a review notice through the same inbox and durable channel rules as other Notes notices. */
async function sendReview() {
	const receipt = await api<ReviewReceipt>('/notifications/demo', { noteId: notes.value });
	return receipt.channels.push === 'held'
		? 'Review notice saved. A worker will send it while it is unread.'
		: 'Review notice saved to your inbox.';
}

enable.addEventListener('click', () => void perform(enroll));
disable.addEventListener('click', () => void perform(forget));
notes.addEventListener('change', render);
review.addEventListener('submit', event => {
	event.preventDefault();
	void perform(sendReview);
});
void perform(load);
