<script lang="ts">
	/**
	 * Read-only `AppSurface` renderer. Tables routes, middleware, environment
	 * variables, events, and diagnostics. Routes can be filtered by auth type
	 * and expanded to dump `params` / `query` / `input` / `output` / `errors`
	 * schemas as JSON — each expandable row's first cell is a disclosure
	 * `<button aria-expanded>`, so expanding works from the keyboard. Pure
	 * presentational — `AdminSurface` handles the fetch.
	 *
	 * @module
	 */

	import { slide } from 'svelte/transition';

	import type { AppSurface, AppSurfaceRoute, AppSurfaceDiagnostic } from '../http/surface.ts';
	import { surface_auth_summary, format_route_key } from '../http/surface_query.ts';
	import {
		is_credential_gated_auth,
		is_keeper_auth,
		is_plain_authenticated_auth,
		is_public_auth,
		is_role_auth,
		type RouteAuth
	} from '../http/auth_shape.ts';
	import { fuz_app_labels_context } from './fuz_app_labels.ts';

	const { surface }: { surface: AppSurface } = $props();

	const get_labels = fuz_app_labels_context.get();
	const labels = $derived(get_labels());

	const auth_types = ['all', 'none', 'authenticated', 'role', 'credential', 'keeper'] as const;

	let auth_filter: (typeof auth_types)[number] = $state.raw('all');
	let expanded_route: string | null = $state.raw(null);

	const summary = $derived(surface_auth_summary(surface));

	const rpc_method_count = $derived(
		surface.rpc_endpoints.reduce((sum, ep) => sum + ep.methods.length, 0)
	);
	const ws_method_count = $derived(
		surface.ws_endpoints.reduce((sum, ep) => sum + ep.methods.length, 0)
	);

	const auth_matches_filter = (
		auth: AppSurfaceRoute['auth'],
		filter: (typeof auth_types)[number]
	): boolean => {
		switch (filter) {
			case 'all':
				return true;
			case 'none':
				return is_public_auth(auth);
			case 'authenticated':
				return is_plain_authenticated_auth(auth);
			case 'role':
				return is_role_auth(auth);
			case 'credential':
				return is_credential_gated_auth(auth) && !is_keeper_auth(auth);
			case 'keeper':
				return is_keeper_auth(auth);
		}
	};

	const filtered_routes: Array<AppSurfaceRoute> = $derived(
		surface.routes.filter((r) => auth_matches_filter(r.auth, auth_filter))
	);

	let expanded_event: string | null = $state.raw(null);
	let expanded_rpc_method: string | null = $state.raw(null);
	let expanded_ws_method: string | null = $state.raw(null);

	const toggle_route = (key: string): void => {
		expanded_route = expanded_route === key ? null : key;
	};

	const toggle_event = (method: string): void => {
		expanded_event = expanded_event === method ? null : method;
	};

	const toggle_rpc_method = (key: string): void => {
		expanded_rpc_method = expanded_rpc_method === key ? null : key;
	};

	const toggle_ws_method = (key: string): void => {
		expanded_ws_method = expanded_ws_method === key ? null : key;
	};

	// one classification gives an auth chip both its label and its color
	const to_auth_chip = (auth: RouteAuth): { label: string; class: string } => {
		if (is_public_auth(auth)) return { label: 'none', class: 'chip palette_b' };
		if (is_keeper_auth(auth)) return { label: 'keeper', class: 'chip palette_c' };
		if (is_role_auth(auth))
			return { label: `role:${auth.roles!.join('|')}`, class: 'chip palette_d' };
		if (is_credential_gated_auth(auth)) {
			return {
				label: `credential:${auth.credential_types!.join('|')}`,
				class: 'chip palette_e'
			};
		}
		if (is_plain_authenticated_auth(auth))
			return { label: 'authenticated', class: 'chip palette_a' };
		return { label: 'other', class: 'chip' };
	};

	const role_count = $derived(Array.from(summary.role.values()).reduce((sum, n) => sum + n, 0));
	const credential_count = $derived(
		Array.from(summary.credential.values()).reduce((sum, n) => sum + n, 0)
	);
</script>

