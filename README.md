# @fuzdev/fuz_app

<img src="static/logo.svg" alt="a friendly teal spider facing you" align="right" width="192" height="192">

> fullstack app library 🗝 pre-alpha ⚠️ do not use in production

fuz_app is a fullstack app library for
TypeScript, [Svelte](https://svelte.dev/), SvelteKit,
[Hono](https://hono.dev/), and [PostgreSQL](https://www.postgresql.org/)
with [PGlite](https://pglite.dev/) for embedded targets.
It provides auth, sessions, accounts, database integration, middleware, and more,
the goal being an excellent and flexible whole-stack experience
for developers, operators, and end-users.

fuz_app supports deploying with Node and Bun,
to servers, static websites, and local-first binaries, with more to come.
Its Rust twins are the spine crates in [fuz](https://github.com/fuzdev/fuz),
which mirror its server layers for building app servers in Rust.

This library has no AI features by design, for that see [zzz](https://github.com/fuzdev/zzz).

For more see the <a href="https://github.com/fuzdev/fuz_app/discussions">discussions</a>.
fuz_app is part of the [Fuz stack](https://www.fuz.dev/stack)
([intro post](https://www.fuz.dev/blog/1-fuz-is-a-free-software-stack-for-human-agency), [@fuzdev](https://github.com/fuzdev)).

AI disclosure: this codebase is LLM-generated with uneven human review.

> ⚠️ This is a pre-alpha release, not ready for production.
> There are no known security vulnerabilities,
> and security has been \_the\_ primary focus for the initial release,
> but it shouldn't be trusted until audited.

## Usage

```bash
npm i -D @fuzdev/fuz_app
```

Some projects using fuz_app are in progress and will be open source soon.
Usage currently looks something like this:

```ts
import {serve} from '@hono/node-server';
import {create_app_backend} from '@fuzdev/fuz_app/server/app_backend.ts';
import {create_app_server} from '@fuzdev/fuz_app/server/app_server.ts';

const backend = await create_app_backend({...});

const {app} = await create_app_server({backend, ...});

serve({fetch: app.fetch, port: PORT, hostname: HOST});
```

See [docs/usage.md](docs/usage.md) for more usage patterns,
[CLAUDE.md](CLAUDE.md) for a map of the AI-generated docs,
and the [fuz-stack skill](https://docs.fuz.dev/skills/fuz-stack) for coding conventions shared across the Fuz stack.

## Contributing

[fuz.dev/contributing](https://www.fuz.dev/contributing)

## License

[0BSD](LICENSE)
