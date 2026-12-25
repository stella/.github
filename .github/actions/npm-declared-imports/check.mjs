import { checkPackage } from "./imports.mjs";

const inputs = [
  ...process.argv.slice(2),
  ...(process.env.PACKAGES ?? "").split(/\r?\n/),
].map((input) => input.trim()).filter(Boolean);
if (inputs.length === 0) {
  console.error("::error::Name at least one package directory or tarball.");
  process.exit(2);
}
const findings = inputs.flatMap(checkPackage);
for (const finding of findings) console.error(`::error::${finding}`);
if (findings.length > 0) {
  console.error("Declare the package as a dependency, bundle it, or stop publishing the file.");
  process.exit(1);
}
console.log(`Declared imports: ${inputs.length} package(s) passed.`);
