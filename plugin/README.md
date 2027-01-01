# OpenCode server plugin

[server.ts](server.ts) is the plugin entry point. `mise run companion-build`
bundles it as `share/broski/server.js` alongside the Blood CLI. OpenCode
loads the plugin through the loader written by `broski setup`. Keep the
installed `bin` and `share` directories together.

[device.js](device.js) is the part that [other devices](../docs/opencode.md#messages-from-your-conversations)
install from this repository through the root [package.json](../package.json).
It must not import packages.

- [Build and install the package](../docs/opencode.md#build-the-local-package)
- [Review tool permissions and worker boundaries](../docs/opencode.md#handoffs)
- [Exercise the installed plugin](fixture/README.md)
