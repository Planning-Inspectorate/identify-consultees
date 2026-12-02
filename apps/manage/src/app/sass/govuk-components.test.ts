import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Guards app/sass/govuk-components.scss, the list of GOV.UK Frontend components whose CSS the
 * service ships. A page that uses a component missing from it renders unstyled, and nothing
 * else notices - so this reads every template, script and macro dependency the service
 * renders and fails, naming the files, when one needs a component the list leaves out.
 */

const require = createRequire(import.meta.url);
const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const govukDir = path.dirname(require.resolve('govuk-frontend'));
const coreDistDir = path.dirname(require.resolve('@planning-inspectorate/core'));

const COMPONENTS_DIR = path.join(govukDir, 'components');
const SCSS = readFileSync(path.join(srcDir, 'app', 'sass', 'govuk-components.scss'), 'utf8');

/** Every component GOV.UK Frontend ships - a directory under components/ with a template. */
const ALL_COMPONENTS = readdirSync(COMPONENTS_DIR).filter((name) =>
	existsSync(path.join(COMPONENTS_DIR, name, 'template.njk'))
);

/** The components the list ships: each `@use '…/govuk/components/<name>'`. */
const SHIPPED = [...SCSS.matchAll(/^@use '[^']*\/govuk\/components\/([a-z-]+)';$/gm)].map((match) => match[1]);

/** Markup and scripts the service renders: its own, plus core's header and footer. */
function renderedSources(): string[] {
	const files: string[] = [];
	for (const [root, pattern] of [
		[path.join(srcDir, 'app'), /\.(njk|ts|js|mjs)$/],
		[path.join(srcDir, 'public'), /\.(js|mjs)$/],
		[path.join(coreDistDir, 'ui'), /\.(njk|js)$/]
	] as const) {
		for (const relative of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
			if (pattern.test(relative) && !/\.test\.[a-z]+$/.test(relative)) {
				files.push(path.join(root, relative));
			}
		}
	}
	return files;
}

/** The components `source` needs: a macro or template imported, or a `govuk-<name>` class written. */
function componentsIn(source: string): string[] {
	const needed: string[] = [];
	for (const name of ALL_COMPONENTS) {
		const imported = new RegExp(`govuk/components/${name}/(?:macro|template)`).test(source);
		const classed = new RegExp(`\\bgovuk-${name}(?![a-z0-9-])`).test(source);
		if (imported || classed) {
			needed.push(name);
		}
	}
	return needed;
}

/** Component → the files that need it, then each one's own macro dependencies (date-input uses input). */
function neededComponents(): Map<string, string[]> {
	const needed = new Map<string, string[]>();
	const note = (name: string, because: string) => needed.set(name, [...(needed.get(name) ?? []), because]);
	for (const file of renderedSources()) {
		for (const name of componentsIn(readFileSync(file, 'utf8'))) {
			note(name, path.relative(srcDir, file));
		}
	}
	// the page shell (govuk/template.njk) renders the skip link on every page
	note('skip-link', 'govuk/template.njk');
	const queue = [...needed.keys()];
	for (const name of queue) {
		const template = readFileSync(path.join(COMPONENTS_DIR, name, 'template.njk'), 'utf8');
		for (const dependency of componentsIn(template)) {
			if (dependency !== name && !needed.has(dependency)) {
				queue.push(dependency);
			}
			if (dependency !== name) {
				note(dependency, `the ${name} component`);
			}
		}
	}
	return needed;
}

describe('govuk-components.scss', () => {
	test('lists only components GOV.UK Frontend ships, each once', () => {
		assert.ok(SHIPPED.length > 0, 'the list should name components');
		assert.deepEqual(
			SHIPPED.filter((name) => !ALL_COMPONENTS.includes(name)),
			[],
			'not GOV.UK Frontend components'
		);
		assert.equal(new Set(SHIPPED).size, SHIPPED.length, 'a component is listed twice');
	});

	test('lists every component the pages, scripts and core chrome use', () => {
		const missing: string[] = [];
		for (const [name, because] of neededComponents()) {
			if (!SHIPPED.includes(name)) {
				missing.push(`${name} (needed by ${[...new Set(because)].slice(0, 3).join(', ')})`);
			}
		}
		assert.deepEqual(
			missing,
			[],
			'add these to app/sass/govuk-components.scss, or the pages that use them render unstyled'
		);
	});

	test('leaves out components nothing uses, which is what makes it smaller', () => {
		const needed = neededComponents();
		const unused = ALL_COMPONENTS.filter((name) => !needed.has(name));
		assert.ok(unused.length > 0, 'the service does not use every GOV.UK component');
		assert.deepEqual(
			SHIPPED.filter((name) => unused.includes(name)),
			[],
			'listed but unused - drop them from app/sass/govuk-components.scss so their CSS stops shipping'
		);
	});
});
