/**
 * A static guard over `src/lib/ui/*.svelte`: no template renders a slot's
 * error as it is. A slot's `error` is a `RequestError`, an object, so
 * `{slot.error}` or `title={row_error}` still typechecks and shows
 * `[object Object]`; it renders through `format_request_error` instead.
 *
 * The guard flags a template expression — a `{…}` text mustache or an
 * attribute's `{…}` value — whose whole value, or an operand of `??` / `||`,
 * is a bare reference ending in `error` (`list.error`, `revoke.error(id)`,
 * `row_error`). Block tags (`{#if …}`, `{:else if …}`, `{@const …}`) test or
 * bind an error rather than render it and aren't scanned; `{@html …}` renders,
 * so its expression is. A legitimate string (a component's own prose) escapes
 * by its name: call it `*_message`.
 *
 * Not caught: a reference inside a ternary, a template literal, or an index
 * access (`rows[0].error`). Flagged though legitimate: handing the object to a
 * child's prop (`error={slot.error}`); alias it
 * first with a `{@const}` whose name doesn't end in `error`.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const UI_DIR = join(import.meta.dirname, '../../lib/ui');

/**
 * A bare reference ending in `error`: a name or path (`row_error`,
 * `a.b.error`), or a keyed slot's `error(key)` — but not a call of a function
 * whose name ends in `error` (`format_request_error(…)`).
 */
const ERROR_REFERENCE = /^(?:[A-Za-z_$][\w$]*\??\.)*(?:[\w$]*error|error\([^()]*\))$/;

/** The template of a component: its markup without scripts, styles, and comments. */
const to_template = (source: string): string =>
	source
		.replace(/<script\b[\s\S]*?<\/script>/g, '')
		.replace(/<style\b[\s\S]*?<\/style>/g, '')
		.replace(/<!--[\s\S]*?-->/g, '');

/** Every top-level `{…}` expression in `template`, brace-balanced. */
const to_expressions = (template: string): Array<string> => {
	const expressions: Array<string> = [];
	let depth = 0;
	let start = -1;
	for (let i = 0; i < template.length; i++) {
		const char = template[i];
		if (char === '{') {
			if (depth === 0) start = i + 1;
			depth++;
		} else if (char === '}' && depth > 0) {
			depth--;
			if (depth === 0) expressions.push(template.slice(start, i).trim());
		}
	}
	return expressions;
};

/** Whether `expression` renders an error reference as it is. */
const renders_raw_error = (expression: string): boolean => {
	const rendered = expression.replace(/^@html\s+/, '');
	if (/^[#:/@]/.test(rendered)) return false;
	return rendered.split(/\?\?|\|\|/).some((operand) => ERROR_REFERENCE.test(operand.trim()));
};

describe('renders_raw_error', () => {
	test('flags bare error references', () => {
		for (const expression of [
			'slot.error',
			'admin_accounts.retract.error(offer.id)',
			'remove_error',
			'a.pages.load.error ?? a.create.error',
			'error',
			'state?.load.error',
			'@html remove_error'
		]) {
			assert.isTrue(renders_raw_error(expression), expression);
		}
	});

	test('passes worded errors, conditions, and the escape', () => {
		for (const expression of [
			'format_request_error(slot.error, texts)',
			'#if slot.error',
			':else if slot.error',
			'@const row_error = slot.error(id)',
			"auth_state.verify_error ? 'palette_c' : ''",
			'load_error_message',
			'error_count',
			'JSON.stringify(route.error_schemas, null, 2)'
		]) {
			assert.isFalse(renders_raw_error(expression), expression);
		}
	});
});

describe('src/lib/ui templates', () => {
	test('render no error as it is', () => {
		const offenders: Array<string> = [];
		const files = readdirSync(UI_DIR).filter((file) => file.endsWith('.svelte'));
		assert.isAbove(files.length, 0);
		for (const file of files) {
			const template = to_template(readFileSync(join(UI_DIR, file), 'utf8'));
			for (const expression of to_expressions(template)) {
				if (renders_raw_error(expression)) offenders.push(`${file}: {${expression}}`);
			}
		}
		assert.deepStrictEqual(offenders, []);
	});
});
