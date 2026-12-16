/**
 * Holds the cell fault list (`cell_faults.ts`) to today's source, so an edit
 * to a shipped form can't leave a fault planting nothing: every `find`
 * occurs exactly once in its file, as the fault's earlier edits left it.
 * Running the faults is `cell_faults_run.ts`, on demand.
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs';
import { describe, test, assert } from 'vitest';

import { CELL_FAULTS, CELL_FAULTS_SHARED, CELL_FAULTS_SINGLE } from './cell_faults.ts';

const LIB_DIR = new URL('../../lib/', import.meta.url);
const TEST_DIR = new URL('../', import.meta.url);

const read_lib_file = (file: string): string => readFileSync(new URL(file, LIB_DIR), 'utf8');

const count_occurrences = (text: string, find: string): number => text.split(find).length - 1;

describe('the cell fault list', () => {
	test('names are unique', () => {
		const seen: Set<string> = new Set();
		for (const fault of CELL_FAULTS) {
			assert.ok(!seen.has(fault.name), `duplicate fault name ${fault.name}`);
			seen.add(fault.name);
		}
	});

	test('every fault has an edit, and every edit changes its text', () => {
		for (const fault of CELL_FAULTS) {
			assert.ok(fault.edits.length > 0, `${fault.name} has no edits`);
			for (const edit of fault.edits) {
				assert.ok(edit.find.length > 0, `${fault.name}: an empty find`);
				assert.notStrictEqual(edit.replace, edit.find, `${fault.name}: replace equals find`);
			}
		}
	});

	test('every find occurs exactly once, applied in order', () => {
		for (const fault of CELL_FAULTS) {
			const texts: Map<string, string> = new Map();
			for (const edit of fault.edits) {
				const text = texts.get(edit.file) ?? read_lib_file(edit.file);
				const count = count_occurrences(text, edit.find);
				assert.strictEqual(
					count,
					1,
					`${fault.name}: its find occurs ${count} times in ${edit.file}:\n${edit.find}`
				);
				texts.set(
					edit.file,
					text.replace(edit.find, () => edit.replace)
				);
			}
		}
	});

	test('every named killer is a test file', () => {
		for (const fault of CELL_FAULTS) {
			for (const file of fault.killed_by ?? []) {
				assert.ok(file.endsWith('.test.ts'), `${fault.name}: ${file} is not a test file`);
				assert.ok(existsSync(new URL(file, TEST_DIR)), `${fault.name}: no test file ${file}`);
			}
		}
	});

	test('a single fault is one edit in one form', () => {
		for (const fault of CELL_FAULTS_SINGLE) {
			assert.notStrictEqual(fault.form, 'shared', fault.name);
			assert.strictEqual(fault.edits.length, 1, fault.name);
			assert.strictEqual(fault.shares, undefined, fault.name);
		}
	});

	test('a shared fault plants its rule in both forms, in the same direction', () => {
		const singles = new Map(CELL_FAULTS_SINGLE.map((f) => [f.name, f]));
		for (const fault of CELL_FAULTS_SHARED) {
			assert.strictEqual(fault.form, 'shared', fault.name);
			assert.ok(fault.name.startsWith('shared_'), fault.name);
			assert.ok(fault.shares, fault.name);
			const forms: Set<string> = new Set();
			for (const name of fault.shares) {
				const member = singles.get(name);
				assert.ok(member, `${fault.name}: no single fault ${name}`);
				assert.strictEqual(member.direction, fault.direction, `${fault.name}: ${name}'s direction`);
				assert.strictEqual(member.equivalent, undefined, `${fault.name}: ${name} is equivalent`);
				assert.notStrictEqual(member.form, 'wire', `${fault.name}: ${name} is a wire fault`);
				forms.add(member.form);
			}
			assert.ok(forms.has('mem') && forms.has('sql'), `${fault.name} spans one form`);
		}
	});
});
