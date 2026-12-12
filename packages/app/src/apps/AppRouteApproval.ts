import { ActiveRecord, type FieldBuilder } from '../db';
import type { AppRouteApprovalChoice } from './AppRouteError';

/**
 * One route call waiting for a person, kept until someone approves or declines it. It holds the
 * call as it was made (route, parameters, query and body), who asked and why it needs a person.
 * Approving runs that same call as the person who approves. See RouteApprovals.
 */
export class AppRouteApproval extends ActiveRecord {
	static override table = 'db3_route_approvals';

	/** Defines the call, the request and the decision. */
	static override fields(field: FieldBuilder) {
		return {
			id: field.ulid(),
			appId: field.string({ column: 'app_id', required: true, length: 48 }),
			method: field.string({ required: true, length: 8 }),
			path: field.string({ required: true, length: 255 }),
			params: field.json<Record<string, string>>({ required: true }),
			query: field.json<Record<string, unknown>>({ required: true }),
			body: field.json<unknown>(),
			/** Who may see and decide it, as the host's guard named it, such as an organization id. */
			scope: field.string({ required: true, length: 120, index: true }),
			requestedBy: field.string({ column: 'requested_by', required: true, length: 120 }),
			/** The rest of the requesting actor, such as `{ via: 'mcp', client: 'Claude' }`. */
			requester: field.json<Record<string, unknown>>({ required: true }),
			/** Why it needs a person, from the guard. */
			why: field.string({ required: true, length: 500 }),
			/** Body fields the person may change before approving (AppRouteApprovalChoice). */
			choices: field.json<AppRouteApprovalChoice[]>(),
			state: field.string({ required: true, length: 10, index: true }),
			decidedBy: field.string({ column: 'decided_by', length: 120 }),
			decidedAt: field.timestamp({ column: 'decided_at' }),
			/** What the route answered, or the refusal it gave, once approved. */
			result: field.json<unknown>(),
			createdAt: field.timestamp({ column: 'created_at', auto: 'create' }),
		};
	}
	declare id: string | null;
	declare appId: string;
	declare method: string;
	declare path: string;
	declare params: Record<string, string>;
	declare query: Record<string, unknown>;
	declare body: unknown;
	declare scope: string;
	declare requestedBy: string;
	declare requester: Record<string, unknown>;
	declare why: string;
	declare choices: AppRouteApprovalChoice[] | null;
	declare state: string;
	declare decidedBy: string | null;
	declare decidedAt: Date | null;
	declare result: unknown;
	declare createdAt: Date | null;
}