{#snippet auth_chip(auth: RouteAuth)}
	{@const chip = to_auth_chip(auth)}
	<span class={chip.class}>{chip.label}</span>
{/snippet}

{#snippet expander(expanded: boolean, label: string, toggle: () => void)}
	<button
		type="button"
		class="icon_button plain"
		aria-expanded={expanded}
		aria-label={label}
		onclick={toggle}
	>
		{expanded ? '▾' : '▸'}
	</button>
{/snippet}

<section>
	<div class="row" style:gap="var(--space_md)" style:flex-wrap="wrap" style:align-items="center">
		<span class="chip">{labels.admin_surface_route_count({ count: surface.routes.length })}</span>
		{#if summary.none > 0}
			<span class="chip palette_b">
				{labels.admin_surface_public_count({ count: summary.none })}
			</span>
		{/if}
		{#if summary.authenticated > 0}
			<span class="chip palette_a">
				{labels.admin_surface_authenticated_count({ count: summary.authenticated })}
			</span>
		{/if}
		{#if role_count > 0}
			<span class="chip palette_d">{labels.admin_surface_role_count({ count: role_count })}</span>
		{/if}
		{#if credential_count > 0}
			<span class="chip palette_e">
				{labels.admin_surface_credential_count({ count: credential_count })}
			</span>
		{/if}
		{#if summary.keeper > 0}
			<span class="chip palette_c">
				{labels.admin_surface_keeper_count({ count: summary.keeper })}
			</span>
		{/if}
		<span class="chip">
			{labels.admin_surface_middleware_count({ count: surface.middleware.length })}
		</span>
		{#if rpc_method_count > 0}
			<span class="chip">{labels.admin_surface_rpc_method_count({ count: rpc_method_count })}</span>
		{/if}
		{#if ws_method_count > 0}
			<span class="chip">{labels.admin_surface_ws_method_count({ count: ws_method_count })}</span>
		{/if}
		{#if surface.env.length}
			<span class="chip">{labels.admin_surface_env_count({ count: surface.env.length })}</span>
		{/if}
		{#if surface.events.length}
			<span class="chip">{labels.admin_surface_event_count({ count: surface.events.length })}</span>
		{/if}
		{#if surface.diagnostics.length}
			{@const warnings = surface.diagnostics.filter(
				(d: AppSurfaceDiagnostic) => d.level === 'warning'
			)}
			{#if warnings.length}
				<span class="chip palette_e">
					{labels.admin_surface_warning_count({ count: warnings.length })}
				</span>
			{/if}
		{/if}
	</div>

	<h3>{labels.admin_surface_routes()}</h3>
	<div class="mb_sm">
		<label>
			<div class="title">{labels.admin_surface_auth_filter()}</div>
			<select bind:value={auth_filter}>
				{#each auth_types as t (t)}
					<option value={t}>{t === 'all' ? labels.admin_surface_auth_all() : t}</option>
				{/each}
			</select>
		</label>
	</div>
	{#if filtered_routes.length === 0}
		<p class="text_50">{labels.admin_surface_no_routes_match()}</p>
	{:else}
		<div style:overflow-x="auto">
			<table>
				<thead>
					<tr>
						<th>{labels.admin_surface_method()}</th>
						<th>{labels.admin_surface_path()}</th>
						<th>{labels.admin_surface_auth()}</th>
						<th>{labels.admin_surface_middleware_column()}</th>
						<th>{labels.admin_surface_description()}</th>
					</tr>
				</thead>
				<tbody>
					{#each filtered_routes as route (format_route_key(route))}
						{@const key = format_route_key(route)}
						<tr>
							<td>
								{@render expander(
									expanded_route === key,
									labels.admin_surface_route_details({ route: key }),
									() => toggle_route(key)
								)}
								<code>{route.method}</code>
							</td>
							<td><code>{route.path}</code></td>
							<td>{@render auth_chip(route.auth)}</td>
							<td class="text_50">{route.applicable_middleware.length}</td>
							<td class="text_50">{route.description}</td>
						</tr>
						{#if expanded_route === key}
							<tr>
								<td colspan="5">
									<div class="column" style:gap="var(--space_sm)">
										{#if route.applicable_middleware.length > 0}
											<div>
												<strong>{labels.admin_surface_route_middleware()}</strong>
												{#each route.applicable_middleware as mw (mw)}
													<code class="ml_xs">{mw}</code>
												{/each}
											</div>
										{/if}
										{#if route.params_schema}
											<div>
												<strong>{labels.admin_surface_params()}</strong>
												<pre>{JSON.stringify(route.params_schema, null, 2)}</pre>
											</div>
										{/if}
										{#if route.query_schema}
											<div>
												<strong>{labels.admin_surface_query()}</strong>
												<pre>{JSON.stringify(route.query_schema, null, 2)}</pre>
											</div>
										{/if}
										{#if route.input_schema}
											<div>
												<strong>{labels.admin_surface_input()}</strong>
												<pre>{JSON.stringify(route.input_schema, null, 2)}</pre>
											</div>
										{/if}
										<div>
											<strong>{labels.admin_surface_output()}</strong>
											<pre>{JSON.stringify(route.output_schema, null, 2)}</pre>
										</div>
										{#if route.error_schemas}
											<div>
												<strong>{labels.admin_surface_errors()}</strong>
												<pre>{JSON.stringify(route.error_schemas, null, 2)}</pre>
											</div>
										{/if}
									</div>
								</td>
							</tr>
						{/if}
					{/each}
				</tbody>
			</table>
		</div>
	{/if}

	<h3>{labels.admin_surface_middleware()}</h3>
	{#if surface.middleware.length === 0}
		<p class="text_50">{labels.admin_surface_no_middleware()}</p>
	{:else}
		<div style:overflow-x="auto">
			<table>
				<thead>
					<tr>
						<th>{labels.admin_surface_name()}</th>
						<th>{labels.admin_surface_path()}</th>
						<th>{labels.admin_surface_errors()}</th>
					</tr>
				</thead>
				<tbody>
					{#each surface.middleware as mw (mw.name + mw.path)}
						<tr>
							<td><code>{mw.name}</code></td>
							<td><code>{mw.path}</code></td>
							<td class="text_50">
								{mw.error_schemas ? Object.keys(mw.error_schemas).join(', ') : '-'}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}

	{#if surface.env.length}
		<h3>{labels.admin_surface_environment()}</h3>
		<div style:overflow-x="auto">
			<table>
				<thead>
					<tr>
						<th>{labels.admin_surface_name()}</th>
						<th>{labels.admin_surface_description()}</th>
						<th>{labels.admin_surface_sensitivity()}</th>
						<th>{labels.admin_surface_optional()}</th>
						<th>{labels.admin_surface_has_default()}</th>
					</tr>
				</thead>
				<tbody>
					{#each surface.env as env_var (env_var.name)}
						<tr>
							<td><code>{env_var.name}</code></td>
							<td class="text_50">{env_var.description}</td>
							<td>{env_var.sensitivity ?? labels.admin_surface_none()}</td>
							<td>{env_var.optional ? labels.admin_surface_yes() : labels.admin_surface_no()}</td>
							<td>
								{env_var.has_default ? labels.admin_surface_yes() : labels.admin_surface_no()}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}

	{#if surface.events.length}
		<h3>{labels.admin_surface_events()}</h3>
		<div style:overflow-x="auto">
			<table>
				<thead>
					<tr>
						<th>{labels.admin_surface_method()}</th>
						<th>{labels.admin_surface_description()}</th>
						<th>{labels.admin_surface_channel()}</th>
						<th>{labels.admin_surface_params()}</th>
					</tr>
				</thead>
				<tbody>
					{#each surface.events as event (event.method)}
						<tr>
							<td>
								{@render expander(
									expanded_event === event.method,
									labels.admin_surface_event_params({ method: event.method }),
									() => toggle_event(event.method)
								)}
								<code>{event.method}</code>
							</td>
							<td class="text_50">{event.description}</td>
							<td>{event.channel ?? '-'}</td>
							<td>
								<!-- TODO fix the `as any` cast -->
								{#if event.params_schema}
									<code>
										{Object.keys(
											(event.params_schema as any).properties ?? event.params_schema
										).join(', ')}
									</code>
								{:else}
									<span class="text_50">{labels.admin_surface_none()}</span>
								{/if}
							</td>
						</tr>
						{#if expanded_event === event.method}
							<tr transition:slide>
								<td colspan="4">
									<pre>{JSON.stringify(event.params_schema, null, 2)}</pre>
								</td>
							</tr>
						{/if}
					{/each}
				</tbody>
			</table>
		</div>
	{/if}

	{#if surface.rpc_endpoints.length}
		<h3>{labels.admin_surface_rpc_endpoints()}</h3>
		{#each surface.rpc_endpoints as endpoint (endpoint.path)}
			<div class="row" style:gap="var(--space_sm)" style:align-items="center">
				<code>{endpoint.path}</code>
				<span class="chip">
					{labels.admin_surface_method_count({ count: endpoint.methods.length })}
				</span>
			</div>
			{#if endpoint.methods.length === 0}
				<p class="text_50">{labels.admin_surface_no_methods()}</p>
			{:else}
				<div style:overflow-x="auto">
					<table>
						<thead>
							<tr>
								<th>{labels.admin_surface_method()}</th>
								<th>{labels.admin_surface_auth()}</th>
								<th>{labels.admin_surface_side_effects()}</th>
								<th>{labels.admin_surface_rate_limit()}</th>
								<th>{labels.admin_surface_description()}</th>
							</tr>
						</thead>
						<tbody>
							{#each endpoint.methods as method (method.name)}
								{@const key = `${endpoint.path}|${method.name}`}
								<tr>
									<td>
										{@render expander(
											expanded_rpc_method === key,
											labels.admin_surface_method_schemas({ method: method.name }),
											() => toggle_rpc_method(key)
										)}
										<code>{method.name}</code>
									</td>
									<td>
										{@render auth_chip(method.auth)}
									</td>
									<td>
										{method.side_effects ? labels.admin_surface_yes() : labels.admin_surface_no()}
									</td>
									<td class="text_50">{method.rate_limit_key ?? '-'}</td>
									<td class="text_50">{method.description}</td>
								</tr>
								{#if expanded_rpc_method === key}
									<tr transition:slide>
										<td colspan="5">
											<div class="column" style:gap="var(--space_sm)">
												<div>
													<strong>{labels.admin_surface_input()}</strong>
													{#if method.input_schema}
														<pre>{JSON.stringify(method.input_schema, null, 2)}</pre>
													{:else}
														<span class="text_50">{labels.admin_surface_none_void()}</span>
													{/if}
												</div>
												<div>
													<strong>{labels.admin_surface_output()}</strong>
													<pre>{JSON.stringify(method.output_schema, null, 2)}</pre>
												</div>
											</div>
										</td>
									</tr>
								{/if}
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		{/each}
	{/if}

	{#if surface.ws_endpoints.length}
		<h3>{labels.admin_surface_ws_endpoints()}</h3>
		{#each surface.ws_endpoints as endpoint (endpoint.path)}
			<div
				class="row"
				style:gap="var(--space_sm)"
				style:align-items="center"
				style:flex-wrap="wrap"
			>
				<code>{endpoint.path}</code>
				<span class="chip">
					{labels.admin_surface_method_count({ count: endpoint.methods.length })}
				</span>
				{#each endpoint.required_roles as role (role)}
					<span class="chip palette_d">role:{role}</span>
				{/each}
				{#each endpoint.allowed_origins as origin (origin)}
					<span class="chip palette_b"><code>{origin}</code></span>
				{/each}
			</div>
			{#if endpoint.methods.length === 0}
				<p class="text_50">{labels.admin_surface_no_methods()}</p>
			{:else}
				<div style:overflow-x="auto">
					<table>
						<thead>
							<tr>
								<th>{labels.admin_surface_method()}</th>
								<th>{labels.admin_surface_kind()}</th>
								<th>{labels.admin_surface_auth()}</th>
								<th>{labels.admin_surface_side_effects()}</th>
								<th>{labels.admin_surface_rate_limit()}</th>
								<th>{labels.admin_surface_description()}</th>
							</tr>
						</thead>
						<tbody>
							{#each endpoint.methods as method (method.name)}
								{@const key = `${endpoint.path}|${method.name}`}
								<tr>
									<td>
										{@render expander(
											expanded_ws_method === key,
											labels.admin_surface_method_schemas({ method: method.name }),
											() => toggle_ws_method(key)
										)}
										<code>{method.name}</code>
									</td>
									<td><span class="chip">{method.kind}</span></td>
									<td>
										{#if method.auth}
											{@render auth_chip(method.auth)}
										{:else}
											<span class="text_50">—</span>
										{/if}
									</td>
									<td>
										{method.side_effects ? labels.admin_surface_yes() : labels.admin_surface_no()}
									</td>
									<td class="text_50">{method.rate_limit_key ?? '-'}</td>
									<td class="text_50">{method.description}</td>
								</tr>
								{#if expanded_ws_method === key}
									<tr transition:slide>
										<td colspan="6">
											<div class="column" style:gap="var(--space_sm)">
												<div>
													<strong>{labels.admin_surface_input()}</strong>
													{#if method.input_schema}
														<pre>{JSON.stringify(method.input_schema, null, 2)}</pre>
													{:else}
														<span class="text_50">{labels.admin_surface_none_void()}</span>
													{/if}
												</div>
												<div>
													<strong>{labels.admin_surface_output()}</strong>
													<pre>{JSON.stringify(method.output_schema, null, 2)}</pre>
												</div>
											</div>
										</td>
									</tr>
								{/if}
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		{/each}
	{/if}

	{#if surface.diagnostics.length}
		<h3>{labels.admin_surface_diagnostics()}</h3>
		<div style:overflow-x="auto">
			<table>
				<thead>
					<tr>
						<th>{labels.admin_surface_level()}</th>
						<th>{labels.admin_surface_category()}</th>
						<th>{labels.admin_surface_message()}</th>
						<th>{labels.admin_surface_source()}</th>
					</tr>
				</thead>
				<tbody>
					{#each surface.diagnostics as d, i (i)}
						<tr>
							<td>
								<span class={d.level === 'warning' ? 'chip palette_e' : 'chip'}>{d.level}</span>
							</td>
							<td><code>{d.category}</code></td>
							<td>{d.message}</td>
							<td class="text_50">{d.source ?? '-'}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</section>
