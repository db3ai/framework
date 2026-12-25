import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { prepare } from '../notes-process-fixture.mjs';

export const goFrameworkModule = 'github.com/db3ai/framework-go';
export const goFeatureModule = 'example.test/note-labels';
export const rustFeatureCrate = 'fixture-note-labels';
export const rustFeatureAlias = 'notes_labels_feature';
export const rustFeatureRegistry = 'sparse+https://db3-features.invalid/';
export const featureTable = 'note_labels_labels';
export const navigationTable = 'note_labels_navigation';
const migration = {
	initial: ['20261213220000_create_labels', `CREATE TABLE ${featureTable} (id INT NOT NULL PRIMARY KEY, label VARCHAR(120) NOT NULL) ENGINE=InnoDB`],
	navigation: ['20261213220000_create_navigation', `CREATE TABLE ${navigationTable} (id CHAR(26) NOT NULL PRIMARY KEY, badge_count BIGINT NOT NULL, mode VARCHAR(12) NOT NULL) ENGINE=InnoDB`],
	upgrade: ['20261213220001_add_colour', `ALTER TABLE ${featureTable} ADD COLUMN colour VARCHAR(24) NULL`],
};

/** Writes the same browser entry, relative chunk, stylesheet, and image into both native packages. */
async function writeFeature(directory, fixture, version) {
	const { id, name, apiVersion, client, label, accent } = fixture;
	const files = {
		'db3.feature.json': JSON.stringify({ id, name, version, apiVersion, client }) + '\n',
		[client.entry]: `import { caption, release } from './chunks/data.mjs';

/** Loads the current owner's notes and renders the packaged label view. */
export default async function mount(container, { path, signal }) {
	const response = await fetch('/api/notes', { signal });
	if (!response.ok) throw new Error('Notes are unavailable.');
	const { notes } = await response.json();
	const title = document.createElement('h2');
	title.className = 'fixture-label';
	title.textContent = path === 'history' ? 'Label history' : caption;
	const detail = document.createElement('p');
	detail.textContent = release + ' · ' + notes.length + ' owned note';
	const image = document.createElement('img');
	image.alt = 'Label marker';
	image.src = new URL('./dot.png', import.meta.url);
	container.append(title, detail, image);
	return () => document.dispatchEvent(new Event('db3-fixture-label-disposed'));
}
`,
		[client.styles[0]]: `.fixture-label { color: ${accent}; }\n`,
		[client.files[0]]: `export const caption = ${JSON.stringify(label)};\nexport const release = ${JSON.stringify(version)};\n`,
		[client.files[1]]: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8SEAAAAASUVORK5CYII=', 'base64'),
	};
	for (const [name, data] of Object.entries(files)) {
		const file = join(directory, name);
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, data);
	}
}

/** Creates package assets shared by the versioned migration plans. */
function migrations(fixture, version) {
	const initial = [migration.initial, migration.navigation];
	return version === fixture.baseline ? initial : [...initial, migration.upgrade];
}

