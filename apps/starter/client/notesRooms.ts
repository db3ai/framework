import { createApp } from 'vue';
import CollaborationDemo from './CollaborationDemo.vue';
import { api } from './api';
import './style.css';

type Viewer = { id: string; name: string };

/** Starts the same room view in a standalone page served by each edition. */
async function mountRoomPage() {
	const container = document.getElementById('notes-rooms');
	if (!container) return;
	const { user } = await api<{ user: Viewer | null }>('/me').catch(() => ({ user: null }));
	createApp(CollaborationDemo, { user }).mount(container);
}

void mountRoomPage();
