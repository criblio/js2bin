
const Module = require('module');
const { brotliDecompressSync } = require('zlib');
const { join, dirname, basename, extname } = require('path');
const fs = require('fs');

// --- Bundle loading ---

function loadBundle(bundlePath) {
  let data = fs.readFileSync(bundlePath);
  // Future: data = verifyAndDecrypt(data, bundleMeta);
  if (bundlePath.endsWith('.br')) {
    data = brotliDecompressSync(data);
  }
  return data.toString('utf8');
}

// --- Manifest resolution ---

function findBundleDir() {
  return process.env.BIN2JS_BUNDLE_DIR || dirname(process.execPath);
}

function readManifest(bundleDir) {
  const manifestPath = join(bundleDir, 'bundles.json');
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(raw);
    if (!manifest.entry) {
      process.stderr.write(`[bin2js] bundles.json missing "entry" field\n`);
      process.exit(1);
    }
    return manifest;
  } catch (err) {
    if (err.code === 'ENOENT') {
      return null;
    }
    process.stderr.write(`[bin2js] failed to read bundles.json: ${err.message}\n`);
    process.exit(1);
  }
}

function inferEntryBundle(bundleDir) {
  const exeName = basename(process.execPath, extname(process.execPath));
  const candidates = [
    `${exeName}.bundle.js.br`,
    `${exeName}.bundle.js`,
    `${exeName}.js.br`,
    `${exeName}.js`,
  ];
  for (const candidate of candidates) {
    const fullPath = join(bundleDir, candidate);
    if (fs.existsSync(fullPath)) {
      return candidate;
    }
  }
  return null;
}

// --- Main bootstrap ---

const bundleDir = findBundleDir();
const manifest = readManifest(bundleDir);

let entryName;
if (manifest) {
  entryName = manifest.entry;
} else {
  entryName = inferEntryBundle(bundleDir);
  if (!entryName) {
    process.stderr.write(
      `[bin2js] no bundles.json and no entry bundle found next to ${process.execPath}\n` +
      `Looked for: <name>.bundle.js.br, <name>.bundle.js, <name>.js.br, <name>.js\n`
    );
    process.exit(1);
  }
}

const entryPath = join(bundleDir, entryName);
if (!fs.existsSync(entryPath)) {
  process.stderr.write(`[bin2js] entry bundle not found: ${entryPath}\n`);
  process.exit(1);
}

const source = loadBundle(entryPath);

const filename = entryName.endsWith('.br')
  ? join(bundleDir, entryName.slice(0, -3))
  : join(bundleDir, entryName);

const mod = new Module(process.execPath, null);
mod.id = '.';
mod.filename = filename;
process.mainModule = mod;

mod._compile(`

// initialize clustering
const cluster = require('cluster');
if (cluster.worker) {
   // NOOP - cluster worker already initialized, likely Node 12.x+
}else if (process.argv[1] && process.env.NODE_UNIQUE_ID) {
   cluster._setupWorker()
   delete process.env.NODE_UNIQUE_ID
} else {
  process.argv.splice(1, 0, __filename); // don't mess with argv in clustering
}

${source}

`, filename);
