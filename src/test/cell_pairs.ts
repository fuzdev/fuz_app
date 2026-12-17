/**
 * The pair check's domain for the cell-authorization forms: callers, cells,
 * cell grants, roots and contributions as small closed sets of symbols, their
 * labels, and the join each form is held to.
 *
 * A form is held to **its own** single-grant answers, with no model of the
 * rules: what two cell grants give is the better of what each gives alone, and
 * so is what two held role grants give. A fault that lets one grant decide for
 * both, reads one grant's level with another's principal, stops at the first
 * or last held grant, or pairs one held grant's role with another's scope
 * shows only on a pair. A form wrong the same way on every case — a scope
 * compare dropped everywhere — passes this check; plain tests hold that.
 *
 * Everything here is data and pure functions. It imports nothing from
 * `src/lib/`: the expectation side shares no code with the forms under test,
 * and each test file's adapters turn a case into the form's types, then read
 * the case's label back off what they built. It covers the in-memory and SQL
 * forms, not the wire projections (`can_edit` / `can_grant`, `decided_by`).
 *
 * Symbols: `A` is the caller's actor, `O` another actor, `S` and `T` two
 * scopes, `R` the governing root and `X` another root.
 *
 * @module
 */

import { assert } from 'vitest';

export type PairSym = 'A' | 'O' | 'S' | 'T' | 'R' | 'X';

export type PairActorSym = 'A' | 'O';

export type PairReview = null | 'admitted' | 'pending' | 'rejected';

export type PairVisibility = 'public' | 'private';

/** A role grant the caller holds: a role at a scope, or globally (`null`). */
export interface PairHeld {
	readonly role: string;
	readonly scope: PairSym | null;
}

/**
 * Only an `actor` caller is `A` and holds role grants: role grants need an
 * acting actor, so an anonymous or account caller holding one is
 * unrepresentable (`RequestContext`, `CellViewer`) and no case of the domain.
 */
export type PairCaller =
	| { readonly kind: 'anonymous' | 'account'; readonly held: readonly [] }
	| { readonly kind: 'actor'; readonly held: ReadonlyArray<PairHeld> };

export interface PairCell {
	/** `null` is a system cell. */
	readonly created_by: PairActorSym | null;
	readonly visibility: PairVisibility;
	readonly review: PairReview;
}

/** A cell grant: actor-shaped (`actor`) or role-shaped (`role` at `scope`, `null` for any scope). */
export interface PairGrant {
	readonly level: 'viewer' | 'editor';
	readonly actor: PairActorSym | null;
	readonly role: string | null;
	readonly scope: PairSym | null;
}

/** The governing root `R`. */
export interface PairRoot {
	readonly created_by: PairActorSym | null;
	readonly live: boolean;
}

/** A contribution by `O`, under `R`, under `X`, or under no root. */
export interface PairContribution {
	readonly root: 'R' | 'X' | null;
	readonly review: PairReview;
	readonly visibility: PairVisibility;
}

/** The moderator role of the reviewer domain. */
export const PAIR_MODERATOR_ROLE = 'moderator';

export const PAIR_REVIEWS: ReadonlyArray<PairReview> = [null, 'admitted', 'pending', 'rejected'];

const VISIBILITIES: ReadonlyArray<PairVisibility> = ['public', 'private'];

const held_options = (
	roles: ReadonlyArray<string>,
	scopes: ReadonlyArray<PairSym | null>
): Array<PairHeld> => roles.flatMap((role) => scopes.map((scope) => ({ role, scope })));

/** What an access caller may hold: a plain role, another, and `admin`, each global or at `S` or `T`. */
export const PAIR_ACCESS_HELD: ReadonlyArray<PairHeld> = held_options(
	['member', 'other', 'admin'],
	[null, 'S', 'T']
);

