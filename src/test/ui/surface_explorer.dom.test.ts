// @vitest-environment jsdom

/**
 * Client-mount tests for `SurfaceExplorer` — expandable rows open from a
 * disclosure button in their first cell, so they work from the keyboard, and
 * repeated middleware names, origins, roles, and event methods each render.
 *
 * @module
 */

import { describe, test, assert, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

import SurfaceExplorer from '#lib/ui/SurfaceExplorer.svelte';
import type { AppSurface } from '#lib/http/surface.ts';

// vitest resolves the server builds, which can't mount — load the client builds
vi.mock('svelte', async () =>
	(await import('./svelte_client_test_helpers.ts')).import_svelte_client('.')
);

// jsdom has no Web Animations, and an expanded event row's transition calls
// `animate`: a stub that finishes at once
const original_animate = Element.prototype.animate as typeof Element.prototype.animate | undefined;
beforeAll(() => {
	Element.prototype.animate = function (): Animation {
		const animation = {
			cancel: () => {},
			finish: () => {},
			currentTime: 0,
			onfinish: null as (() => void) | null
		};
		queueMicrotask(() => animation.onfinish?.());
		return animation as unknown as Animation;
	};
});
afterAll(() => {
	if (original_animate) Element.prototype.animate = original_animate;
	else delete (Element.prototype as { animate?: unknown }).animate;
});

const surface: AppSurface = {
	middleware: [],
	routes: [
		{
			method: 'GET',
			path: '/health',
			auth: { account: 'none', actor: 'none' },
			applicable_middleware: [],
			description: 'Health check',
			is_mutation: false,
			transaction: false,
			raw_body: false,
			rate_limit_key: null,
			params_schema: null,
			query_schema: null,
			input_schema: null,
			output_schema: { type: 'object', properties: { status_marker: { type: 'string' } } },
			error_schemas: null
		}
	],
	env: [],
	rpc_endpoints: [],
	ws_endpoints: [],
	events: [],
	diagnostics: []
};

let cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups) cleanup();
	cleanups = [];
});

const mount_explorer = (mounted: AppSurface = surface): HTMLElement => {
	const target = document.createElement('div');
	document.body.append(target);
	const component = mount(SurfaceExplorer, { target, props: { surface: mounted } });
	cleanups.push(() => {
		void unmount(component);
		target.remove();
	});
	flushSync();
	return target;
};

describe('SurfaceExplorer route expander', () => {
	test('is a disclosure button in the first cell that toggles the details row', () => {
		const target = mount_explorer();
		const button = target.querySelector<HTMLButtonElement>(
			'td:first-child > button[aria-expanded]'
		);
		assert.ok(button, 'the first cell holds the expander');
		assert.strictEqual(button.type, 'button');
		assert.strictEqual(button.getAttribute('aria-expanded'), 'false');
		assert.strictEqual(button.getAttribute('aria-label'), 'GET /health details');
		assert.notInclude(target.textContent, 'status_marker');

		button.click();
		flushSync();
		assert.strictEqual(button.getAttribute('aria-expanded'), 'true');
		assert.include(target.textContent, 'status_marker');

		button.click();
		flushSync();
		assert.strictEqual(button.getAttribute('aria-expanded'), 'false');
		assert.notInclude(target.textContent, 'status_marker');
	});

	test('the row itself is not a click target', () => {
		const target = mount_explorer();
		const cell = target.querySelector<HTMLElement>('tbody td:nth-child(2)');
		assert.ok(cell);
		cell.click();
		flushSync();
		assert.notInclude(target.textContent, 'status_marker');
	});
});

describe('SurfaceExplorer middleware', () => {
	test('layers sharing a name and path each render', () => {
		const layer = { name: 'limit', path: '/health', error_schemas: null };
		const target = mount_explorer({
			...surface,
			middleware: [layer, layer],
			routes: [{ ...surface.routes[0]!, applicable_middleware: ['limit', 'limit'] }]
		});
		target.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();
		flushSync();
		const names = Array.from(target.querySelectorAll('code')).filter(
			(code) => code.textContent === 'limit'
		);
		assert.strictEqual(names.length, 4, 'two in the route details, two in the middleware table');
	});
});

describe('SurfaceExplorer repeats', () => {
	const count_texts = (target: HTMLElement, selector: string, text: string): number =>
		Array.from(target.querySelectorAll(selector)).filter((el) => el.textContent === text).length;

	const endpoint: AppSurface['ws_endpoints'][number] = {
		path: '/api/ws',
		allowed_origins: ['/^https:/'],
		required_roles: ['admin'],
		methods: []
	};

	test("a WebSocket endpoint's repeated origins each render", () => {
		const target = mount_explorer({
			...surface,
			ws_endpoints: [{ ...endpoint, allowed_origins: ['/^https:/', '/^https:/'] }]
		});
		assert.strictEqual(count_texts(target, '.chip', '/^https:/'), 2);
	});

	test("a WebSocket endpoint's repeated roles each render", () => {
		const target = mount_explorer({
			...surface,
			ws_endpoints: [{ ...endpoint, required_roles: ['admin', 'admin'] }]
		});
		assert.strictEqual(count_texts(target, '.chip', 'role:admin'), 2);
	});

	test('events sharing a method each render, and expand on their own', () => {
		const event = { method: 'thing_changed', description: '', channel: null, params_schema: {} };
		const target = mount_explorer({
			...surface,
			events: [event, { ...event, channel: 'other' }]
		});
		assert.strictEqual(count_texts(target, 'code', 'thing_changed'), 2);
		const buttons = Array.from(
			target.querySelectorAll<HTMLButtonElement>('button[aria-label^="thing_changed"]')
		);
		assert.strictEqual(buttons.length, 2);

		buttons[1]!.click();
		flushSync();
		assert.deepStrictEqual(
			buttons.map((b) => b.getAttribute('aria-expanded')),
			['false', 'true']
		);
		assert.strictEqual(target.querySelectorAll('pre').length, 1);
	});
});
