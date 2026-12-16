// Reuse the verified portable runtime and compile the local settings UI.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, cpSync } from "node:fs";
import { build as buildUi } from "vite";
import { resolve, join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const root = resolve(import.meta.dirname, "..");
const out = join(root, "release", "Work-0.42");
const app = join(out, "resources", "app");
const [portable, seven = "7z.exe"] = process.argv.slice(2);
const build = join(root, ".build");
const archive = join(build, "app-64.7z");
const extract = (...args) => execFileSync(seven, args, { windowsHide: true, maxBuffer: 100*1024*1024 });
if (existsSync(join(out, "resources", "app.asar"))) throw new Error("Unexpected app.asar in output");
if (!existsSync(join(out, "Accio Switch.exe"))) {
  const hash = createHash("sha256").update(readFileSync(portable)).digest("hex");
  if (hash !== "672c0586ab2f6a225500713e8349feaafdd67e33d2c5ce7a5e2317a4c263ffe2") {
    throw new Error("Expected the original Accio-Switch-0.4.6.exe");
  }
  extract("e", portable, "-o"+build, "app-64.7z", "-r", "-y");
  extract("x", archive, "-o"+out, "-x!resources\\*", "-y");
}
await buildUi({ root, configLoader: "native" });
cpSync(join(root, "dist"), join(app, "dist"), { recursive: true });
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
writeFileSync(join(app, "package.json"), JSON.stringify({ name: pkg.name, version: pkg.version, main: pkg.main }));
for (const file of ["LICENSE", ...["main.cjs","preload.cjs","direct-windows.json","profile-fields.json","protocol.cjs","routing.cjs","app-icon.png","tray-icon.png","tray-icon-16.png"].map(f => "electron/"+f)]) {
  mkdirSync(dirname(join(app, file)), {recursive:true});
  copyFileSync(join(root, file), join(app, file));
}
console.log(join(out, "Accio Switch.exe"));

