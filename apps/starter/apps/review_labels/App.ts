import { SubApp } from '@db3.ai/app/apps';
import { ActiveRecord } from '@db3.ai/app/db';

/** Stores the feature's own note-review labels. */
class Label extends ActiveRecord.define({
	table: 'review_labels_labels',
	fields: field => ({
		id: field.ulid(),
		label: field.string({ length: 120, required: true }),
	}),
}) {}

/** Provides the feature model to any host that installs Review Labels. */
export default class App extends SubApp {
	static override models = [Label];
}
