<script lang="ts">
	import TomeContent from '@fuzdev/fuz_ui/TomeContent.svelte';
	import { tome_get_by_slug } from '@fuzdev/fuz_ui/tome.ts';

	const LIBRARY_ITEM_NAME = 'introduction';

	const tome = tome_get_by_slug(LIBRARY_ITEM_NAME);
</script>

<TomeContent {tome}>
	<section>
		<p>
			fuz_app is a fullstack app library for TypeScript, <a href="https://svelte.dev/">Svelte</a>,
			SvelteKit, <a href="https://hono.dev/">Hono</a>, and
			<a href="https://www.postgresql.org/">PostgreSQL</a> with
			<a href="https://pglite.dev/">PGlite</a> for embedded targets. It provides auth, sessions,
			accounts, database integration, middleware, CLI utilities, and more, the goal being an
			excellent and flexible whole-stack experience for developers, operators, and end-users.
		</p>
		<p>
			fuz_app supports deploying with Node and Bun, to servers, static websites, and local-first
			binaries, with more to come, eventually with compatible alternatives written in Rust.
		</p>
		<p>
			For more see the <a href="https://github.com/fuzdev/fuz_app/discussions">discussions</a>.
			fuz_app is part of the <a href="https://www.fuz.dev/stack">Fuz stack</a>
			(<a href="https://www.fuz.dev/blog/1-fuz-is-a-free-software-stack-for-human-agency">
				intro post
			</a>).
		</p>
		<aside>
			⚠️ This is a pre-alpha release, not ready for production. Security has been _the_ primary
			focus for the initial release, but it shouldn't be trusted until audited. See its
			<a href="https://github.com/fuzdev/fuz_app/blob/main/docs/security.md#known-limitations">
				known limitations
			</a>.
		</aside>
	</section>
</TomeContent>