/** Creates two independent module releases in a standard file-backed Go proxy. */
export async function writeGoFeatureProxy(root, fixture, frameworkVersion, goVersion, env) {
	const proxy = join(root, 'feature-go-proxy');
	const versions = [fixture.baseline, fixture.upgrade];
	const destination = join(proxy, goFeatureModule, '@v');
	const archive = join(root, 'module-zip');
	prepare('Build the local Go module archiver', 'go', ['build', '-o', archive, fileURLToPath(new URL('moduleZip.go', import.meta.url))], root, env);
	await mkdir(destination, { recursive: true });
	await writeFile(join(destination, 'list'), versions.map(version => 'v' + version).join('\n') + '\n');
	for (const version of versions) {
		const source = join(root, 'go-feature-' + version);
		const release = 'v' + version;
		await mkdir(source);
		await writeFeature(source, fixture, version);
		const mod = `module ${goFeatureModule}\n\ngo ${goVersion}\n\nrequire ${goFrameworkModule} v${frameworkVersion}\n`;
		await writeFile(join(source, 'go.mod'), mod);
		await writeFile(join(source, 'labels.go'), `package labels

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"${goFrameworkModule}/apps"
	"${goFrameworkModule}/db/migrations"
	"${goFrameworkModule}/queue"
	"${goFrameworkModule}/scheduler"
)

// Definition declares the note label schema installed by the host catalogue.
func Definition() apps.Definition {
	icon := "◎"
	job := queue.JobType{Name: "${fixture.inventory.job}", Version: 1}
	return apps.Definition{
		Manifest: apps.Manifest{ID: "${fixture.id}", Name: "${fixture.name}", Version: "${version}", APIVersion: ${fixture.apiVersion},
			Icon: &icon, Description: "${fixture.inventory.description}"},
		Models: []apps.ModelDescription{{Name: "${fixture.inventory.model.name}", Table: "${navigationTable}"}},
		Jobs: []queue.JobType{job},
		JobHandlers: map[queue.JobType]apps.JobHandler{job: {Run: refreshLabels}},
		Schedules: []scheduler.Definition{{Name: job.Name, Queue: "default", Job: job, Cadence: scheduler.Hourly()}},
		Navigation: viewerNavigation,
		Migrations: []migrations.Set{migrations.MustDefine("apps/${fixture.id}", []migrations.Migration{
${migrations(fixture, version).map(([id, sql]) => `			{ID: "${id}", Phase: migrations.Expand, Up: []string{${JSON.stringify(sql)}}},`).join('\n')}
		})},
	}
}

// refreshLabels counts the stored viewer settings through the admitted host database.
func refreshLabels(ctx context.Context, application apps.JobContext, delivery queue.Job) error {
	var count int64
	if err := application.Database.QueryRowContext(ctx, "SELECT COUNT(*) FROM ${navigationTable}").Scan(&count); err != nil {
		return err
	}
	_, err := fmt.Printf("Note Labels ${version} refreshed %d viewer settings for %s.\\n", count, delivery.ID)
	return err
}

// viewerNavigation reads only the current actor's navigation settings from the feature's table.
func viewerNavigation(ctx context.Context, viewer apps.NavigationContext) (*apps.Navigation, error) {
	var count int64
	var mode string
	err := viewer.Database.QueryRowContext(ctx, "SELECT badge_count, mode FROM ${navigationTable} WHERE id=?", viewer.ActorID).Scan(&count, &mode)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	switch mode {
	case "declared":
		return nil, nil
	case "hidden":
		return nil, apps.ErrNavigationHidden
	case "failing":
		return nil, errors.New("private navigation provider detail")
	}
	badge := &apps.NavigationBadge{Count: count, Label: fmt.Sprintf("%d assigned labels", count)}
	description := "Labels assigned to you"
	if viewer.Scope.Type == "organization" {
		description = "Labels in this workspace"
	}
	return &apps.Navigation{Badge: badge, Description: &description, Items: []apps.AppMenuItem{
		{ID: "overview", Label: "Labels overview", Path: "", Badge: badge},
		{ID: "history", Label: "Label history", Path: "history"},
	}}, nil
}
`);
		await writeFile(join(destination, release + '.mod'), mod);
		await writeFile(join(destination, release + '.info'), JSON.stringify({ Version: release, Time: '2026-12-13T22:00:00Z' }));
		prepare('Archive the Go feature', archive, [source, join(destination, release + '.zip'), goFeatureModule + '@' + release], root, env);
	}
	return pathToFileURL(proxy).href;
}

