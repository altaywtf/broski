# Linux acceptance fixtures

The helper and installed pair share `linux.blood`, `provider.blood`, `json.blood`
and `linux.c`. Build the pair with those files in its package, using namespace
`fixture` and the FFI entries in [package.blood](package.blood). Keep the helper
scenarios separate. Provide `fixture.Linux` and `std.os.Libc` at entry.

- `isolate()` verifies the network namespace and brings up loopback.
- For disposable builds also include `build.blood`. Call `build(name, [Edit {
  file, before, after }])` from `helper/`. Include `controls.blood` and call
  `controls()` first for the six helper controls.
- `install(root, binary)` installs the helper, libraries, directories and markers.
  `libraries(root, binary)` installs dependencies of another executable.
  Both need `std.sys.Process` and `std.sys.Fs`. Mount procfs after installation.
- `spawn(root, program, arg1, arg2, "pair")` returns `Child` with `pid`, `input`,
  `output`, `error` (all `i32`). It passes an open `fixture` file and only
  `FIXTURE=parent-only` in the environment. `child.poll()` returns `i32`:
  `256` while running, negative signal number or exit code after reaping.
- `let p = provider()` starts the synthetic listener. Call `p.pump()` on each
  iteration of pipe and database waits, including while awaiting child exit.
  `p.wait(name, seconds)` pumps until the event or deadline and returns `bool`.
  `p.set(name)`, `p.clear(name)`, `p.seen(name)` use the same event names as
  the scenarios, including `hold`, `waiting` and `proceed`. `p.requests` is
  `Vec<str>`. Protocol violations fail immediately. Needs `std.os.Libc`
  and `std.sys.Clock`.
