
const { NodeJsBuilder } = require('./NodeBuilder');
const { log, mkdirp } = require('./util');
const { brotliCompressSync } = require('zlib');
const zlib = require('zlib');
const { join, dirname, basename, resolve, extname } = require('path');
const fs = require('fs');

function buildName(platform, arch, version, buildVersion) {
  return `${platform}-${arch}-${version}-${buildVersion}-external`;
}

class ExternalBuilder extends NodeJsBuilder {
  constructor(cwd, version, buildVersion, commitHash) {
    // Pass a dummy appFile — ExternalBuilder doesn't embed an app.
    // The appName and overlay fields are unused.
    super(cwd, version, '__dummy__', 'external', undefined, buildVersion, commitHash, '', false, '', '');
    this.placeHolderSizeMB = 0;
  }

  // Override: install only the external loader, no placeholders
  prepareNodeJsBuild() {
    const tpmContent = fs.readFileSync(join(this.srcDir, '_third_party_main_external.js'), 'utf8');
    const destPath = this.nodePath('lib', '_third_party_main.js');
    fs.writeFileSync(destPath, tpmContent);
    return Promise.resolve();
  }

  // Override: different naming scheme (no MB size suffix)
  uploadNodeBinary(name, uploadBuild, cache, arch, ptrCompression) {
    if (!name) {
      const prettyPlatform = {
        win32: 'windows', darwin: 'darwin', linux: 'linux',
      };
      const platform = prettyPlatform[process.platform] + (ptrCompression ? '-ptrc' : '');
      arch = NodeJsBuilder.getArch(arch);
      name = buildName(platform, arch, this.version, this.buildVersion);
    }
    return super.uploadNodeBinary(name, uploadBuild, cache, arch, ptrCompression);
  }

  cachedBuildUrl(platform, arch, customDownloadUrl) {
    const name = buildName(platform, arch, this.version, this.buildVersion);
    const pkg = require('../package.json');
    const baseUrl = customDownloadUrl || `https://github.com/criblio/js2bin/releases/download/v${pkg.version}/`;
    return `${baseUrl}${name}`;
  }

  downloadCachedBuild(platform, arch, customDownloadUrl) {
    const name = buildName(platform, arch, this.version, this.buildVersion);
    const filename = join(this.cacheDir, name);
    if (fs.existsSync(filename)) {
      log(`build name=${name} already downloaded, using it`);
      return Promise.resolve(filename);
    }
    const url = this.cachedBuildUrl(platform, arch, customDownloadUrl);
    const { download } = require('./util');
    return download(url, filename);
  }

  // Assemble deployment package: copy binary + process bundles + generate manifest
  buildExternal(platform = 'linux', arch = 'x64', entryFile, bundleFiles = [], outDir, cache = false, customDownloadUrl, binaryName) {
    entryFile = resolve(entryFile);
    outDir = resolve(outDir || './dist');

    return this.downloadCachedBuild(platform, arch, customDownloadUrl)
      .then(cachedFile => {
        return mkdirp(outDir).then(() => cachedFile);
      })
      .then(cachedFile => {
        // Copy binary
        const isWindows = platform === 'windows' || platform === 'win32';
        const ext = isWindows ? '.exe' : '';
        const outName = binaryName || `app${ext}`;
        const binaryDest = join(outDir, outName);
        fs.copyFileSync(cachedFile, binaryDest);
        if (!isWindows) {
          fs.chmodSync(binaryDest, 0o755);
        }
        if (!cache) {
          fs.unlinkSync(cachedFile);
        }
        log(`copied binary to ${binaryDest}`);

        // Process entry bundle
        const entryOut = this._processBundle(entryFile, outDir);
        log(`entry bundle: ${entryOut}`);

        // Process additional bundles
        const bundleOuts = [];
        for (const bf of bundleFiles) {
          const out = this._processBundle(resolve(bf), outDir);
          bundleOuts.push(out);
          log(`bundle: ${out}`);
        }

        // Generate manifest
        const allBundles = [entryOut, ...bundleOuts];
        const manifest = {
          version: 1,
          entry: basename(entryOut),
          bundles: {},
        };
        for (const b of allBundles) {
          const stat = fs.statSync(b);
          manifest.bundles[basename(b)] = { size: stat.size };
        }
        const manifestPath = join(outDir, 'bundles.json');
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
        log(`manifest written to ${manifestPath}`);

        return outDir;
      });
  }

  // Compress a .js file to .br, or copy a .br file as-is.
  // Returns the output file path.
  _processBundle(inputPath, outDir) {
    const name = basename(inputPath);
    if (name.endsWith('.br')) {
      const dest = join(outDir, name);
      fs.copyFileSync(inputPath, dest);
      return dest;
    }
    // Compress .js → .br
    const raw = fs.readFileSync(inputPath);
    const compressed = brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: zlib.constants.BROTLI_MAX_QUALITY,
        [zlib.constants.BROTLI_PARAM_LGWIN]: zlib.constants.BROTLI_MAX_WINDOW_BITS,
      },
    });
    const dest = join(outDir, name + '.br');
    fs.writeFileSync(dest, compressed);
    return dest;
  }
}

module.exports = { ExternalBuilder };
