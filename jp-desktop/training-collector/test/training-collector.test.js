'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createTrainingStore, exportBundleToFile } = require('../index');

test('training-collector: categorizes ai_external vs human_corrected, strips PII, marks conflicts, exports valid zip', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-train-test-'));
  try {
    const store = createTrainingStore({ userDataDir: dir });
    const fakeKey = 'aabbccdd11223344aabbccdd11223344';

    store.appendSample({
      task: 'dust',
      origin: 'ai_external',
      splitKey: fakeKey,
      sourceModel: { kind: 'http_api', provider: 'openai', model: 'gpt-4.1' },
      media: { orig: Buffer.from([1, 2, 3, 4]), eq: Buffer.from([5, 6, 7, 8]), w: 384, h: 384 },
      label: { items: [{ kind: 'dust', cx: 0.5, cy: 0.5, r: 0.02 }], apiKey: 'sk-SECRET-LEAK', gpsLat: 31.14, localPath: '/Users/secret/raw.CR3' }
    });

    // Adding human correction on same splitKey marks AI pseudo-label as conflictWithHuman: true
    store.appendSample({
      task: 'dust',
      origin: 'human_corrected',
      splitKey: fakeKey,
      label: { items: [{ kind: 'dust', cx: 0.51, cy: 0.49, r: 0.025 }] }
    });

    const aiRows = store.readBucket('dust', 'ai_external');
    assert.equal(aiRows.length, 1);
    assert.equal(aiRows[0].conflictWithHuman, true);
    const rawAi = JSON.stringify(aiRows[0]);
    assert.equal(rawAi.includes('sk-SECRET-LEAK'), false);
    assert.equal(rawAi.includes('gpsLat'), false);
    assert.equal(rawAi.includes('/Users/secret'), false);

    const outZip = path.join(dir, 'bundle.zip');
    const exp = exportBundleToFile(store, outZip, {
      legacyFeedback: { records: [{ file: 'legacy.jpg', added: [{ nx: 0.2, ny: 0.3 }] }] }
    });
    assert.equal(exp.ok, true);
    assert.equal(exp.manifest.privacy.apiKeysIncluded, false);
    assert.equal(exp.manifest.counts.dust.ai_external, 1);
    assert.equal(exp.manifest.counts.dust.human_corrected, 2);

    // Verify ZIP integrity with Python zipfile
    const names = execFileSync('python3', ['-c', `import zipfile, json, sys; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps(z.namelist()))`, outZip], { encoding: 'utf8' });
    const list = JSON.parse(names);
    assert.ok(list.includes('manifest.json'));
    assert.ok(list.includes('records.jsonl'));
    assert.ok(list.includes('dust/ai_external/samples.jsonl'));
    assert.ok(list.includes('dust/human_corrected/samples.jsonl'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
