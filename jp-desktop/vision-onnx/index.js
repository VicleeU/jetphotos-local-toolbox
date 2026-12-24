'use strict';

const fs = require('fs');
const path = require('path');
const ort = require('onnxruntime-node');

const sessionCache = new Map();
let modelsDirOverride = null;

function setModelsDir(dir) {
  modelsDirOverride = dir || null;
}

function getModelsDir() {
  if (modelsDirOverride) return modelsDirOverride;
  if (process.resourcesPath) {
    const prodDir = path.join(process.resourcesPath, 'models-win');
    if (fs.existsSync(prodDir)) return prodDir;
  }
  return path.resolve(__dirname, '..', 'models-win');
}

function getModelPath(filename) {
  return path.join(getModelsDir(), filename);
}

async function getSession(filename, opts = {}) {
  const fullPath = getModelPath(filename);
  if (sessionCache.has(fullPath)) {
    return sessionCache.get(fullPath);
  }
  if (!fs.existsSync(fullPath)) {
    throw new Error('ONNX model missing: ' + fullPath);
  }

  const allowDml = process.platform === 'win32' && opts.allowDml !== false;
  const sessionOptions = {
    graphOptimizationLevel: 'all',
    logSeverityLevel: 3
  };

  let sess = null;
  if (allowDml) {
    try {
      sess = await ort.InferenceSession.create(fullPath, {
        ...sessionOptions,
        executionProviders: ['dml', 'cpu']
      });
    } catch {
      sess = null;
    }
  }
  if (!sess) {
    sess = await ort.InferenceSession.create(fullPath, {
      ...sessionOptions,
      executionProviders: ['cpu']
    });
  }
  sessionCache.set(fullPath, sess);
  return sess;
}

const { extractMeta } = require('./meta');
const { detectFuselage, detectPoseOnBox } = require('./fuselage');
const { detectDust } = require('./dust');
const { detectRegistration } = require('./registration');
const { segmentWithSam } = require('./sam21');

module.exports = {
  setModelsDir,
  getModelsDir,
  getModelPath,
  getSession,
  extractMeta,
  detectFuselage: (input) => detectFuselage(input, { getSession }),
  detectPoseOnBox: (input, box) => detectPoseOnBox(input, box, { getSession }),
  detectDust: (origInput, eqInput, sens) => detectDust(origInput, eqInput, sens, { getSession }),
  detectRegistration: (input) => detectRegistration(input, { getSession, getModelPath }),
  segmentWithSam: (imgInput, prompt) => segmentWithSam(imgInput, prompt, { getSession })
};