/** Writes Cargo archives and their checksummed index without connecting to a registry. */
export async function writeRustFeatureRegistry(root, fixture, frameworkVersion) {
	const registry = join(root, 'feature-cargo-registry');
	const indexDirectory = join(registry, 'index', 'fi', 'xt');
	await mkdir(indexDirectory, { recursive: true });
	const entries = [];
	for (const version of [fixture.baseline, fixture.upgrade]) {
		const folder = `${rustFeatureCrate}-${version}`;
		const source = join(root, folder);
		await mkdir(join(source, 'src'), { recursive: true });
		await writeFeature(source, fixture, version);
		await writeFile(join(source, 'Cargo.toml'), `[package]
name = "${rustFeatureCrate}"
version = "${version}"
edition = "2021"

[package.metadata.db3]
app = true

[dependencies.db3-app]
version = "=${frameworkVersion}"
default-features = false
`);
		await writeFile(join(source, 'src', 'lib.rs'), `use std::sync::Arc;
use db3_app::apps::{ActionDefinition, AppDefinition, AppManifest, AppMenuItem, JobDefinition, ModelDefinition, Navigation, NavigationBadge, NavigationContext, NavigationDecision, ScheduleDefinition};
use db3_app::db::migrations::{Migration, MigrationScope, MigrationSet};
use db3_app::db::fields::{IntegerField, StringField, UlidField};
use db3_app::db::{Field, Model, Value};
use db3_app::http::{Method, Response};
use db3_app::queue::JobOutcome;

/// Declares the note label schema installed by the host catalogue.
pub fn definition() -> Result<AppDefinition, Box<dyn std::error::Error>> {
	let mut app = AppDefinition::new(AppManifest::new("${fixture.id}", "${fixture.name}", "${version}")?);
	app.manifest.api_version = ${fixture.apiVersion};
	app.manifest.icon = Some("◎".into());
	app.manifest.description = Some("${fixture.inventory.description}".into());
	let navigation = Model::new("${navigationTable}", "id", vec![
		Field::new("id", UlidField::default()),
		Field::new("badge_count", IntegerField::default().big(true)),
		Field::new("mode", StringField::new(12)),
	])?;
	app.models.push(ModelDefinition::new("${fixture.inventory.model.name}", navigation.clone()));
	app.jobs.push(refresh_job(Arc::clone(&navigation)));
	app.schedules.push(ScheduleDefinition::hourly("refresh", "refresh", 1));
	app.actions.push(ActionDefinition::new(Method::Get, "labels", "about", |_, _| async {
		Ok(Response::json(200, r#"{"name":"Note Labels"}"#))
	})?);
	app.navigation = Some(Arc::new(move |viewer| {
		let model = Arc::clone(&navigation);
		Box::pin(viewer_navigation(model, viewer))
	}));
	app.migrations = Some(MigrationSet::new(
		MigrationScope::new("${fixture.id}")?, "${version}".parse()?,
		vec![
${migrations(fixture, version).map(([id, sql]) => `			Migration::expand("${id}", ${JSON.stringify(sql)}.as_bytes().to_vec(), None)?,`).join('\n')}
		],
	)?);
	Ok(app)
}

/// Counts the stored viewer settings of the loaded feature release.
fn refresh_job(model: Arc<Model>) -> JobDefinition {
	JobDefinition::new("refresh", 1).handle(move |context| {
		let model = Arc::clone(&model);
		async move {
			let database = match context.app.db().await {
				Ok(database) => database,
				Err(error) => return JobOutcome::Retry(error.to_string()),
			};
			match model.query(&database).count().await {
				Ok(count) => {
					println!("Note Labels ${version} refreshed {count} viewer settings for {}.", context.delivery.record.id);
					JobOutcome::Success
				}
				Err(error) => JobOutcome::Retry(error.to_string()),
			}
		}
	})
}

/// Reads only the current actor's navigation settings from the feature's table.
async fn viewer_navigation(
	model: Arc<Model>, viewer: NavigationContext<'_>,
) -> Result<NavigationDecision, Box<dyn std::error::Error + Send + Sync>> {
	let Some(row) = model.query(viewer.database).where_eq("id", Value::Text(viewer.actor_id.into()))?.first().await? else {
		return Ok(NavigationDecision::Declared);
	};
	match row.get("mode")? {
		Some(Value::Text(mode)) if mode == "declared" => return Ok(NavigationDecision::Declared),
		Some(Value::Text(mode)) if mode == "hidden" => return Ok(NavigationDecision::Hidden),
		Some(Value::Text(mode)) if mode == "failing" => return Err("private navigation provider detail".into()),
		_ => {}
	}
	let Some(Value::Integer(count)) = row.get("badge_count")? else { return Err("missing label count".into()); };
	let count = u64::try_from(*count)?;
	let badge = NavigationBadge { count, label: format!("{count} assigned labels") };
	let description = if viewer.scope.is_some_and(|scope| scope.kind == "organization") {
		"Labels in this workspace"
	} else {
		"Labels assigned to you"
	};
	Ok(NavigationDecision::Show(Navigation {
		badge: Some(badge.clone()), description: Some(description.into()),
		items: vec![
			AppMenuItem { id: "overview".into(), label: "Labels overview".into(), path: "".into(), badge: Some(badge), description: None },
			AppMenuItem { id: "history".into(), label: "Label history".into(), path: "history".into(), badge: None, description: None },
		],
	}))
}
`);
		const archive = join(registry, folder + '.crate');
		prepare('Archive the Cargo feature', 'tar', ['-czf', archive, '-C', root, folder], root,
			{ ...process.env, COPYFILE_DISABLE: '1' });
		entries.push({
			name: rustFeatureCrate, vers: version, yanked: false, features: {},
			cksum: createHash('sha256').update(await readFile(archive)).digest('hex'),
			deps: [{
				name: 'db3-app', req: '=' + frameworkVersion, features: [], optional: false, default_features: false,
				target: null, kind: 'normal', registry: 'https://github.com/rust-lang/crates.io-index',
			}],
		});
	}
	await writeFile(join(indexDirectory, rustFeatureCrate), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
	return registry;
}

/** Reuses cached public Cargo dependencies while confining all new registry state to this fixture. */
export async function fixtureCargoHome(root) {
	const home = join(root, 'cargo-home');
	const cache = process.env.CARGO_HOME || join(homedir(), '.cargo');
	for (const part of ['src', 'cache', 'index']) {
		const source = join(cache, 'registry', part);
		const target = join(home, 'registry', part);
		await mkdir(target, { recursive: true });
		for (const entry of await readdir(source)) {
			await symlink(join(source, entry), join(target, entry), 'dir');
		}
	}
	return home;
}
