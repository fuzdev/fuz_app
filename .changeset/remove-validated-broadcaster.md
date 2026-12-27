---
'@fuzdev/fuz_app': minor
---

break: `create_validated_broadcaster` and `reset_mock_runtime` are gone. To migrate, broadcast on the registry itself and pass `event_specs` to `describe_sse_route_tests`, which checks a triggered frame against its `EventSpec`, and create a mock runtime for each test