/** What a reviewer caller may hold: the moderator role, a plain one, and `admin`, each global, at `R`, or at `T`. */
export const PAIR_REVIEW_HELD: ReadonlyArray<PairHeld> = held_options(
	[PAIR_MODERATOR_ROLE, 'member', 'admin'],
	[null, 'R', 'T']
);

/**
 * The callers with at most one held grant: anonymous, an account (which
 * holds no grants: role grants need an acting actor), and the actor holding
 * none or one of `held`.
 */
export const pair_single_callers = (held: ReadonlyArray<PairHeld>): Array<PairCaller> => [
	{ kind: 'anonymous', held: [] },
	{ kind: 'account', held: [] },
	{ kind: 'actor', held: [] },
	...held.map((h): PairCaller => ({ kind: 'actor', held: [h] }))
];

/** The actor holding two distinct grants of `held`, in both orders. */
export const pair_held_pair_callers = (held: ReadonlyArray<PairHeld>): Array<PairCaller> =>
	held.flatMap((a) =>
		held.filter((b) => b !== a).map((b): PairCaller => ({ kind: 'actor', held: [a, b] }))
	);

/** Every cell shape: created by the caller, another actor or the system, × visibility × review. */
export const PAIR_CELLS: ReadonlyArray<PairCell> = (['A', 'O', null] as const).flatMap(
	(created_by) =>
		VISIBILITIES.flatMap((visibility) =>
			PAIR_REVIEWS.map((review) => ({ created_by, visibility, review }))
		)
);

const PRINCIPALS: ReadonlyArray<Omit<PairGrant, 'level'>> = [
	{ actor: 'A', role: null, scope: null },
	{ actor: 'O', role: null, scope: null },
	...(['member', 'other', 'admin'] as const).flatMap((role) =>
		([null, 'S', 'T'] as const).map((scope) => ({ actor: null, role, scope }))
	)
];

/** Every cell grant: each principal at each level. */
export const PAIR_GRANTS: ReadonlyArray<PairGrant> = PRINCIPALS.flatMap((p) =>
	(['viewer', 'editor'] as const).map((level) => ({ ...p, level }))
);

/** The grant lists of at most one grant: none, then each grant. */
export const PAIR_GRANT_LISTS_AT_MOST_ONE: ReadonlyArray<ReadonlyArray<PairGrant>> = [
	[],
	...PAIR_GRANTS.map((g) => [g])
];

const same_principal = (a: PairGrant, b: PairGrant): boolean =>
	a.actor === b.actor && a.role === b.role && a.scope === b.scope;

/**
 * Pairs of cell grants with distinct principals, as the unique index on
 * `cell_grant` requires: both orders when `ordered`, else each pair once.
 */
export const pair_grant_pairs = (ordered: boolean): Array<[PairGrant, PairGrant]> => {
	const out: Array<[PairGrant, PairGrant]> = [];
	for (const [i, a] of PAIR_GRANTS.entries()) {
		for (const [j, b] of PAIR_GRANTS.entries()) {
			if (i === j || same_principal(a, b) || (!ordered && j < i)) continue;
			out.push([a, b]);
		}
	}
	return out;
};

/** Every root shape: owned by the caller, another actor or the system, live or tombstoned. */
export const PAIR_ROOTS: ReadonlyArray<PairRoot> = (['A', 'O', null] as const).flatMap(
	(created_by) => [true, false].map((live) => ({ created_by, live }))
);

/** Every contribution shape: under `R`, `X` or no root, × review × visibility. */
export const PAIR_CONTRIBUTIONS: ReadonlyArray<PairContribution> = (
	['R', 'X', null] as const
).flatMap((root) =>
	PAIR_REVIEWS.flatMap((review) => VISIBILITIES.map((visibility) => ({ root, review, visibility })))
);

// --- labels

export const pair_held_label = (h: PairHeld): string => `${h.role}@${h.scope ?? '*'}`;

