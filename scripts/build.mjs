// Bundles src/cli.ts with all dependencies into dist/cli.js (§10.2) and
// collects the licenses of the bundled packages in THIRD-PARTY-NOTICES.md.
import { build } from "esbuild";
import { readFile, writeFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;

await rm(join(root, "dist"), { recursive: true, force: true });

const result = await build({
  entryPoints: [join(root, "src/cli.ts")],
  outfile: join(root, "dist/cli.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: true,
  legalComments: "none",
  metafile: true,
  // Optional native add-ons of ws; it works without them.
  external: ["bufferutil", "utf-8-validate"],
  banner: {
    // The CommonJS dependencies call require() for Node.js built-ins.
    js: [
      "#!/usr/bin/env node",
      'import { createRequire as __createRequire } from "node:module";',
      "const require = __createRequire(import.meta.url);",
    ].join("\n"),
  },
  logLevel: "warning",
});

// Find the bundled packages: node_modules/<name>/ or node_modules/@scope/<name>/
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  const match = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (match) packages.set(match[1], join(root, "node_modules", match[1]));
}

const sections = [];
for (const [name, dir] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  const licenseFile = (await readdir(dir)).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
  const text = licenseFile ? (await readFile(join(dir, licenseFile), "utf8")).trim() : `License: ${pkg.license}`;
  sections.push(`## ${name} ${pkg.version}\n\nLicense: ${pkg.license}\n\n\`\`\`text\n${text}\n\`\`\``);
}
await writeFile(
  join(root, "THIRD-PARTY-NOTICES.md"),
  `# Third-party notices\n\n` +
    `\`dist/cli.js\` bundles the following packages. Their licenses follow.\n\n` +
    `${sections.join("\n\n")}\n`,
);

const size = (await readFile(join(root, "dist/cli.js"))).length;
console.log(`dist/cli.js: ${(size / 1024).toFixed(1)} KiB, bundled packages: ${[...packages.keys()].join(", ")}`);
