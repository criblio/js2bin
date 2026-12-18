#!/usr/bin/env node

const { ExternalBuilder } = require('./src/ExternalBuilder');
const { NodeJsBuilder } = require('./src/NodeBuilder');
const { log } = require('./src/util');
const fs = require('fs');

function usage(msg) {
  if (msg) { console.log(`ERROR: ${msg}`); }
  console.log(`usage: ${process.argv[1]} command <command-args>
command: --build, --ci, --help
command-args: take the form of --name=value

--build: assemble a deployment package with the pre-compiled binary and external bundles.
  --node:     NodeJS version to use.
              e.g. --node=22.23.5
  --platform: Platform to build for.
              e.g. --platform=linux --platform=windows
  --entry:    Path to the entry bundle (the primary JS file loaded at startup). Required.
              e.g. --entry=/path/to/cribl.bundle.js
  --bundle:   (opt) Path to an additional bundle file. Can specify more than one.
              .js files are brotli-compressed; .br files are copied as-is.
              e.g. --bundle=pg.bundle.js.br --bundle=mysql2.bundle.js.br
  --name:     (opt) Output binary name
              e.g. --name=cribl.exe
  --output:   (opt) Output directory (default: ./dist/)
              e.g. --output=/path/to/output
  --arch:     (opt) Architecture to build for (default: x64)
  --build-version: (opt) Build version identifier (default: v1)
              e.g. --build-version=v2
  --download-url: (opt) Custom URL to download pre-built binaries from
              e.g. --download-url=https://example.com/binaries/
  --cache     (opt) Cache any pre-built binaries used, to avoid redownload
  --dir:      (opt) Working directory, if not specified use cwd

--ci: build NodeJS with the external bundle loader (no embedded placeholders).
  --node: NodeJS version to build from source.
          e.g. --node=22.23.5
  --commitHash: (opt) Git commit hash to build from.
  --dir:       (opt) Working directory, if not specified use cwd
  --cache:     (opt) whether to keep build in the cache
  --upload:    (opt) whether to upload node build to github releases
  --clean:     (opt) whether to clean up after the build
  --container: (opt) build using builder container rather than local dev tools
  --arch:      (opt) build on a specific architecture
  --pointer-compress: (opt) whether to enable pointer compression
  --build-version: (opt) Build version identifier (default: v1)

--help: print this help message
`);
  process.exit(1);
}

function parseArgs() {
  const args = {};
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (!arg.startsWith('--')) {
      return usage(`invalid argument: ${arg}`);
    }

    if (arg === '--help') {
      return usage();
    }

    const eqIdx = arg.indexOf('=');
    const name = eqIdx < 0 ? arg.substr(2) : arg.slice(2, eqIdx);
    const value = eqIdx < 0 ? true : arg.slice(eqIdx + 1);
    if (args[name] !== undefined) {
      if (Array.isArray(args[name])) { args[name].push(value); } else { args[name] = [args[name], value]; }
    } else {
      args[name] = value;
    }
  }

  if (!args.build && !args.ci) {
    return usage('must use either --build or --ci');
  }
  args.node = (args.node || '22.23.5');
  args.platform = (args.platform || NodeJsBuilder.platform());
  args.container = (args.container || false);
  args.ptrCompression = (args['pointer-compress'] == 'true');
  args.buildVersion = (args['build-version'] || 'v1');
  args.downloadUrl = (args['download-url'] || undefined);
  return args;
}

function asArray(val) {
  if (val === undefined) return [];
  return Array.isArray(val) ? val : [val];
}

const args = parseArgs();
let p = Promise.resolve();

if (args.build) {
  const entry = args.entry;
  if (!entry) usage('missing required arg: --entry');
  if (!fs.existsSync(entry)) {
    console.log(`ERROR: entry file not found: ${entry}`);
    process.exit(1);
  }

  const bundles = asArray(args.bundle);
  for (const b of bundles) {
    if (!fs.existsSync(b)) {
      console.log(`ERROR: bundle file not found: ${b}`);
      process.exit(1);
    }
  }

  const builder = new ExternalBuilder(args.dir, args.node, args.buildVersion, undefined);
  const arch = args.arch || 'x64';
  const plat = args.platform;

  log(`assembling deployment package: version=${args.node}, plat=${plat}, arch=${arch}, entry=${entry}`);
  p = builder.buildExternal(plat, arch, entry, bundles, args.output, args.cache, args.downloadUrl, args.name);
  p = p.catch(err => { log(err); process.exitCode = 1; });

} else if (args.ci) {
  const versions = asArray(args.node) .length ? asArray(args.node) : [args.node];
  const archs = asArray(args.arch || 'x64');
  versions.forEach(version => {
    let lastBuilder;
    archs.forEach(arch => {
      const builder = new ExternalBuilder(args.dir, version, args.buildVersion, args.commitHash);
      lastBuilder = builder;
      p = p.then(() => {
        log(`building external binary for version=${version}, arch=${arch}`);
        return builder.buildFromSource(args.upload, args.cache, args.container, arch, args.ptrCompression);
      });
    });
    if (args.clean) { p = p.then(() => lastBuilder.cleanupBuild().catch(err => log(err))); }
  });
  p = p.catch(err => { log(err); process.exitCode = 1; });

} else {
  usage();
}
