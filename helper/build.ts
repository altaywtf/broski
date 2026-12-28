import { resolve } from "node:path"

const disabled = new Map([
  ["#claude-agent-sdk", "plugin/provider/claude-agent/claude/agent-sdk.workerd.js"],
  ["#persistent-pty-binary", "persistent-pty/binary.workerd.js"],
  ["#pty", "pty/pty.workerd.js"],
])
await Bun.build({
  entrypoints: [process.argv[2] === "--chosen" ? "chosen.ts" : "main.ts"],
  target: "bun",
  compile: {
    outfile: process.argv[2] === "--chosen" ? "broski-chosen" : "broski-helper",
    autoloadDotenv: false,
    autoloadBunfig: false,
    autoloadTsconfig: false,
    autoloadPackageJson: false,
  },
  plugins: [{
    name: "disable-shell-and-claude-agent",
    setup(build) {
      build.onResolve({ filter: /^#/ }, ({ path }) => {
        const file = disabled.get(path)
        if (file) return { path: resolve("node_modules/@opencode/core/dist", file) }
      })
    },
  }],
})
