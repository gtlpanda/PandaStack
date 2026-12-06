// A Codex CLI installed the way `npm install -g @openai/codex` lays it out:
// <prefix>/bin/codex -> ../lib/node_modules/@openai/codex/bin/codex.js, with the
// package.json two levels above the real file. Returns the PATH directory to add.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export function npmCodex(prefix, version, { target, name = "@openai/codex" } = {}) {
  const pkg = path.join(prefix, "lib", "node_modules", "@openai", "codex");
  mkdirSync(path.join(pkg, "bin"), { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, version }));
  // An inert script by default; `target` makes it forward to a scripted fake Codex.
  const body = target ? `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n` : "#!/bin/sh\nexit 0\n";
  writeFileSync(path.join(pkg, "bin", "codex.js"), body, { mode: 0o755 });
  mkdirSync(path.join(prefix, "bin"), { recursive: true });
  symlinkSync("../lib/node_modules/@openai/codex/bin/codex.js", path.join(prefix, "bin", "codex"));
  return path.join(prefix, "bin");
}

// A Codex CLI installed by the standalone installer (no npm):
// <home>/packages/standalone/releases/<version>-<target>/{bin/codex, codex-package.json},
// a `current` link to that release, and <bin>/codex -> <home>/packages/standalone/current/bin/codex.
// `manifest` overrides fields of codex-package.json. Returns the PATH directory to add.
export function standaloneCodex(root, version, { manifest = {}, target = "aarch64-apple-darwin" } = {}) {
  const standalone = path.join(root, "home", "packages", "standalone");
  const release = path.join(standalone, "releases", `${version}-${target}`);
  mkdirSync(path.join(release, "bin"), { recursive: true });
  writeFileSync(path.join(release, "bin", "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(path.join(release, "codex-package.json"), JSON.stringify({
    layoutVersion: 1, version, target, variant: "codex", entrypoint: "bin/codex", ...manifest,
  }));
  symlinkSync(release, path.join(standalone, "current"));
  mkdirSync(path.join(root, "bin"), { recursive: true });
  symlinkSync(path.join(standalone, "current", "bin", "codex"), path.join(root, "bin", "codex"));
  return path.join(root, "bin");
}
