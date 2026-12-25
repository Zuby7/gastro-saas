/**
 * Preload for `build:cf` on Windows only (issue #241).
 *
 * OpenNext copies the traced `node_modules` and recreates pnpm's directory
 * symlinks, sometimes before the link target has been copied. Without an
 * explicit type, Node then creates a *file* symlink on Windows, and esbuild
 * fails with "Cannot read directory ...: Access is denied". Links whose target
 * does not exist yet are therefore created as directory links; every other
 * call keeps Node's own behaviour. Linux and macOS ignore the type.
 *
 * Loaded by the `build:cf` script through `node --require`.
 */
const fs = require("node:fs");
const path = require("node:path");
const { syncBuiltinESMExports } = require("node:module");

if (process.platform === "win32") {
  const typeFor = (target, link, type) => {
    if (type) return type;
    const resolved = path.resolve(path.dirname(String(link)), String(target));
    return fs.existsSync(resolved) ? undefined : "dir";
  };

  const { symlinkSync, symlink } = fs;
  const promiseSymlink = fs.promises.symlink;

  fs.symlinkSync = (target, link, type) => symlinkSync(target, link, typeFor(target, link, type));
  fs.symlink = (target, link, type, callback) => {
    const done = typeof type === "function" ? type : callback;
    const given = typeof type === "function" ? undefined : type;
    return symlink(target, link, typeFor(target, link, given), done);
  };
  fs.promises.symlink = (target, link, type) =>
    promiseSymlink(target, link, typeFor(target, link, type));
  syncBuiltinESMExports();
}
