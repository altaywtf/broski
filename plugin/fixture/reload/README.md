# Reload fixtures

`5a7dd2e.js` and `2bb028a.js` are bundled snapshots of the real older builds
used by `plugin/reload.test.ts`:

- `5a7dd2e`: `helper/service.ts` and `helper/projects.ts` (pre-rename layout)
- `2bb028a`: `plugin/service.ts` and `plugin/projects.ts` (the first plugin layout)

They are committed so the reload test works in a shallow checkout and offline.
Each file starts with the commit and source path it came from. Regenerate both
from a full checkout with:

```sh
bash plugin/fixture/reload/build.sh
```

The script uses `git show` for the two commits, adds an entry module that
re-exports both files, and runs `bun build --target=node --minify --format=esm`.
Effect and `@opencode/client` stay external so the fixtures stay small and use
the locked plugin dependencies at test time.

The `5a7dd2e` build originally locked `@opencode/client` 2.6.7. Bundling it
against 2.7.0 is faithful for this reload test because the old code uses the
same `OpenCode.make`, `Service.headers`, `event.subscribe` and synthetic
message surface as `2bb028a`, which already targeted 2.7.0; no 2.6.7-only
client behavior is being exercised.
