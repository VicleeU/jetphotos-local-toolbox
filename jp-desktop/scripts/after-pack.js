'use strict';

const fs = require('fs');
const path = require('path');

const KEEP_LPROJ = new Set(['zh_CN.lproj', 'en.lproj']);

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

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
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
  console.log(`  • afterPack: pruned ${totalRemoved} non-zh_CN/en .lproj locale bundles`);
};
