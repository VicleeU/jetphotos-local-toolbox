'use strict';

const fs = require('fs');
const path = require('path');

const KEEP_LPROJ = new Set(['zh_CN.lproj', 'en.lproj']);
const KEEP_WIN_PAKS = new Set(['zh-CN.pak', 'en-US.pak']);

function rmIfExists(p) {
  if (fs.existsSync(p)) {
    fs.rmSync(p, { recursive: true, force: true });
    return true;
  }
  return false;
}

function pruneLprojDir(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(dirPath)) {
    if (!name.endsWith('.lproj')) continue;
    if (KEEP_LPROJ.has(name)) continue;
    fs.rmSync(path.join(dirPath, name), { recursive: true, force: true });
    removed++;
  }
  return removed;
}

function pruneWinLocales(localesDir) {
  if (!fs.existsSync(localesDir)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(localesDir)) {
    if (!name.endsWith('.pak')) continue;
    if (KEEP_WIN_PAKS.has(name)) continue;
    fs.rmSync(path.join(localesDir, name), { force: true });
    removed++;
  }
  return removed;
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName === 'darwin') {
    const appName = context.packager.appInfo.productFilename + '.app';
    const appPath = path.join(context.appOutDir, appName);

    const targets = [
      path.join(appPath, 'Contents', 'Resources'),
      path.join(
        appPath,
        'Contents',
        'Frameworks',
        'Electron Framework.framework',
        'Versions',
        'A',
        'Resources'
      )
    ];

    let totalRemoved = 0;
    for (const dir of targets) {
      totalRemoved += pruneLprojDir(dir);
    }

    // macOS uses native Apple Vision + CoreML (jp-vision); strip Windows ONNX/sharp unpacked blobs to keep .app lean
    const unpackedNm = path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules');
    rmIfExists(path.join(unpackedNm, 'onnxruntime-node'));
    rmIfExists(path.join(unpackedNm, 'sharp'));
    rmIfExists(path.join(unpackedNm, '@img'));
    console.log(`  • afterPack(mac): pruned ${totalRemoved} non-zh_CN/en .lproj bundles & stripped unused win32 ONNX blobs`);
    return;
  }

  if (context.electronPlatformName === 'win32') {
    const appOutDir = context.appOutDir;
    const localesRemoved = pruneWinLocales(path.join(appOutDir, 'locales'));

    const unpackedNm = path.join(appOutDir, 'resources', 'app.asar.unpacked', 'node_modules');

    // Keep ONLY win32/x64 in onnxruntime-node (drops darwin, linux, win32/arm64 -> saves ~140 MB)
    const ortNapi = path.join(unpackedNm, 'onnxruntime-node', 'bin', 'napi-v6');
    if (fs.existsSync(ortNapi)) {
      rmIfExists(path.join(ortNapi, 'darwin'));
      rmIfExists(path.join(ortNapi, 'linux'));
      rmIfExists(path.join(ortNapi, 'win32', 'arm64'));
    }

    // Keep ONLY win32-x64 in @img (drops darwin-arm64 & linux prebuilds)
    const imgDir = path.join(unpackedNm, '@img');
    if (fs.existsSync(imgDir)) {
      for (const name of fs.readdirSync(imgDir)) {
        if (/darwin|linux|arm64/i.test(name)) {
          rmIfExists(path.join(imgDir, name));
        }
      }
    }

    // Fail-fast integrity verification for Windows native AI dependencies & all 7 ONNX models
    const requiredFiles = [
      path.join(ortNapi, 'win32', 'x64', 'onnxruntime_binding.node'),
      path.join(ortNapi, 'win32', 'x64', 'onnxruntime.dll'),
      path.join(ortNapi, 'win32', 'x64', 'DirectML.dll'),
      path.join(imgDir, 'sharp-win32-x64', 'lib', 'libvips-42.dll'),
      path.join(appOutDir, 'resources', 'index.html'),
      path.join(appOutDir, 'resources', 'jp-stats', 'jp-stats-engine.js'),
      path.join(appOutDir, 'resources', 'models-win', 'jp-pose.onnx'),
      path.join(appOutDir, 'resources', 'models-win', 'rmbg-1.4.onnx'),
      path.join(appOutDir, 'resources', 'models-win', 'jp-dust.onnx'),
      path.join(appOutDir, 'resources', 'models-win', 'jp-dust-refiner.onnx'),
      path.join(appOutDir, 'resources', 'models-win', 'jp-dust-refiner-v14.onnx'),
      path.join(appOutDir, 'resources', 'models-win', 'ppocr_det.onnx'),
      path.join(appOutDir, 'resources', 'models-win', 'ppocr_rec_en.onnx'),
      path.join(appOutDir, 'resources', 'models-win', 'ppocr_dict_en.txt'),
      path.join(appOutDir, 'resources', 'models-win', 'sam21_small_encoder.onnx'),
      path.join(appOutDir, 'resources', 'models-win', 'sam21_small_decoder.onnx')
    ];
    for (const f of requiredFiles) {
      if (!fs.existsSync(f)) {
        throw new Error(`afterPack(win32) integrity check failed: missing ${f}`);
      }
    }
    const sharpNode = fs.readdirSync(path.join(imgDir, 'sharp-win32-x64', 'lib')).find(n => n.endsWith('.node'));
    if (!sharpNode) {
      throw new Error('afterPack(win32) integrity check failed: missing sharp-win32-x64 .node binding');
    }

    // Embed custom app icon.ico + VersionInfo directly into the Windows PE executable (works natively on macOS without Wine!)
    const exePath = path.join(appOutDir, context.packager.appInfo.productFilename + '.exe');
    const icoPath = path.resolve(__dirname, '..', 'build', 'icon.ico');
    if (fs.existsSync(exePath) && fs.existsSync(icoPath)) {
      const ResEdit = require('resedit');
      const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
      const res = ResEdit.NtExecutableResource.from(exe);
      const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));

      const existingGroups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
      const targetId = existingGroups.length > 0 ? existingGroups[0].id : 1;
      const targetLang = existingGroups.length > 0 ? existingGroups[0].lang : 1033;
      ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
        res.entries,
        targetId,
        targetLang,
        iconFile.icons.map((item) => item.data)
      );

      const vis = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
      if (vis.length > 0) {
        const vi = vis[0];
        const verStr = String(context.packager.appInfo.version || '1.0.0');
        const verParts = verStr.split('.').map((n) => parseInt(n, 10) || 0);
        while (verParts.length < 4) verParts.push(0);
        vi.setFileVersion(verParts[0], verParts[1], verParts[2], verParts[3], targetLang);
        vi.setProductVersion(verParts[0], verParts[1], verParts[2], verParts[3], targetLang);
        vi.setStringValues(
          { lang: targetLang, codepage: 1200 },
          {
            FileDescription: context.packager.appInfo.productName,
            ProductName: context.packager.appInfo.productName,
            InternalName: context.packager.appInfo.productFilename,
            OriginalFilename: context.packager.appInfo.productFilename + '.exe',
            CompanyName: '图片试车台'
          }
        );
        vi.outputToResourceEntries(res.entries);
      }

      res.outputResource(exe);
      fs.writeFileSync(exePath, Buffer.from(exe.generate()));

      // Verify INTEGRITY resource is preserved and new icon count matches
      const verifyExe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
      const verifyRes = ResEdit.NtExecutableResource.from(verifyExe);
      const hasIntegrity = verifyRes.entries.some((e) => String(e.type) === 'INTEGRITY');
      const vGroups = ResEdit.Resource.IconGroupEntry.fromEntries(verifyRes.entries);
      if (!hasIntegrity || !vGroups.length || vGroups[0].icons.length !== iconFile.icons.length) {
        throw new Error(`afterPack(win32) PE icon patch verification failed: integrity=${hasIntegrity}, icons=${vGroups[0] ? vGroups[0].icons.length : 0}`);
      }
      console.log(`  • afterPack(win32): embedded ${vGroups[0].icons.length}-size icon.ico & VersionInfo into ${path.basename(exePath)} (INTEGRITY preserved)`);
    }

    console.log(`  • afterPack(win32): pruned ${localesRemoved} locale .pak files, kept win32-x64 ONNX+DirectML+sharp (${sharpNode}), verified all 7 ONNX models`);
  }
};
