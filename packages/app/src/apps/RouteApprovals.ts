import { AppRouteApproval } from './AppRouteApproval';
import { AppRouteError, type AppRouteNeedsApproval } from './AppRouteError';
import { callAppRoute } from './callAppRoute';
import type { Apps } from './Apps';
import type { AppRouteCall } from './contracts';

/** An approval as callers and pages see it. */
export interface AppRouteApprovalData {
	id: string;
	appId: string;
	/** The call, such as `POST /organizations/O1/environments/E1/deploy`. */
	request: string;
	/** What the route does, from its summary. */
	summary: string | null;
	why: string;
	scope: string;
	requestedBy: string;
	requester: Record<string, unknown>;
	body: unknown;
	state: 'pending' | 'deciding' | 'approved' | 'declined' | 'failed';
	decidedBy: string | null;
	decidedAt: string | null;
	/** The route's answer once approved, or its refusal when it failed. */
	result: unknown;
	createdAt: string | null;
}

/** Calls that can't wait: a file or a secret would have to be kept. */
const waits = (call: AppRouteCall) => !call.route.upload && !call.route.download && !call.route.secretInput;

/**
 * Route calls waiting for a person. A guard throws `AppRouteNeedsApproval`; the router (or an AI
 * tool) keeps the call here instead of refusing it. A person who may make the call approves it, and
 * it runs as them, through every guard and input check, exactly as if they had made it; or they
 * decline it. Hosts list approvals by scope in their own pages and routes, and hear decisions
 * through `onRequested` and `onDecided`, such as to show a card where the AI asked and tell it the answer.
 */
export class RouteApprovals {
	readonly #apps: Apps;
	readonly #requested = new Set<(approval: AppRouteApprovalData) => void | Promise<void>>();
	readonly #decided = new Set<(approval: AppRouteApprovalData) => void | Promise<void>>();

	/** @param apps - The apps whose routes approvals run. */
	constructor(apps: Apps) {
		this.#apps = apps;
	}

	/**
	 * Keeps a refused call as an approval, or rethrows the refusal when the call can't wait.
	 * @param call - The call a guard refused, with its body.
	 * @param refusal - The guard's refusal.
	 */
	async request(call: AppRouteCall & { body: unknown }, refusal: AppRouteNeedsApproval): Promise<AppRouteApprovalData> {
		if (!waits(call)) throw refusal;
		const { id, ...requester } = call.actor;
		const record = await AppRouteApproval.create({
			appId: call.appId, method: call.route.method, path: call.route.path, params: { ...call.params }, query: { ...call.query }, body: call.body ?? null,
			scope: refusal.scope, requestedBy: id, requester, why: refusal.message.slice(0, 500), state: 'pending',
		}).save();
		const data = this.#data(record);
		for (const listener of this.#requested) await listener(data);
		return data;
	}

	/** Approvals in a scope, newest first, waiting ones only unless `state` says otherwise. */
	async list(scope: string, state: AppRouteApprovalData['state'] | 'all' = 'pending', limit = 50): Promise<AppRouteApprovalData[]> {
		const query = AppRouteApproval.where({ scope, ...state === 'all' ? {} : { state } }).orderBy('id', 'desc').limit(Math.min(Math.max(limit, 1), 200));
		return (await query.all()).map(record => this.#data(record));
	}

	/** One approval in a scope; 404 for any other. */
	async find(scope: string, id: string): Promise<AppRouteApprovalData> {
		return this.#data(await this.#record(scope, id));
	}

	/**
	 * Approves or declines a waiting call. Approving runs it as `actor` (who must be allowed to make
	 * it); its answer, or its refusal, is kept on the approval. Each approval is decided once.
	 * @param scope - The scope the decider may act in.
	 * @param id - The approval.
	 * @param actor - The person deciding, as the host's sign-in returns them.
	 * @param approve - True to run the call, false to decline it.
	 */
	async decide(scope: string, id: string, actor: { id: string; [key: string]: unknown }, approve: boolean): Promise<AppRouteApprovalData> {
		const record = await this.#record(scope, id);
		// Claimed with one conditional update, so two people deciding at once can't both run it.
		const claimed = await AppRouteApproval.query().where({ id, state: 'pending' }).toKnex().update({ state: 'deciding', decided_by: actor.id, decided_at: new Date() });
		if (!claimed) throw new AppRouteError(409, `This was already ${record.state === 'deciding' ? 'being decided' : record.state}.`);
		let state: AppRouteApprovalData['state'] = 'declined';
		let result: unknown = null;
		if (approve) {
			const entry = this.#apps.routes().find(item => item.appId === record.appId && item.route.method === record.method && item.route.path === record.path);
			try {
				if (!entry) throw new AppRouteError(404, 'That route no longer exists.');
				result = await this.#apps.run(async () => {
					const service = this.#apps.get(record.appId);
					if (service === undefined || !await this.#apps.plugins.allows(record.appId, record.params)) throw new AppRouteError(404, 'App is unavailable.');
					const call = { appId: record.appId, route: entry.route, actor, params: record.params, query: record.query };
					await this.#apps.checkRoute(call);
					return callAppRoute(entry.route, { service, actor, params: record.params, query: record.query, body: record.body ?? {} });
				}) ?? null;
				state = 'approved';
			} catch (error) {
				if (!(error instanceof AppRouteError)) { await AppRouteApproval.query().where({ id }).toKnex().update({ state: 'pending', decided_by: null, decided_at: null }); throw error; }
				state = 'failed';
				result = { message: error.message, ...error.code ? { code: error.code } : {} };
			}
		}
		const decided = await AppRouteApproval.find(id);
		decided!.assign({ state, result });
		await decided!.save();
		const data = this.#data(decided!);
		for (const listener of this.#decided) await listener(data);
		return data;
	}

	/**
	 * Hears every decision, such as to tell the AI that asked; returns a remover.
	 * @param listener - Called with the decided approval.
	 */
	onDecided(listener: (approval: AppRouteApprovalData) => void | Promise<void>): () => void {
		this.#decided.add(listener);
		return () => { this.#decided.delete(listener); };
	}

	/**
	 * Hears every new approval, such as to show it where the AI that asked is working; returns a remover.
	 * @param listener - Called with the waiting approval.
	 */
	onRequested(listener: (approval: AppRouteApprovalData) => void | Promise<void>): () => void {
		this.#requested.add(listener);
		return () => { this.#requested.delete(listener); };
	}

	async #record(scope: string, id: string): Promise<AppRouteApproval> {
		const record = /^[0-9A-Z]{26}$/.test(id) ? await AppRouteApproval.where({ scope, id }).first() : null;
		if (!record) throw new AppRouteError(404, 'Approval not found.');
		return record;
	}

	#data(record: AppRouteApproval): AppRouteApprovalData {
		const route = this.#apps.routes().find(item => item.appId === record.appId && item.route.method === record.method && item.route.path === record.path)?.route;
		const path = record.path.replace(/:([a-zA-Z0-9_]+)/g, (_match, name: string) => record.params[name] ?? `:${name}`);
		const time = (value: Date | null) => value ? new Date(value).toISOString() : null;
		return {
			id: record.id!, appId: record.appId, request: `${record.method} ${path}`, summary: route?.summary ?? null, why: record.why, scope: record.scope,
			requestedBy: record.requestedBy, requester: record.requester, body: record.body ?? null, state: record.state as AppRouteApprovalData['state'],
			decidedBy: record.decidedBy ?? null, decidedAt: time(record.decidedAt), result: record.result ?? null, createdAt: time(record.createdAt),
		};
	}
}
