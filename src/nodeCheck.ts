// Imported first by the CLI, so that it runs before anything else (§10.2).
const REQUIRED_MAJOR = 22;
const major = Number(process.versions.node.split(".")[0]);
if (major < REQUIRED_MAJOR) {
  process.stderr.write(
    `agama-discovery-server needs Node.js ${REQUIRED_MAJOR} or newer, but this is Node.js ${process.versions.node}.\n` +
      "Install a newer Node.js from https://nodejs.org/ or with your package manager.\n",
  );
  process.exit(1);
}

export {};
