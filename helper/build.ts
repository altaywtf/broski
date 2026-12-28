import { resolve } from "node:path"

const disabled = new Map([
  ["#claude-agent-sdk", "plugin/provider/claude-agent/claude/agent-sdk.workerd.js"],
  ["#persistent-pty-binary", "persistent-pty/binary.workerd.js"],
  ["#pty", "pty/pty.workerd.js"],
])
const checklist = "6db39452352be005f7b0e94f6a8fdf945d5e30ab0431bef8537efd059d23a6e2"
const brief = "2c43b4916cd9699e3af34c86d8a87c2751fe4e72e50cdcec999b026a5db27595"
await Bun.build({
  entrypoints: ["main.ts"],
  define: { CHECKLIST_ARTIFACT: JSON.stringify(checklist), BRIEF_ARTIFACT: JSON.stringify(brief) },
  target: "bun",
  compile: {
    outfile: "broski-helper",
    autoloadDotenv: false,
    autoloadBunfig: false,
    autoloadTsconfig: false,
    autoloadPackageJson: false,
  },
  plugins: [{
    name: "disable-shell-and-claude-agent",
    setup(build) {
      build.onLoad({ filter: /\/(checklist|brief)\.ts$/ }, async ({ path }) => {
        const contents = await Bun.file(path).bytes()
        const digest = new Bun.CryptoHasher("sha256").update(contents).digest("hex")
        const expected = path.endsWith("/brief.ts") ? brief : checklist
        if (digest !== expected) {
          throw Error("Extension changed. Review it before packaging.")
        }
        return { contents, loader: "ts" }
      })
      build.onResolve({ filter: /^#/ }, ({ path }) => {
        const file = disabled.get(path)
        if (file) return { path: resolve("node_modules/@opencode/core/dist", file) }
      })
    },
  }],
})
