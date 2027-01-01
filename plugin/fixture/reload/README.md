# Reload fixtures

Keep the three snapshots in Git so [reload tests](../../reload.test.ts)
work offline and in shallow checkouts. Each header names the source
commit and paths. Regenerate all three from a full checkout with Bun:

```sh
bash plugin/fixture/reload/build.sh
```

[build.sh](build.sh) leaves Effect and `@opencode/client` external.
Tests use the plugin's locked dependencies. `5a7dd2e` originally used an
older client. Its reload checks rely on `OpenCode.make`, `Service.headers`,
`event.subscribe` and synthetic messaging shared with `2bb028a`, without
testing behavior specific to the old client. Only `2bb028a` and `779a3ad`
run the in-flight handoff test. `5a7dd2e` needs an extra opt-in that the
test doesn't give.
