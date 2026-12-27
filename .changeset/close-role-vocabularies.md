---
'@fuzdev/fuz_app': minor
---

break: a role's `grant_paths` and `required_credential_types` take only the builtin names, `BuiltinGrantPath` and `BuiltinCredentialType`, and `create_role_registry` throws on any other; `create_grant_path_registry`, `create_credential_type_registry`, `GrantPathRegistry`, `CredentialTypeRegistry` and the `grant_paths` and `credential_types` options of `create_role_registry` are gone, as are `GrantPathName`, `CredentialTypeName`, `GrantPathMeta`, `CredentialTypeMeta`, `builtin_grant_path_meta` and `builtin_credential_type_meta`, and `role_has_grant_path` and `list_roles_with_grant_path` take a `BuiltinGrantPath`. To migrate, drop those options and any custom name, type a role list declared apart from the call as `Array<RoleSpec>`, check a name against `BUILTIN_GRANT_PATHS` or `BUILTIN_CREDENTIAL_TYPES` where a name schema was parsed, and keep your own text where a `description` was read
