'use strict';

/**
 * ai-router · capability-registry.js
 * Declarative registry for AI capabilities and quick presets.
 * Future AI features only need to register one entry here.
 */

const PRESETS = Object.freeze({
  local: Object.freeze({
    id: 'local',
    label: '纯本地',
    apply: {
      subject: { mode: 'local' },
      center: { mode: 'fuselage' },
      dust: { mode: 'local', strategy: 'focus_crop', deliveryMode: 'multi_image', inputView: 'dual_orig_eq' },
      horizon: { mode: 'local' },
      verifier: { enabled: false, mode: 'math_only', maxRounds: 1, reexportLrFinal: false }
    }
  }),
  hybrid: Object.freeze({
    id: 'hybrid',
    label: '混合增强',
    apply: {
      subject: { mode: 'hybrid' },
      center: { mode: 'fuselage' },
      dust: { mode: 'hybrid', strategy: 'focus_crop', deliveryMode: 'multi_image', inputView: 'dual_orig_eq' },
      horizon: { mode: 'local' },
      verifier: { enabled: true, mode: 'math_then_vlm', maxRounds: 3, reexportLrFinal: false }
    }
  })
});

const CAPABILITY_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'subject',
    code: 'SUBJECT',
    label: '主体识别',
    lockedLocal: false,
    modes: [
      { value: 'local', label: '本地 AI' },
      { value: 'hybrid', label: 'AI 描边+本地精修' },
      { value: 'sam_hybrid', label: 'AI 定位+SAM 抠边' },
      { value: 'external', label: '外部直出' }
    ]
  }),
  Object.freeze({
    id: 'center',
    code: 'CENTER',
    label: '居中检查',
    lockedLocal: false,
    modes: [
      { value: 'fuselage', label: '机身筒体' },
      { value: 'bbox', label: '整机外接框' }
    ]
  }),
  Object.freeze({
    id: 'dust',
    code: 'DUST',
    label: '脏点识别',
    lockedLocal: false,
    modes: [
      { value: 'local', label: '本地' },
      { value: 'hybrid', label: '混合' },
      { value: 'external', label: '外部' },
      { value: 'dual_fuse', label: '双引擎融合' }
    ]
  }),
  Object.freeze({
    id: 'horizon',
    code: 'HORIZON',
    label: '地平线',
    lockedLocal: false,
    modes: [
      { value: 'local', label: '本地 Hough' },
      { value: 'external', label: '外部辅助' }
    ]
  }),
  Object.freeze({
    id: 'verifier',
    code: 'VERIFIER',
    label: '复查验货',
    lockedLocal: false,
    modes: [
      { value: 'math_only', label: '数学残差' },
      { value: 'math_then_vlm', label: '残差+外部复查' },
      { value: 'all_vlm', label: '全量外部终检' }
    ]
  }),
  Object.freeze({
    id: 'ocr',
    code: 'OCR',
    label: '注册号 OCR',
    lockedLocal: true,
    modes: [{ value: 'local', label: '仅本地离线' }]
  })
]);

const ROADMAP_CAPABILITIES = Object.freeze([
  Object.freeze({ id: 'auto_retouch', code: 'ROADMAP', label: '自动修图' })
]);

function detectPreset(capabilities) {
  const c = capabilities || {};
  for (const key of Object.keys(PRESETS)) {
    const p = PRESETS[key].apply;
    const okDust = c.dust && c.dust.mode === p.dust.mode &&
      c.dust.strategy === p.dust.strategy &&
      c.dust.deliveryMode === p.dust.deliveryMode &&
      c.dust.inputView === p.dust.inputView;
    const okSubj = c.subject && c.subject.mode === p.subject.mode;
    const okCtr = !c.center || !p.center || c.center.mode === p.center.mode;
    const okHor = c.horizon && c.horizon.mode === p.horizon.mode;
    const okVer = c.verifier && !!c.verifier.enabled === !!p.verifier.enabled &&
      c.verifier.mode === p.verifier.mode &&
      Number(c.verifier.maxRounds) === Number(p.verifier.maxRounds);
    if (okDust && okSubj && okCtr && okHor && okVer) return key;
  }
  return 'custom';
}

function getRegistrySnapshot() {
  return {
    presets: Object.keys(PRESETS).map((k) => ({ id: PRESETS[k].id, label: PRESETS[k].label })),
    capabilities: CAPABILITY_REGISTRY.slice(),
    roadmap: ROADMAP_CAPABILITIES.slice()
  };
}

module.exports = {
  PRESETS,
  CAPABILITY_REGISTRY,
  ROADMAP_CAPABILITIES,
  detectPreset,
  getRegistrySnapshot
};