export const pair_caller_label = (c: PairCaller): string =>
	c.kind === 'actor'
		? `A${c.held.length > 0 ? `[${c.held.map(pair_held_label).join(',')}]` : ''}`
		: c.kind;

export const pair_cell_label = (c: PairCell): string =>
	`${c.created_by ?? 'sys'}.${c.visibility === 'public' ? 'pub' : 'prv'}.${c.review ?? 'unrev'}`;

export const pair_grant_label = (g: PairGrant): string =>
	`${g.level === 'viewer' ? 'V' : 'E'}:${g.actor ?? `${g.role}@${g.scope ?? '*'}`}`;

export const pair_grants_label = (grants: ReadonlyArray<PairGrant>): string =>
	`[${grants.map(pair_grant_label).join('+')}]`;

export const pair_root_label = (r: PairRoot): string =>
	`root(${r.created_by ?? 'sys'},${r.live ? 'live' : 'tomb'})`;

export const pair_contribution_label = (c: PairContribution): string =>
	`contrib(${c.root ?? 'noroot'},${c.review ?? 'unrev'},${c.visibility === 'public' ? 'pub' : 'prv'})`;

/**
 * The single-held callers a held-pair caller joins, taken from `singles` so
 * each half is the same case object its own single check ran.
 */
export const pair_held_halves = (
	c: PairCaller,
	singles: ReadonlyArray<PairCaller>
): [PairCaller, PairCaller] => {
	const [a, b] = c.held;
	const half = (h: PairHeld | undefined): PairCaller | undefined =>
		singles.find((s) => s.kind === c.kind && s.held.length === 1 && s.held[0] === h);
	const c1 = half(a);
	const c2 = half(b);
	if (c.held.length !== 2 || !c1 || !c2)
		throw new Error(`not a held pair: ${pair_caller_label(c)}`);
	return [c1, c2];
};

// --- answers and their joins

/** The access tiers a form answers, as three booleans. */
export interface PairAccess {
	readonly view: boolean;
	readonly edit: boolean;
	readonly manage: boolean;
}

export const pair_access_label = (a: PairAccess): string =>
	`${a.view ? 'v' : '-'}${a.edit ? 'e' : '-'}${a.manage ? 'm' : '-'}`;

export const pair_access_join = (a: PairAccess, b: PairAccess): PairAccess => ({
	view: a.view || b.view,
	edit: a.edit || b.edit,
	manage: a.manage || b.manage
});

/** What a review form answers: no authority, a moderator, or the root's manager. */
export type PairReviewer = 'none' | 'moderator' | 'manager';

const REVIEWER_RANK: Record<PairReviewer, number> = { none: 0, moderator: 1, manager: 2 };

export const pair_reviewer_join = (a: PairReviewer, b: PairReviewer): PairReviewer =>
	REVIEWER_RANK[a] >= REVIEWER_RANK[b] ? a : b;

/** How a pair's answer departs from the join of its singles. */
export type PairDirection = 'too_much' | 'too_little' | 'either';

const direction_of = (more: boolean, less: boolean): PairDirection | null =>
	more && less ? 'either' : more ? 'too_much' : less ? 'too_little' : null;

export const pair_compare_bool = (got: boolean, want: boolean): PairDirection | null =>
	direction_of(got && !want, !got && want);

export const pair_compare_access = (got: PairAccess, want: PairAccess): PairDirection | null =>
	direction_of(
		(got.view && !want.view) || (got.edit && !want.edit) || (got.manage && !want.manage),
		(!got.view && want.view) || (!got.edit && want.edit) || (!got.manage && want.manage)
	);

export const pair_compare_reviewer = (
	got: PairReviewer,
	want: PairReviewer
): PairDirection | null =>
	direction_of(REVIEWER_RANK[got] > REVIEWER_RANK[want], REVIEWER_RANK[got] < REVIEWER_RANK[want]);

