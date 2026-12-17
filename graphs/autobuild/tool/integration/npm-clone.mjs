// Run inside the image. Each npm package directory gets its own lock receipt.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

const [, , mode, ...dirs] = process.argv;
if (!["install", "check"].includes(mode) || !dirs.length) throw Error("expected install|check and npm directories");
for (const dir of dirs) {
  const root = path.resolve(dir);
  if (realpathSync(root) !== root || path.relative(process.cwd(), root).startsWith("..")) throw Error("use clone-local packages");
  const modules = path.join(root, "node_modules");
  if (lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("refusing linked node_modules");
  const digest = () => {
    const hash = createHash("sha256").update(process.version).update(process.arch);
    for (const name of ["package.json", "package-lock.json"]) hash.update(readFileSync(path.join(root, name)));
    return hash.digest("hex");
  };
  const stamp = path.join(modules, ".autobuild-lock");
  if (mode === "install") {
    const before = digest();
    execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: root, stdio: "inherit" });
    if (before !== digest() || !existsSync(modules) || realpathSync(modules) !== modules) throw Error("install changed package inputs or location");
    writeFileSync(stamp, before, { flag: "wx" });
  }
  if (realpathSync(modules) !== modules || readFileSync(stamp, "utf8") !== digest()) throw Error("reinstall dependencies in " + dir);
}
