import { resolve } from "node:path"

const disabled = new Map([
  ["#claude-agent-sdk", "plugin/provider/claude-agent/claude/agent-sdk.workerd.js"],
  ["#persistent-pty-binary", "persistent-pty/binary.workerd.js"],
  ["#pty", "pty/pty.workerd.js"],
])
const inventory = process.argv[2] === "--inventory"
if (inventory && Bun.version !== "1.5.0") throw Error("Review the bundled runtime notices before changing Bun")
const result = await Bun.build({
  metafile: inventory,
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
if (inventory) {
  if (!result.success || !result.metafile) throw Error("Missing helper build metadata")
  await Bun.write("broski-inputs.json", JSON.stringify(Object.keys(result.metafile.inputs).sort()))
}
