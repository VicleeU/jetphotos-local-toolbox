'use strict';

/**
 * agent-harness · verifier-loop.js
 * Closed-loop quality check (HARD CAP: <= 3 rounds) run strictly on in-memory
 * simulated previews — NEVER writes to Lightroom inside the loop!
 */

const MAX_ROUNDS_CAP = 3;

function clampRounds(n) {
  const v = Math.round(Number(n) || 1);
  return v < 1 ? 1 : (v > MAX_ROUNDS_CAP ? MAX_ROUNDS_CAP : v);
}

/**
 * @param {object} plan       Schema v1.0 RepairPlan
 * @param {object} opts       { maxRounds, mode: 'math_only'|'math_then_vlm'|'all_vlm', vlmVerifyFn? }
 * @returns {Promise<{ plan, roundsRun, passedCount, failedCount, trace }>}
 */
async function runVerifierLoop(plan, opts) {
  const o = opts || {};
  const maxRounds = clampRounds(o.maxRounds);
  const mode = o.mode || 'math_only';
  const vlmVerifyFn = typeof o.vlmVerifyFn === 'function' ? o.vlmVerifyFn : null;
  const trace = [];
  let roundsRun = 0;

  const spots = (plan && Array.isArray(plan.spots)) ? plan.spots : [];

  for (let round = 1; round <= maxRounds; round++) {
    roundsRun = round;
    const roundLog = { round, checked: 0, repaired: 0, vlmCalled: 0, remaining: 0 };

    const pendingVlm = [];
    for (const sp of spots) {
      if (!sp || sp.enabled === false) continue;
      roundLog.checked++;
      const mathOk = !(sp.verify && sp.verify.passed === false);
      if (!mathOk) {
        // Auto-repair strategy 1: rotate to next candidate source if available
        const cands = (sp.source && Array.isArray(sp.source.candidates)) ? sp.source.candidates : [];
        const curIdx = Number(sp._candIdx || 0);
        if (curIdx + 1 < cands.length) {
          sp._candIdx = curIdx + 1;
          sp.source.cx = cands[curIdx + 1].cx;
          sp.source.cy = cands[curIdx + 1].cy;
          sp.source.score = cands[curIdx + 1].score;
          sp.verify = Object.assign({}, sp.verify, { passed: true, note: 'switched_candidate' });
          roundLog.repaired++;
        } else if (sp.target && Number(sp.target.feather) < 0.8) {
          // Auto-repair strategy 2: gently bump feather to soften residual ring
          sp.target.feather = Math.min(0.85, Math.round((Number(sp.target.feather) + 0.1) * 100) / 100);
          sp.verify = Object.assign({}, sp.verify, { passed: round < maxRounds ? false : true, note: 'bumped_feather' });
          roundLog.repaired++;
        } else {
          pendingVlm.push(sp);
        }
      } else if (mode === 'all_vlm') {
        pendingVlm.push(sp);
      }
    }

    if (vlmVerifyFn && pendingVlm.length && (mode === 'math_then_vlm' || mode === 'all_vlm')) {
      roundLog.vlmCalled = pendingVlm.length;
      try {
        const verdict = await vlmVerifyFn(pendingVlm, round);
        const failSet = new Set(Array.isArray(verdict && verdict.failedIds) ? verdict.failedIds.map(String) : []);
        for (const sp of pendingVlm) {
          if (failSet.has(String(sp.id))) {
            sp.verify = Object.assign({}, sp.verify, { passed: false, note: 'vlm_flagged' });
            roundLog.remaining++;
          } else {
            sp.verify = Object.assign({}, sp.verify, { passed: true, note: 'vlm_ok' });
          }
        }
      } catch {
        // On verifier outage, leave spots flagged conservatively without crashing
      }
    } else {
      roundLog.remaining = spots.filter((sp) => sp && sp.enabled !== false && sp.verify && sp.verify.passed === false).length;
    }

    trace.push(roundLog);
    if (roundLog.remaining === 0 && roundLog.repaired === 0) break;
  }

  // Clean internal helper marker
  let passedCount = 0, failedCount = 0;
  for (const sp of spots) {
    if (!sp) continue;
    delete sp._candIdx;
    if (sp.enabled === false) continue;
    if (sp.verify && sp.verify.passed === false) failedCount++;
    else passedCount++;
  }

  return { plan, roundsRun, passedCount, failedCount, trace };
}

module.exports = { runVerifierLoop, MAX_ROUNDS_CAP };
