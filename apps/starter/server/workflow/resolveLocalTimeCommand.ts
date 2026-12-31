import { defineCommand } from '@db3.ai/app/cli';
import { calendarDateInTimeZone, zonedDateTimeToIso } from '@db3.ai/pure/dates';

/** Reports a proposed Notes schedule without opening the application or queuing work. */
export const resolveLocalTimeCommand = defineCommand({
	name: 'notes:resolve-local-time',
	description: 'Resolve a local Notes schedule in a named timezone.',
	parameters: [{ name: 'local-datetime', required: true }, { name: 'timezone', required: true }, { name: 'policy' }],
	needsApp: false,
	/** Resolves an exact UTC instant and its calendar day in the requested timezone. */
	handle(parameters) {
		const policy = parameters.policy ?? 'reject';
		if (policy !== 'reject' && policy !== 'earlier' && policy !== 'later' && policy !== 'compatible') {
			throw new RangeError('Choose a local time policy of reject, earlier, later or compatible.');
		}
		const timezone = parameters.timezone!;
		const instant = zonedDateTimeToIso(parameters['local-datetime']!, timezone, policy);
		return { instant, calendarDate: calendarDateInTimeZone(new Date(instant), timezone) };
	},
});
