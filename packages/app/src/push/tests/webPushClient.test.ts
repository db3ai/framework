import { afterEach, describe, expect, it, vi } from 'vitest';
import { closePushNotifications } from '../client';

afterEach(() => { vi.unstubAllGlobals(); });

describe('closePushNotifications', () => {
	it('closes the open notifications with the tag on this device', async () => {
		const close = vi.fn();
		const getNotifications = vi.fn(async () => [{ close }, { close }]);
		const getRegistration = vi.fn(async () => ({ getNotifications, pushManager: {} }));
		vi.stubGlobal('navigator', { serviceWorker: { getRegistration } });
		vi.stubGlobal('PushManager', class {});
		vi.stubGlobal('Notification', { permission: 'granted' });

		expect(await closePushNotifications('/push-worker.js', 'chat:1')).toBe(2);
		expect(getRegistration).toHaveBeenCalledWith('/push-worker.js');
		expect(getNotifications).toHaveBeenCalledWith({ tag: 'chat:1' });
		expect(close).toHaveBeenCalledTimes(2);
	});

	it('does nothing where the browser has no push', async () => {
		expect(await closePushNotifications('/push-worker.js', 'chat:1')).toBe(0);
	});
});
