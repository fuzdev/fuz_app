/**
 * `ScopeKindName` (`auth/scope_kind_schema.ts`) on the name-grammar suite
 * (`name_schema_test_helpers.ts`): each corpus row answers as the Zod copy of
 * the schema it replaced did, but for the suite's declared differences.
 *
 * @module
 */

import {
	SCOPE_KIND_NAME_LENGTH_MESSAGE,
	SCOPE_KIND_NAME_PATTERN_MESSAGE,
	ScopeKindName
} from '#lib/auth/scope_kind_schema.ts';

import { describe_name_schema_tests } from './name_schema_test_helpers.ts';

describe_name_schema_tests({
	name: 'ScopeKindName',
	schema: ScopeKindName,
	length_message: SCOPE_KIND_NAME_LENGTH_MESSAGE,
	pattern_message: SCOPE_KIND_NAME_PATTERN_MESSAGE,
	pattern_message_text:
		'Scope-kind names must be lowercase letters and underscores (a-z_), no leading, trailing or consecutive underscores',
	word: 'room',
	noun: 'scope kind',
	named_rows: [
		['classroom', 'classroom', 'accepted'],
		['GLOBAL', 'GLOBAL', [['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']]]
	]
});
