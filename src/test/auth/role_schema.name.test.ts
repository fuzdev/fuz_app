/**
 * `RoleName` (`auth/role_schema.ts`) on the name-grammar suite
 * (`name_schema_test_helpers.ts`): each corpus row answers as the Zod copy of
 * the schema it replaced did, but for the suite's declared differences.
 *
 * @module
 */

import {
	ROLE_NAME_LENGTH_MESSAGE,
	ROLE_NAME_PATTERN_MESSAGE,
	RoleName
} from '#lib/auth/role_schema.ts';

import { describe_name_schema_tests } from './name_schema_test_helpers.ts';

describe_name_schema_tests({
	name: 'RoleName',
	schema: RoleName,
	length_message: ROLE_NAME_LENGTH_MESSAGE,
	pattern_message: ROLE_NAME_PATTERN_MESSAGE,
	pattern_message_text:
		'Role names must be lowercase letters and underscores (a-z_), no leading, trailing or consecutive underscores',
	word: 'admin',
	noun: 'role',
	named_rows: [
		['builtin admin', 'admin', 'accepted'],
		['builtin keeper', 'keeper', 'accepted']
	]
});
