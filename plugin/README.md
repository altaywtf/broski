# OpenCode server plugin

[server.ts](server.ts) is the plugin entry point. `mise run companion-build`
bundles it as `share/broski/server.js` alongside the Blood CLI. OpenCode
loads the plugin through the loader written by `broski setup`. Keep the
installed `bin` and `share` directories together.

- [Build and install the package](../docs/opencode.md#build-the-local-package)
- [Review tool permissions and worker boundaries](../docs/opencode.md#handoffs-and-reports)
- [Exercise the installed plugin](fixture/README.md)