export const pair_compare_sets = (
	got: ReadonlySet<string>,
	want: ReadonlySet<string>
): PairDirection | null =>
	direction_of(
		[...got].some((x) => !want.has(x)),
		[...want].some((x) => !got.has(x))
	);

export const pair_union = (a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> =>
	new Set([...a, ...b]);

export const pair_set_label = (s: ReadonlySet<string>): string => `{${[...s].sort().join(',')}}`;

/** Which tier a form grants without the one below it, or `null` when manage ⇒ edit ⇒ view holds. */
export const pair_tier_violation = (a: PairAccess): string | null =>
	a.manage && !a.edit ? 'manage without edit' : a.edit && !a.view ? 'edit without view' : null;

// --- failures

/**
 * Whether two single-held callers can witness a held pair: neither holds the
 * global `admin` grant. The admin bypass binds apart from the role grants (a
 * flag in SQL), so a pair differing only through it would pass the floor with
 * every role-grant arm dead; this keeps the held floor on the arms that read
 * the role grants. A form with no role-grant arm takes no held floor: leave it
 * out rather than loosening this.
 */
export const pair_held_witness_eligible = (a: PairCaller, b: PairCaller): boolean =>
	![...a.held, ...b.held].some((h) => h.role === 'admin' && h.scope === null);

/**
 * Fails when a check met no pair whose two singles differ: there the join is
 * the answer either single gives, so a form, or an adapter reading its
 * answers, that answers alike on every case would pass vacuously.
 *
 * @param form - the form checked
 * @param check - the check: `grant pair`, `held pair`
 * @param witnesses - how many of its pairs had singles that differ (for a
 *   held pair, among those `pair_held_witness_eligible` admits)
 */
export const assert_pair_witnessed = (form: string, check: string, witnesses: number): void => {
	assert.ok(
		witnesses > 0,
		`${form} ${check}: no pair's singles differ, so the join was never exercised`
	);
};

/** One case where a form departs from its own singles. */
export interface PairFailure {
	readonly form: string;
	/** The check: `grant pair`, `held pair`, `tier order`. */
	readonly check: string;
	readonly direction: PairDirection | 'tier';
	/** The case: caller, cell or root, grants. */
	readonly case: string;
	readonly got: string;
	readonly want: string;
	/** Cell grants plus held role grants, the first sort key. */
	readonly grants: number;
	readonly caller: PairCaller;
}

const CALLER_RANK: Record<PairCaller['kind'], number> = { anonymous: 0, account: 1, actor: 2 };

/** Smallest first: fewest grants, then the simplest caller. */
const compare_failures = (a: PairFailure, b: PairFailure): number =>
	a.grants - b.grants || CALLER_RANK[a.caller.kind] - CALLER_RANK[b.caller.kind];

/** How many failures a report names. */
const REPORTED_FAILURES = 5;

/**
 * Fails naming the smallest few failures, with the form, the check and the
 * direction of each, rather than one assert per case. The message's first
 * line counts the failures by form, check and direction, so a one-line
 * summary (the fault runner's) still says which check failed which way.
 *
 * @param failures - every failure the check found
 * @param checked - how many cases it checked, for the message
 */
export const assert_no_pair_failures = (
	failures: ReadonlyArray<PairFailure>,
	checked: number
): void => {
	assert.ok(checked > 0, 'the check ran no case');
	if (failures.length === 0) return;
	const counts: Map<string, number> = new Map();
	for (const f of failures) {
		const key = `${f.form} ${f.check} ${f.direction}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const summary = [...counts].map(([key, n]) => `${key} ${n}`).join('; ');
	const smallest = [...failures].sort(compare_failures).slice(0, REPORTED_FAILURES);
	const lines = smallest.map(
		(f) => `  ${f.form} ${f.check} ${f.direction}: ${f.case} got ${f.got}, want ${f.want}`
	);
	assert.fail(
		`${failures.length} of ${checked} cases depart from the form's own singles (${summary}); the smallest:\n${lines.join('\n')}`
	);
};
