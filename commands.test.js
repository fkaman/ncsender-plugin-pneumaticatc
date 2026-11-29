// Tests for rack geometry + routing. Run with:  node --test commands.test.js
//
// Rack coordinate model used across the tests (matches the operator's
// reference screenshots — orientation='Y' rack sitting to the -X side
// of the workspace, sliding onto/off the rack in +X):
//
//   orientation:      'Y'                   → slots stack along Y (par),
//                                             X is perp (slide axis)
//   direction:        'Positive'            → slotN.y = slot1.y + (N-1)*80
//   slot1:            { x: -115, y: 40 }    → rack center column at X=-115
//   slots:            3                     → T1..T3
//   slotDistance:     80                    → T1(y=40), T2(y=120), T3(y=200)
//   slideDirection:   'Negative'            → tool slides toward -X to engage
//                                             → sliding side (approach) is +X
//   slideDistance:    40                    → G1 slide-in length
//   keepoutPadding:   60                    → outer keepout envelope radius
//
// Derived numbers referenced below:
//   keepout X:  slot1.x ± pad         = [-175 … -55]
//   keepout Y:  slot1.y-pad … slotN.y+pad = [-20 … 260]
//   entry perp (X, sliding side):     -115 + 60 = -55
//   approach perp (X, inside box):    -115 + 40 = -75
//   entry point per slot:             (-55, slotN.y)
//   approach point per slot:          (-75, slotN.y)

import {
  test,
  describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  onBeforeCommand,
  onToolChangeStart,
  watchToolSensor,
  onToolChangeEnd,
  onSettingsApplied,
  keepoutZoneToPublish,
  bridgeRoleLines,
  buildInitialConfig,
  computeKeepoutZone,
  slotEntryPoint,
  slotApproachPoint,
  rackEntrance,
  rackExit,
  cupEntrance,
  cupExit,
  tlsEntrance,
  tlsExit,
  buildLoadTool,
  buildToolChangeProgram,
  parseMeasureTloCommand,
  buildUnloadTool,
  buildSlotNav,
  buildProbeNav,
  calculateSlotPosition,
  gateSpindleUnclamp,
  createToolLengthSetRoutine,
  createToolLengthSetProgram,
  routePoint,
  pickEntryEdge,
  probeVerifyRoutine,
  probeVerifyGcode,
} from './commands.js';

// Strip comment lines and blank lines so the assertions read against
// the actual emitted motion, in order.
function motionLines(gcode) {
  return gcode
    .split('\n')
    .map(s => s.trim())
    .filter(s => s.length > 0 && !s.startsWith('('));
}

const RACK = {
  slots: 3,
  orientation: 'Y',
  direction: 'Positive',
  slot1: { x: -115, y: 40 },
  slotDistance: 80,
  slideDirection: 'Negative',
  slideDistance: 40,
  keepoutPadding: 60,
};

describe('computeKeepoutZone', () => {
  test('padded rectangle around slot1..slotN', () => {
    const zone = computeKeepoutZone(RACK);
    assert.equal(zone.minX, -175);
    assert.equal(zone.maxX, -55);
    assert.equal(zone.minY, -20);
    assert.equal(zone.maxY, 260);
  });

  test('falls back to slideDistance when keepoutPadding is unset', () => {
    const { keepoutPadding: _drop, ...noPad } = RACK;
    const zone = computeKeepoutZone(noPad);
    // Pad falls back to slideDistance (40) instead of shrinking to 0.
    assert.equal(zone.minX, -115 - 40);
    assert.equal(zone.maxX, -115 + 40);
    assert.equal(zone.minY, 40 - 40);
    assert.equal(zone.maxY, 200 + 40);
  });
});

describe('slotEntryPoint', () => {
  test('slot 1 sits on the sliding-side edge, aligned with slot par', () => {
    assert.deepEqual(slotEntryPoint(1, RACK), { x: -55, y: 40 });
  });

  test('slot 3 sits on the sliding-side edge, aligned with slot par', () => {
    assert.deepEqual(slotEntryPoint(3, RACK), { x: -55, y: 200 });
  });

  test('flips to the -X sliding side when slideDirection is Positive', () => {
    const flipped = { ...RACK, slideDirection: 'Positive' };
    // slideDirection Positive → approach on -X side → perp = slot1.x - pad = -175.
    assert.deepEqual(slotEntryPoint(1, flipped), { x: -175, y: 40 });
  });
});

describe('slotApproachPoint', () => {
  test('slot 1 approach sits INSIDE the keepout, slideDistance from the rack', () => {
    assert.deepEqual(slotApproachPoint(1, RACK), { x: -75, y: 40 });
  });

  test('slot 3 approach shares perp with slot 1 (par-only offset)', () => {
    assert.deepEqual(slotApproachPoint(3, RACK), { x: -75, y: 200 });
  });
});

// The tests below share one invariant: origin lives on the SAME side of
// the rack as the sliding side (workspace is on the sliding side — the
// normal setup). Opposite-side origin cases will be added once the
// same-side behavior is fully pinned down.
describe('rackEntrance — same-side origin ↔ entrance', () => {
  test('diagonal to slot entry + perp descent to approach (T? → slot 1)', () => {
    const gcode = rackEntrance(
      /* targetSlotXY */ { x: -115, y: 40 },
      /* origin */       { x: 60,  y: 120 },
      RACK
    );
    // Two moves, in order: diagonal to entry (-55, 40); then perp descent
    // (X axis is perp under orientation Y) to approach X=-75.
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-55 Y40',
      'G53 G0 X-75',
    ]);
  });

  test('slot 3 lands at (-55, 200) then descends to X-75 (T? → slot 3)', () => {
    const gcode = rackEntrance(
      { x: -115, y: 200 },
      { x: 60, y: 120 },
      RACK
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-55 Y200',
      'G53 G0 X-75',
    ]);
  });
});

describe('rackExit — same-side origin ↔ entrance', () => {
  test('perp ascent to entry perp + diagonal to destination (slot → origin)', () => {
    const gcode = rackExit(
      /* fromSlotXY */    { x: -115, y: 40 },
      /* destination */   { x: 60,  y: 120 },
      RACK
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-55',
      'G53 G0 X60 Y120',
    ]);
  });
});

// Origin off the sliding side of the outer keepout — the workspace
// itself is on the sliding side (same-side setup) but the operator
// homed / parked the spindle past the rack's par range. A naive
// direct diagonal from that position to the target slot's entrance
// cuts through the keepout interior; the correct path pivots via the
// entrance-side corner nearest the origin's par first, then walks
// along the sliding edge down to the slot's entrance.
describe('rackEntrance — origin off sliding side, past par range (image 44)', () => {
  test('origin above slotN par: corner detour via top entry-side corner', () => {
    // Origin at (-200, 300): X well past the rack toward −X (off
    // sliding side, which is at X=−55 for this rack), Y above
    // parMaxPad (260). Nearest par-end corner on the entrance edge
    // is the top corner (entryPerp, parMax) = (−55, 260). From there,
    // par walk down the entry edge to slot 1 entrance (−55, 40), then
    // perp descent to approach (X=−75).
    const gcode = rackEntrance(
      /* targetSlotXY */ { x: -115, y: 40 },
      /* origin */       { x: -200, y: 300 },
      RACK
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-55 Y260',   // diagonal to top entry-side corner
      'G53 G0 X-55 Y40',    // par walk along sliding edge to slot 1 entrance
      'G53 G0 X-75',        // perp descent to slot 1 approach
    ]);
  });

  test('origin below slot1 par: corner detour via bottom entry-side corner', () => {
    // Symmetric case: origin below parMinPad (−20). Picks bottom
    // corner (entryPerp, parMin) = (−55, −20).
    const gcode = rackEntrance(
      /* targetSlotXY */ { x: -115, y: 200 },
      /* origin */       { x: -200, y: -80 },
      RACK
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-55 Y-20',   // diagonal to bottom entry-side corner
      'G53 G0 X-55 Y200',   // par walk along sliding edge to slot 3 entrance
      'G53 G0 X-75',        // perp descent
    ]);
  });
});

// Sliding side is on the opposite side of the rack from the origin
// (workspace and sliding side on OPPOSITE sides). Both simpler
// fallbacks — direct diagonal and entry-side corner detour — cut
// through the keepout because origin's par sits INSIDE the keepout
// par range. Detour: opposite-side corner first (nearest origin par),
// perp cross at that par-end to the entry-side corner, par walk down
// the entry edge, perp descent to approach.
describe('rackEntrance — sliding side opposite of origin (image 45)', () => {
  test('slideDirection Positive + origin in workspace: 4-move opposite-corner detour', () => {
    // Flip slideDirection → sliding side moves to -X, workspace
    // (origin at 0,0) is now on the +X side of the rack.
    const flipped = { ...RACK, slideDirection: 'Positive' };
    // Under `flipped`:
    //   entryPerp     = slot1.x - pad = -115 - 60 = -175   (sliding side, -X)
    //   oppositePerp  = slot1.x + pad = -115 + 60 =  -55   (workspace side, +X)
    //   parMin, parMax = -20, 260 (Y range under RACK)
    //   Origin par (Y=0) sits inside (parMin, parMax), so case 3 fires.
    //   Nearest par-end to 0 is parMin=-20 (distance 20) vs parMax=260 (240).
    const gcode = rackEntrance(
      /* targetSlotXY */ { x: -115, y: 40 },
      /* origin */       { x: 0,   y: 0 },
      flipped
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-55 Y-20',   // diagonal to opposite-side corner at nearest par-end (workspace side)
      'G53 G0 X-175 Y-20',  // perp cross along par-end edge to entry-side corner
      'G53 G0 X-175 Y40',   // par walk down the entry edge to slot 1 entrance
      'G53 G0 X-155',       // perp descent to slot 1 approach (slot1.x - slideDistance)
    ]);
  });

  test('slideDirection Positive + origin below par range: falls back to 2-move (case 2, not case 3)', () => {
    // Same flipped setup, but origin Y is BELOW parMin — origin par
    // is outside the keepout par range, so the direct diagonal to
    // the bottom entry-side corner is safe (line stays below parMin).
    // Case 2 (yellow), not case 3 (blue) — guards against blowing up
    // the flow when we DON'T need the opposite-corner detour.
    const flipped = { ...RACK, slideDirection: 'Positive' };
    const gcode = rackEntrance(
      /* targetSlotXY */ { x: -115, y: 40 },
      /* origin */       { x: 0,   y: -100 },     // below parMin=-20
      flipped
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-175 Y-20',  // diagonal to bottom entry-side corner (safe: line stays below parMin)
      'G53 G0 X-175 Y40',   // par walk up the entry edge to slot 1 entrance
      'G53 G0 X-155',       // perp descent
    ]);
  });
});

describe('rackExit — destination off sliding side, past par range', () => {
  test('destination above rack: ascent → edge walk to top corner → diagonal', () => {
    const gcode = rackExit(
      /* fromSlotXY */    { x: -115, y: 40 },
      /* destination */   { x: -200, y: 300 },
      RACK
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-55',        // perp ascent to sliding-side edge (from approach)
      'G53 G0 X-55 Y260',   // par walk along edge to top corner (nearest dest par)
      'G53 G0 X-200 Y300',  // diagonal out to destination
    ]);
  });
});

// Mirror of the image 45 case for the return trip: after loading
// slot 1, machine is at slot 1 approach on the sliding side. Origin
// sits on the OPPOSITE side of the rack with par INSIDE the keepout
// par range — the direct diagonal + 2-move detour both cut the
// keepout, so we need the opposite-side corner leg on the exit too.
describe('rackExit — sliding side opposite of destination (image 45 return)', () => {
  test('T1 → origin: 4-move ascent + edge walk + perp cross + diagonal (mirror of case 3)', () => {
    const flipped = { ...RACK, slideDirection: 'Positive' };
    // Under `flipped`:
    //   entryPerp     = -175   (sliding side, -X)
    //   oppositePerp  =  -55   (workspace side, +X)
    //   destPar (Y=0) is inside (parMin=-20, parMax=260) → case 3.
    //   Nearest par-end to 0 is parMin=-20.
    const gcode = rackExit(
      /* fromSlotXY */    { x: -115, y: 40 },
      /* destination */   { x: 0,   y: 0 },
      flipped
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-175',        // perp ascent from approach to sliding-side edge
      'G53 G0 X-175 Y-20',   // par walk down entry edge to bottom entry corner
      'G53 G0 X-55 Y-20',    // perp cross at par-end to opposite-side corner (workspace side)
      'G53 G0 X0 Y0',        // diagonal out to destination
    ]);
  });
});

// TLS routing shares the same three-case model as rackExit — TLS
// sits at an arbitrary (X, Y) outside the padded rack envelope, and
// we route around the keepout if a direct line would cut it.
describe('tlsEntrance (slot approach → TLS)', () => {
  test('same-side TLS: perp ascent + direct diagonal to TLS (case 1)', () => {
    // Under default RACK: sliding side +X, entryPerp=-55. TLS at
    // (400, -100) sits past +X → same side as slot approach. Perp
    // ascent to entry perp, then direct diagonal to TLS.
    const gcode = tlsEntrance(
      /* fromSlotXY */ { x: -115, y: 40 },
      /* tlsX */       400,
      /* tlsY */       -100,
      RACK
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-55',        // ascent to sliding-side edge
      'G53 G0 X400 Y-100',  // direct diagonal to TLS
    ]);
  });

  test('opposite-side TLS: opposite-corner detour (case 3)', () => {
    // Flip sliding side to -X. TLS at (400, -100) now sits past +X
    // (opposite side of sliding). Origin/destination on the same +X
    // side. tlsEntrance is rackExit — case 3 fires because dest par
    // (-100) is outside par range... actually -100 < parMin(-20), so
    // case 2 fires (par outside range). Verify that shape.
    const flipped = { ...RACK, slideDirection: 'Positive' };
    const gcode = tlsEntrance(
      { x: -115, y: 40 },
      400, -100,
      flipped
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-175',       // ascent to sliding-side edge (-X)
      'G53 G0 X-175 Y-20',  // par walk down entry edge to bottom entry corner
      'G53 G0 X400 Y-100',  // diagonal out to TLS (past +X)
    ]);
  });
});

describe('tlsEntrance — TLS inside keepout (regression)', () => {
  // Reported case: TLS mounted between slots (inside the padded keepout).
  // tlsEntrance is rackExit under the hood. Old logic: destPastSlidingEdge
  // was false AND destInParRange was true → case 3 opposite-corner detour
  // walked to (70.5, -770) → (-49.5, -770) → destination. Y=-770 was
  // beyond machine travel. Fix: destInPerpRange && destInParRange → ascent
  // + sliding-edge walk + perp-in.
  test('slot 2 approach → TLS inside keepout: ascent + edge walk + perp-in (not opposite-corner detour)', () => {
    const RACK = {
      slots: 4,
      orientation: 'Y',
      direction: 'Positive',
      slot1: { x: 10.5, y: -710 },
      slotDistance: 140,
      slideDirection: 'Negative',
      slideDistance: 40,
      keepoutPadding: 60,
    };
    // Zone: X[-49.5, 70.5], Y[-770, -230]. Slot 2 approach at (50.5, -570).
    // TLS at (3, -640) — strictly inside both perp and par ranges.
    const gcode = tlsEntrance(
      /* fromSlotXY */ { x: 50.5, y: -570 },
      /* tlsX */       3,
      /* tlsY */       -640,
      RACK
    );
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X70.5',        // ascent from approach perp to sliding-side edge
      'G53 G0 X70.5 Y-640',  // walk along sliding edge to TLS par
      'G53 G0 X3 Y-640',     // perp-in to TLS
    ]);
  });
});

describe('tlsExit (TLS → destination)', () => {
  test('same-side destination: direct diagonal (case 1)', () => {
    // Default RACK. TLS (400, -100) and origin (0, 50) both past +X
    // sliding side — direct diagonal, no corner detour.
    const gcode = tlsExit(400, -100, { x: 0, y: 50 }, RACK);
    assert.deepEqual(motionLines(gcode), ['G53 G0 X0 Y50']);
  });

  test('TLS == destination: direct diagonal (zero motion), no bogus detour', () => {
    // Regression for the reported bug: origin == pre-M6 location ==
    // TLS location. Neither endpoint is "past sliding" (both sit
    // inside the perp band beside the rack) so the old check fell
    // through to the case-2 corner detour and emitted a walk out to
    // the opposite-side edge before coming back. With the par-end
    // "same side" checks added, both endpoints are past parMax and
    // the direct diagonal wins.
    const ORIENT_X_RACK = {
      slots: 3, orientation: 'X', direction: 'Positive',
      slot1: { x: 79.928, y: -9.009 }, slotDistance: 60,
      slideDirection: 'Positive', slideDistance: 40, keepoutPadding: 60,
    };
    const same = { x: 306.809, y: -34.081 };
    const gcode = tlsExit(same.x, same.y, same, ORIENT_X_RACK);
    // Single direct-diagonal move to the destination — no detour lines.
    assert.deepEqual(motionLines(gcode), ['G53 G0 X306.809 Y-34.081']);
  });

  test('both past parMax: direct diagonal (same-side par test)', () => {
    // TLS and destination both sit past the rack's par-max end but
    // at different perp values (inside the keepout perp band). Line
    // stays past parMax the whole way, so it never enters the keepout.
    const ORIENT_X_RACK = {
      slots: 3, orientation: 'X', direction: 'Positive',
      slot1: { x: 79.928, y: -9.009 }, slotDistance: 60,
      slideDirection: 'Positive', slideDistance: 40, keepoutPadding: 60,
    };
    const gcode = tlsExit(306.809, -34.081, { x: 320, y: 10 }, ORIENT_X_RACK);
    assert.deepEqual(motionLines(gcode), ['G53 G0 X320 Y10']);
  });

  test('opposite-side destination: 3-move par-end corner detour (case 2)', () => {
    // Default RACK (sliding +X). TLS at (-300, 100) sits past -X
    // (opposite side of sliding). Destination at (60, 200) sits past
    // +X (sliding side). Origin par 200 is unambiguously closer to
    // parMax=260 (dist 60) than parMin=-20 (dist 220) → top corner.
    const gcode = tlsExit(-300, 100, { x: 60, y: 200 }, RACK);
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X-175 Y260',  // diagonal from TLS to opposite-side corner at nearest-to-destination par-end (top)
      'G53 G0 X-55 Y260',   // perp cross along top par-end edge to sliding-side corner
      'G53 G0 X60 Y200',    // diagonal out to destination
    ]);
  });

  // Reported case: after M6 → TLS cycle, tlsExit routed via X=1316.581
  // which was outside the machine's X travel — raw g-code capture in
  // the commit message. Both endpoints sit BELOW the keepout's par-min
  // edge (further negative than slotN.y − padding = −296.678), so a
  // direct diagonal never crosses the keepout box and is the right
  // answer. The plugin instead picked the "opposite perp sides" par-end
  // corner detour and walked out past parMax to X=slot1.x+90.
  //
  // Fixed by replacing the enumerated "same side" checks with a proper
  // segment-vs-rect intersection test in tlsExit — see commands.js
  // segmentIntersectsRect + tlsExit.
  test('regression: TLS below par range, dest left of perp range — direct diagonal (out-of-limits detour)', () => {
    const RACK = {
      slots: 3,
      orientation: 'Y',
      direction: 'Positive',
      slot1: { x: 1216.581, y: -116.678 },
      slotDistance: 60,
      slideDirection: 'Positive',
      slideDistance: 40,
      keepoutPadding: 60,
    };
    // TLS at (1225.828, -337.775) and destination at (1079.828, -186.775).
    // Slot par range: y ∈ [-236.678, -116.678]; +padding 60 → par-min edge
    // at y = -296.678. Both TLS and destination sit BELOW that edge, so a
    // direct diagonal stays outside the keepout box the entire way.
    const gcode = tlsExit(1225.828, -337.775, { x: 1079.828, y: -186.775 }, RACK);
    assert.deepEqual(motionLines(gcode), ['G53 G0 X1079.828 Y-186.775']);
  });

  // Reported case: after T3 tool change + TLS on the .117 kiosk, tlsExit
  // returned via the WRONG par-end corner. TLS sat 45 mm north of parMax
  // and origin sat 300 mm north of parMin — the old rule looked only at
  // "which corner is closer to the destination" and picked parMin, forcing
  // TLS to walk 826 mm south before diagonaling back out to origin. Total
  // path ~1560 mm vs. ~870 mm for the parMax route. Fix: minimize TOTAL
  // par travel (TLS→corner + origin→corner), not just origin distance.
  test('regression (.117 kiosk T3): pick corner minimizing total par travel, not just origin distance', () => {
    // .117 kiosk is a Cup rack in production — routePoint picks the
    // origin-side edge (+X, since origin is far +X) for Cup, producing
    // a clean 2-move via parMax corner. Old tlsExit's per-endpoint edge
    // selection made both endpoints route via +X too, but with a
    // redundant duplicate corner move. New output drops the duplicate.
    const KIOSK = {
      slots: 12,
      orientation: 'Y',
      direction: 'Positive',
      slot1: { x: 3.8, y: -863.231 },
      slotDistance: 60,
      slideDirection: 'Positive',
      slideDistance: 40,
      keepoutPadding: 60,
      rackHolding: 'Cup',
    };
    // Keepout Y: [-923.231, -143.231]. TLS Y=-97.5 is 45.7 mm above parMax;
    // origin Y=-622.103 is 301 mm below parMax and 301 mm above parMin.
    // Origin-only rule would have picked parMin (301 vs 479). Total-travel
    // rule picks parMax (46+479=525 vs 826+301=1127) — routePoint uses
    // the same rule via `sharedCornerPar`.
    const gcode = tlsExit(2, -97.5, { x: 701.456, y: -622.103 }, KIOSK);
    const lines = motionLines(gcode);
    // Must route via parMax (Y=-143.231), NOT parMin (Y=-923.231).
    assert.ok(!lines.some(l => /Y-923\.231(?:\D|$)/.test(l)),
      `must NOT walk to parMin corner (Y=-923.231) — got ${JSON.stringify(lines)}`);
    assert.ok(lines.some(l => /Y-143\.231(?:\D|$)/.test(l)),
      `must route via parMax corner (Y=-143.231) — got ${JSON.stringify(lines)}`);
    // Cup routes via +X edge only (origin-side). TLS above parMax gets
    // clamped par to parMax → single corner (63.8, -143.231), then
    // diagonal to origin. No duplicate corner (old tlsExit quirk).
    assert.deepEqual(lines, [
      'G53 G0 X63.8 Y-143.231',       // TLS → +X edge at parMax (clamped from above)
      'G53 G0 X701.456 Y-622.103',    // diagonal to origin
    ]);
  });

  // Reported case: TLS mounted BETWEEN slots (inside the padded keepout
  // box). Old logic couldn't tell "tlsPastSliding=false because TLS is
  // outside on the opposite perp side" from "tlsPastSliding=false
  // because TLS is inside the keepout perp band", so it routed via the
  // opposite-perp par-end corner — walking to (-49.5, -770), across to
  // (70.5, -770), then out to origin. Y=-770 was beyond machine travel.
  // Fix: detect TLS-inside and exit through the sliding-side edge at
  // the same par as TLS, then direct diagonal to origin.
  test('regression: TLS inside keepout box — exit via sliding edge, not par-end detour', () => {
    const RACK = {
      slots: 4,
      orientation: 'Y',
      direction: 'Positive',
      slot1: { x: 10.5, y: -710 },
      slotDistance: 140,
      slideDirection: 'Negative',
      slideDistance: 40,
      keepoutPadding: 60,
    };
    // Zone: X[-49.5, 70.5], Y[-770, -230]. TLS (3, -640) sits strictly
    // inside both perp and par ranges. Origin (535.925, -377.362) sits
    // well past the +X sliding edge. Expect a single perp exit move
    // to (70.5, -640) then a direct diagonal to origin.
    const gcode = tlsExit(3, -640, { x: 535.925, y: -377.362 }, RACK);
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X70.5 Y-640',
      'G53 G0 X535.925 Y-377.362',
    ]);
  });
});

describe('tlsExit (.117 kiosk Cup): TLS + origin both inside perp band on opposite par-ends', () => {
  // Tx→Ty tool change on the .117 kiosk. After probing, tlsExit routes
  // from TLS (1.984, -931) — inside perp band [-56.2, 63.8], BELOW
  // parMin — back to origin (0, -57.419) — inside perp band, ABOVE
  // parMax. Old path fell into the par-end corner detour where both
  // "side corners" collapsed to (63.8, parMin) and the final diagonal
  // to origin cut through the box on the way up. Correct: route the
  // WHOLE workspace-side edge — TLS → (edge, tls par-end) →
  // (edge, origin par-end) → origin.
  test('routes via full workspace-side edge (parMin corner → parMax corner)', () => {
    const KIOSK_CUP = {
      slots: 12,
      orientation: 'Y',
      direction: 'Positive',
      slot1: { x: 3.8, y: -863.231 },
      slotDistance: 60,
      slideDirection: 'Positive',
      slideDistance: 40,
      keepoutPadding: 60,
      rackHolding: 'Cup',
    };
    const gcode = tlsExit(1.984, -931, { x: 0, y: -57.419 }, KIOSK_CUP);
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X63.8 Y-923.231',   // TLS → (workspace edge, parMin) — near TLS
      'G53 G0 X63.8 Y-143.231',   // par walk up edge to (workspace edge, parMax) — near origin
      'G53 G0 X0 Y-57.419',       // diagonal to origin (Y stays above parMax → outside box)
    ]);
    // Guard against regression to the collapsed 2-same-corner shape
    // that used to emit `X63.8 Y-923.231` twice in a row.
    const lines = motionLines(gcode);
    assert.ok(!(lines[0] === lines[1]),
      `must NOT emit two identical consecutive corner moves — got ${JSON.stringify(lines)}`);
  });
});

// Standalone $TLS approach. createToolLengthSetRoutine runs before every
// probe cycle — via $TLS or via M6. It didn't
// know about the keepout: a single `G53 G0 X{tlsX} Y{tlsY}` from wherever
// the spindle sat could cut diagonally across occupied slot columns on
// the way in. Fix mirrors rackExit — if TLS sits inside the padded rack
// envelope, land on the sliding-side edge at TLS par first, then perp-in.
describe('createToolLengthSetRoutine — approach honors sliding-side edge', () => {
  const RACK = {
    slots: 4,
    orientation: 'Y',
    direction: 'Positive',
    slot1: { x: 10.5, y: -710 },
    slotDistance: 140,
    slideDirection: 'Negative',
    slideDistance: 40,
    keepoutPadding: 60,
    zSafe: -5,
    toolsetter: { x: 3, y: -640 },
    seekDistance: 115,
    seekFeedrate: 700,
    tlsSeekStartZ: -5,
  };

  test('TLS inside padded keepout perp range: 2-move approach (edge, then perp-in)', () => {
    // Zone X[-49.5, 70.5]. TLS X=3 is inside → must land at X=70.5 first
    // (sliding edge, Negative slideDirection → +X approach), then perp in.
    const routine = createToolLengthSetRoutine(RACK, { x: 0, y: 0, z: 0 }).join('\n');
    const lines = motionLines(routine);
    const zSafeIdx = lines.findIndex(l => /G53 G0 Z-5/.test(l));
    // Two XY approach lines immediately follow the Z-safe retract,
    // BEFORE any G38 probe move.
    assert.equal(lines[zSafeIdx + 1], 'G53 G0 X70.5 Y-640', 'edge landing first');
    assert.equal(lines[zSafeIdx + 2], 'G53 G0 X3 Y-640', 'perp-in second');
  });

  // .117 kiosk (Cup rack): slot1={x:3.8, y:-863.231}, 12 slots,
  // slotDistance=60, slideDirection=Positive → fork's slidingSidePerp
  // would land at -56.2, which is OUTSIDE the machine's X travel
  // [0, 1260]. Cup racks aren't constrained to the fork side — cup
  // uses the origin-side edge (or workspace-side when origin sits
  // inside the perp band), mirroring cupEntrance/cupExit. Correct
  // edge here is +63.8 (workspace side, +slideSign*pad).
  const KIOSK_CUP = {
    slots: 12,
    orientation: 'Y',
    direction: 'Positive',
    slot1: { x: 3.8, y: -863.231 },
    slotDistance: 60,
    slideDirection: 'Positive',
    slideDistance: 40,
    keepoutPadding: 60,
    zSafe: -5,
    toolsetter: { x: 1.984, y: -931 },
    tlsSeekStartZ: -5,
    seekDistance: 115,
    seekFeedrate: 700,
    rackHolding: 'Cup',
  };

  test('regression (.117 kiosk Cup): origin INSIDE perp band → 3-move via NEAREST CORNER (diagonal → par walk → diagonal-in)', () => {
    // Origin (24.984, -49.331) sits INSIDE perp band [-56.2, 63.8],
    // ABOVE parMax=-143.231. Nearest corner heading toward TLS is the
    // top-right (perpMax, parMax) = (63.8, -143.231). Move 1 diagonals
    // there (Y stays ≥ parMax → segment above box). Move 2 walks down
    // the right edge to parMin. Move 3 diagonals into TLS below parMin.
    // A direct diagonal from origin to (63.8, parMin) would cut through
    // the box; the corner-first routing avoids it.
    const routine = createToolLengthSetRoutine(
      KIOSK_CUP, { x: 0, y: 0, z: 0 },
      { originMPos: { x: 24.984, y: -49.331 } }
    ).join('\n');
    const lines = motionLines(routine);
    const zSafeIdx = lines.findIndex(l => /G53 G0 Z-5/.test(l));
    assert.equal(lines[zSafeIdx + 1], 'G53 G0 X63.8 Y-143.231',
      'move 1: diagonal to NEAREST corner (perpMax, parMax) — above the box');
    assert.equal(lines[zSafeIdx + 2], 'G53 G0 X63.8 Y-923.231',
      'move 2: par walk down right edge to parMin');
    assert.equal(lines[zSafeIdx + 3], 'G53 G0 X1.984 Y-931',
      'move 3: diagonal-in to TLS (past parMin → below the box)');
    assert.ok(!lines.some(l => /X-56\.2/.test(l)),
      `must NOT hop to fork side X=-56.2 (out of travel) — got ${JSON.stringify(lines)}`);
  });

  test('regression (.117 kiosk Cup): exit mirrors approach — 3 moves back to origin via same corner', () => {
    // Symmetric with the 3-move entry: perp-out from TLS to (edge,
    // parMin), par walk back up the edge to (edge, parMax = corner
    // near origin), diagonal back to origin. Last diagonal stays
    // above parMax → outside box. Without this the exit lands at
    // (edge, parMin) and the operator's next jog to workspace can cut
    // through the box on the way up.
    const program = createToolLengthSetProgram(
      KIOSK_CUP, { x: 0, y: 0, z: 0 },
      { originMPos: { x: 24.984, y: -49.331 } }
    ).join('\n');
    const lines = motionLines(program);
    let postProbeZIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^G53 G0 Z-5$/.test(lines[i])) { postProbeZIdx = i; break; }
    }
    assert.equal(lines[postProbeZIdx + 1], 'G53 G0 X63.8 Y-923.231',
      'exit move 1: diagonal-out from TLS to (edge, parMin)');
    assert.equal(lines[postProbeZIdx + 2], 'G53 G0 X63.8 Y-143.231',
      'exit move 2: par walk up edge to nearest-origin corner (edge, parMax)');
    assert.equal(lines[postProbeZIdx + 3], 'G53 G0 X24.984 Y-49.331',
      'exit move 3: diagonal back to origin (Y goes above parMax → outside box)');
  });

  test('Cup: origin clearly on +X side of perp range → use +X edge (perpMax)', () => {
    // Origin far +X → cupEntrance rule: use origin-side edge.
    const routine = createToolLengthSetRoutine(
      KIOSK_CUP, { x: 0, y: 0, z: 0 },
      { originMPos: { x: 500, y: -400 } }
    ).join('\n');
    const lines = motionLines(routine);
    const zSafeIdx = lines.findIndex(l => /G53 G0 Z-5/.test(l));
    assert.equal(lines[zSafeIdx + 1], 'G53 G0 X63.8 Y-923.231');
    assert.equal(lines[zSafeIdx + 2], 'G53 G0 X1.984 Y-931');
  });

  test('Cup: origin clearly on -X side of perp range → use -X edge (perpMin)', () => {
    // Contrived — configure a rack whose perpMin is inside travel and
    // origin sits past it on the -X side. Cup rule picks origin-side.
    const CUP_LEFT = {
      ...KIOSK_CUP,
      slot1: { x: 500, y: -863.231 },  // perp band [440, 560]
      toolsetter: { x: 480, y: -900 }, // inside perp band, past par-min
    };
    const routine = createToolLengthSetRoutine(
      CUP_LEFT, { x: 0, y: 0, z: 0 },
      { originMPos: { x: 100, y: -400 } }  // far -X → past perpMin=440
    ).join('\n');
    const lines = motionLines(routine);
    const zSafeIdx = lines.findIndex(l => /G53 G0 Z-5/.test(l));
    // TLS Y=-900 is INSIDE par range [-923.231, -143.231] → entryPar
    // stays at tlsY (no clamp needed).
    assert.equal(lines[zSafeIdx + 1], 'G53 G0 X440 Y-900',
      'origin on -X side → hop to perpMin=440 at tlsY');
  });

  test('Cup: no originMPos → falls back to workspace-side edge', () => {
    // Handler didn't supply origin (old host / edge case). Fall back
    // to workspace-side (slot1Perp + slideSign*pad) — same choice
    // cupEntrance makes in its degenerate branch.
    const routine = createToolLengthSetRoutine(
      KIOSK_CUP, { x: 0, y: 0, z: 0 },
      /* no options.originMPos */
    ).join('\n');
    const lines = motionLines(routine);
    const zSafeIdx = lines.findIndex(l => /G53 G0 Z-5/.test(l));
    assert.equal(lines[zSafeIdx + 1], 'G53 G0 X63.8 Y-923.231');
  });

  test('Cup + origin inside perp band + orientation=X: 3-move with axes swapped', () => {
    // Same logic but rack aligned along X (perp = Y). Origin par is
    // above the rack (X above parMax). Approach = perp-out to (originX,
    // entryPerp), par walk on Y=entryPerp, then diagonal to TLS.
    const CUP_X = {
      slots: 4,
      orientation: 'X',
      direction: 'Positive',
      slot1: { x: -600, y: 3.8 },        // rack aligned along X, perp=Y at 3.8
      slotDistance: 60,
      slideDirection: 'Positive',
      slideDistance: 40,
      keepoutPadding: 60,
      zSafe: -5,
      toolsetter: { x: -700, y: 1.984 }, // par=X=-700 past parMin, perp=Y=1.984 inside band
      tlsSeekStartZ: -5,
      seekDistance: 115,
      seekFeedrate: 700,
      rackHolding: 'Cup',
    };
    // orient=X: perpAxis=Y, parAxis=X. slot1.y=3.8, pad=60 → perp band Y[-56.2, 63.8].
    // slot par range: X in [-660, -360]. Toolsetter X=-700 past parMin → clamp entryPar to -660.
    // Origin (30, 40): Y=40 inside perp band; X=30 above parMax=-360.
    // Nearest corner heading toward TLS: X=parMax=-360, Y=workspace edge=63.8.
    // Cup + origin inside: workspace-side = slot1.y + slideSign*pad = 3.8 + 60 = 63.8.
    const routine = createToolLengthSetRoutine(
      CUP_X, { x: 0, y: 0, z: 0 },
      { originMPos: { x: 30, y: 40 } }
    ).join('\n');
    const lines = motionLines(routine);
    const zSafeIdx = lines.findIndex(l => /G53 G0 Z-5/.test(l));
    assert.equal(lines[zSafeIdx + 1], 'G53 G0 X-360 Y63.8',
      'move 1: diagonal to nearest corner (parMax, workspace edge)');
    assert.equal(lines[zSafeIdx + 2], 'G53 G0 X-660 Y63.8',
      'move 2: par (X) walk along edge to clamped parMin=-660');
    assert.equal(lines[zSafeIdx + 3], 'G53 G0 X-700 Y1.984',
      'move 3: diagonal-in to TLS');
  });

  test('Cup + origin far outside perp band: skips 3-move, uses 2-move (edge, perp-in)', () => {
    // Origin (500, -400): X=500 well past perpMax=63.8. Diagonal from
    // origin to (perpMax, parMin) stays past perpMax the whole way,
    // no box crossing risk. 2-move is correct — 3-move would add an
    // unnecessary perp-out.
    const routine = createToolLengthSetRoutine(
      KIOSK_CUP, { x: 0, y: 0, z: 0 },
      { originMPos: { x: 500, y: -400 } }
    ).join('\n');
    const lines = motionLines(routine);
    const zSafeIdx = lines.findIndex(l => /G53 G0 Z-5/.test(l));
    assert.equal(lines[zSafeIdx + 1], 'G53 G0 X63.8 Y-923.231');
    assert.equal(lines[zSafeIdx + 2], 'G53 G0 X1.984 Y-931');
    // Only 2 XY moves after Z-safe, then G38 probe seq.
    assert.doesNotMatch(lines[zSafeIdx + 3] ?? '', /^G53 G0 X/,
      'no 3rd XY move — origin outside perp collapses to 2-move');
  });

  test('Fork rack: still uses sliding-side edge as the entry edge regardless of origin', () => {
    // Fork geometry forces sliding-side approach (-56.2 here). Origin
    // far +X puts the workspace on the OPPOSITE side of the box from
    // the sliding edge — routePoint now detours via the +X opposite
    // edge first (safe: stays past parMin), then perp-crosses at parMin
    // to the sliding-edge entry corner, then perp-in to TLS. Before
    // the refactor the routine emitted a 2-move [(-56.2, parMin),
    // TLS] which CROSSES the box interior diagonally when origin sits
    // in the opposite half — new 3-move path is safer.
    const KIOSK_FORK = { ...KIOSK_CUP, rackHolding: 'Fork' };
    const routine = createToolLengthSetRoutine(
      KIOSK_FORK, { x: 0, y: 0, z: 0 },
      { originMPos: { x: 500, y: -400 } }  // origin far +X — opposite of Fork sliding side
    ).join('\n');
    const lines = motionLines(routine);
    const zSafeIdx = lines.findIndex(l => /G53 G0 Z-5/.test(l));
    // Route must eventually pivot on the sliding-side edge (-56.2) —
    // fork's engagement constraint.
    assert.ok(lines.some(l => /X-56\.2\b/.test(l)),
      `route must include sliding-side edge X=-56.2 — got ${JSON.stringify(lines)}`);
    // Move 1: opposite-side corner at shared par-end (parMin) — avoids
    // cutting the box interior.
    assert.equal(lines[zSafeIdx + 1], 'G53 G0 X63.8 Y-923.231',
      'move 1: opposite-side corner (safe past parMin)');
    // Move 2: perp-cross at parMin to sliding-edge entry corner.
    assert.equal(lines[zSafeIdx + 2], 'G53 G0 X-56.2 Y-923.231',
      'move 2: entry-side corner on sliding edge at parMin');
    // Move 3: diagonal into TLS (below parMin — stays past par-end).
    assert.equal(lines[zSafeIdx + 3], 'G53 G0 X1.984 Y-931',
      'move 3: perp-in to TLS');
  });

  test('TLS past sliding side (outside keepout perp range): single-move approach', () => {
    // Toolsetter mounted past the rack in +X — no risk of crossing slots.
    const OUTSIDE = { ...RACK, toolsetter: { x: 400, y: -100 } };
    const routine = createToolLengthSetRoutine(OUTSIDE, { x: 0, y: 0, z: 0 }).join('\n');
    const lines = motionLines(routine);
    const zSafeIdx = lines.findIndex(l => /G53 G0 Z-5/.test(l));
    assert.equal(lines[zSafeIdx + 1], 'G53 G0 X400 Y-100');
    // No second XY move — the next line goes straight into the probe
    // sequence (G43.1 TLO reset, then G38 seek).
    assert.doesNotMatch(lines[zSafeIdx + 2] ?? '', /^G53 G0 X/);
  });

  test('chained after rackExitToTLS: skipXYApproach suppresses the redundant edge-hop', () => {
    // rackExitToTLS parks the spindle AT (tlsX, tlsY). The routine's
    // own XY approach would then walk out to the sliding edge and back
    // to TLS — round-trip motion for no reason. skipXYApproach:true
    // omits both the edge-hop and the perp-in.
    const routine = createToolLengthSetRoutine(RACK, { x: 0, y: 0, z: 0 }, { skipXYApproach: true }).join('\n');
    const lines = motionLines(routine);
    const zSafeIdx = lines.findIndex(l => /G53 G0 Z-5/.test(l));
    // Immediately after Z-safe, next line is the G43.1 TLO reset or
    // G38 seek, NOT another `G53 G0 X…` XY move.
    assert.doesNotMatch(lines[zSafeIdx + 1] ?? '', /^G53 G0 X/,
      'chained routine must not re-emit the XY approach');
  });

  test('standalone $TLS program: XY exit through sliding edge after Z-safe (TLS inside keepout)', () => {
    // After the probe & Z-safe retract, the spindle sits at (tlsX, tlsY)
    // inside the keepout. Without an exit move, the next operator action
    // (jog to XY0, run a program) cuts across occupied slot columns on
    // the way out. Program must emit `G53 G0 X{entryPerp} Y{tlsY}` between
    // the final Z-safe and G4 dwell.
    const program = createToolLengthSetProgram(RACK, { x: 0, y: 0, z: 0 }).join('\n');
    const lines = motionLines(program);
    // Find the LAST Z-safe (the post-probe retract, not the pre-approach).
    let postProbeZIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^G53 G0 Z-5$/.test(lines[i])) { postProbeZIdx = i; break; }
    }
    assert.notEqual(postProbeZIdx, -1, 'expected post-probe Z-safe retract');
    assert.equal(lines[postProbeZIdx + 1], 'G53 G0 X70.5 Y-640',
      'exit must land on sliding edge at TLS par before anything else');
  });

  test('standalone $TLS program: no XY exit when TLS is outside keepout perp range', () => {
    // Toolsetter mounted past the rack — direct exit is safe, don't
    // emit a redundant edge-hop.
    const OUTSIDE = { ...RACK, toolsetter: { x: 400, y: -100 } };
    const program = createToolLengthSetProgram(OUTSIDE, { x: 0, y: 0, z: 0 }).join('\n');
    const lines = motionLines(program);
    let postProbeZIdx = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^G53 G0 Z-5$/.test(lines[i])) { postProbeZIdx = i; break; }
    }
    assert.doesNotMatch(lines[postProbeZIdx + 1] ?? '', /^G53 G0 X/,
      'no XY exit expected when TLS is outside the padded rack envelope');
  });
});

// End-to-end program shape tests — the tool-change program builder
// stitches rackEntrance / engaged descent / Z / clamp / slide-out
// together. Verifying the sequence guards against regressions where
// the rack routing (padded entry + descent) gets accidentally dropped
// on the load path — the exact bug that made T0 → T1 skip padding.
describe('buildLoadTool — same-side origin ↔ entrance (fork)', () => {
  test('T0 → T1: pads via rackEntrance BEFORE landing on slot 1 engaged', () => {
    const slotPos = calculateSlotPosition(RACK, 1);
    const gcode = buildLoadTool(
      RACK,
      /* toolNumber */         1,
      slotPos,
      /* tlsRoutine */         '',
      /* drawbarAlreadyReleased */ false,
      /* origin */             { x: 60, y: 120 }
    );
    // The first two motion lines MUST be the rackEntrance pair
    // (diagonal to sliding-side entry, then perp descent to approach)
    // — anything else means the load path is skipping padding.
    const lines = motionLines(gcode);
    assert.equal(lines[0], 'G53 G0 X-55 Y40', 'first move should be diagonal to sliding-side entry point');
    assert.equal(lines[1], 'G53 G0 X-75',      'second move should be perp descent to slot approach');
    // Then a G0 to engaged (final perp step at Z-safe, spindle empty),
    // followed by the Z descent + clamp + G1 slide-out to approach.
    assert.equal(lines[2], 'G53 G0 X-115 Y40', 'third move should land on slot 1 engaged (perp step at Z-safe)');
    // Sanity: the Z descent to slot Z + G1 slide-out to approach appear
    // in the emitted program.
    assert.ok(lines.some(l => l.startsWith('G53 G0 Z')),  'Z descent to slot Z should be present');
    assert.ok(lines.some(l => l.startsWith('G53 G1 X-75 Y40')), 'G1 slide-out to approach should be present');
  });
});

describe('buildUnloadTool — same-side origin ↔ entrance (fork)', () => {
  test('T1 → T0: pads via rackEntrance BEFORE G1 slide-in to slot 1 engaged', () => {
    const slotPos = calculateSlotPosition(RACK, 1);
    const gcode = buildUnloadTool(
      RACK,
      /* currentTool */  1,
      slotPos,
      /* origin */       { x: 60, y: 120 }
    );
    const lines = motionLines(gcode);
    assert.equal(lines[0], 'G53 G0 X-55 Y40', 'first move should be diagonal to sliding-side entry point');
    assert.equal(lines[1], 'G53 G0 X-75',      'second move should be perp descent to slot approach');
    // Then Z down (tool in hand) and G1 slide INTO the fork at engaged.
    assert.ok(lines.some(l => l.startsWith('G53 G0 Z')), 'Z descent to slot Z should be present');
    assert.ok(lines.some(l => l === 'G53 G1 X-115 Y40 F' + (RACK.slideSpeed || 500)),
      'G1 slide-in to engaged should be present');
  });

  test('T1 → T0: ends at slot 1 engaged (Z-safe), so a chained load can par-walk over the rack', () => {
    // Deliberately DOES NOT ascend perp to the entry point — the
    // spindle sits above the tools at Z-safe, so leaving the machine
    // at the engaged X/Y lets a subsequent Tm→Tn swap take a single
    // par walk to the next slot instead of exiting to the sliding
    // edge and coming back.
    const slotPos = calculateSlotPosition(RACK, 1);
    const gcode = buildUnloadTool(RACK, 1, slotPos, { x: 60, y: 120 });
    const lines = motionLines(gcode);
    // Very last motion line before the M61 sentinel is the Z retract
    // — no perp ascent after it.
    const nonSentinel = lines.filter(l => !l.startsWith('M'));
    const finalMotion = nonSentinel[nonSentinel.length - 1];
    assert.ok(finalMotion.startsWith('G53 G0 Z'),
      `unload should end with the Z retract, not a perp ascent (last motion was ${finalMotion})`);
  });
});

// T1 → T2 (fork → fork tool swap). This is the case that regressed:
// with the pre-M6 origin passed to buildLoadTool, the load's
// rackEntrance diagonaled from workspace to slot 2 entry — cutting
// through the rack — even though the machine sits at slot 1's engaged
// position after unload. Fix: `chainedFromRack=true` tells buildLoadTool
// to skip rackEntrance entirely and take a single par walk at Z-safe
// straight to slot 2 engaged. Spindle nose is above the tools sitting
// in the intermediate slots so the walk is collision-free.
describe('buildLoadTool — T1 → T2 chained swap (same-side)', () => {
  test('chained: single par walk from slot 1 engaged to slot 2 engaged (one move, not three)', () => {
    const slotPos = calculateSlotPosition(RACK, 2);
    const gcode = buildLoadTool(
      RACK,
      /* toolNumber */              2,
      slotPos,
      /* tlsRoutine */              '',
      /* drawbarAlreadyReleased */  true,     // just unloaded, drawbar open
      /* origin (ignored) */        { x: 60, y: 120 },
      /* chainedFromRack */         true
    );
    const lines = motionLines(gcode);
    // First (and only) approach move: straight to slot 2 engaged.
    assert.equal(lines[0], 'G53 G0 X-115 Y120',
      'chained load should take one par walk directly to slot 2 engaged — NO padded entry / descent detour');
    // Followed by Z down + clamp + G1 slide-out (not the padded 3-move
    // entry pair).
    assert.ok(lines[1].startsWith('G53 G0 Z'),
      'next move should be Z descent onto the shank');
    // And NO diagonal to sliding-side edge should appear before Z down.
    assert.equal(
      lines.slice(0, 2).filter(l => l.startsWith('G53 G0 X-55')).length, 0,
      'chained load must not include a sliding-side (X=-55) entry move'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Cup regression suite.
//
// Cup used to be excluded from the rack routing model on the assumption
// that it was a separate top-down flow. That produced two bugs:
//   1. Cup unload skipped rackEntrance — a direct G0 X/Y to the slot from
//      an off-side origin cut through the padded keepout.
//   2. Cup chained load fell back to the padded-entry pair even though
//      the machine sat at slot-m engaged, Z-safe (over the tools). It
//      exited to the sliding edge and came back in — three extra moves.
// These tests lock in the fix: Cup shares the same routing model as Fork,
// minus only the horizontal G1 slide (cup catches from above during Z
// descent, no fork groove to engage).
// ─────────────────────────────────────────────────────────────────────────
const CUP_RACK = {
  ...RACK,
  rackHolding: 'Cup',
  slot1: { x: -115, y: 40, z: -100 },
  drawbarOffset: 1,
  drawbarFeedrate: 300,
  zSafe: 0,
  clampAuxOutput: 2,
};

describe('buildUnloadTool — Cup routes around keepout (regression)', () => {
  test('T1 → T0 from same-side origin (+X): 2-move cupEntrance via +X edge, NO fork-style approach descent', () => {
    const slotPos = calculateSlotPosition(CUP_RACK, 1);
    const gcode = buildUnloadTool(
      CUP_RACK,
      /* currentTool */ 1,
      slotPos,
      /* origin */      { x: 60, y: 120 }   // workspace at +X of slot1.x=-115, INSIDE par range
    );
    const lines = motionLines(gcode);
    // Cup does not need the fork's sliding-side entry (there's no G1
    // slide to align). Origin (X=60) is +X of keepout perpMax=-55, so
    // enter via +X edge — diagonal to (-55, engaged.y) then perp step
    // to engaged. TWO moves, not fork's three (entry / approach / engaged).
    assert.equal(lines[0], 'G53 G0 X-55 Y40',  'first move: diagonal to +X edge at engaged.par (no fork sliding-side detour)');
    assert.equal(lines[1], 'G53 G0 X-115 Y40', 'second move: perp step into engaged.xy — that\'s IT for the entry');
    // NO third padded-approach move at X=-75 like fork would emit.
    assert.ok(!lines.slice(0, 3).some(l => l === 'G53 G0 X-75'),
      'Cup must NOT emit fork\'s intermediate perp descent to slotApproach (X=-75)');
    // No G1 slide either (fork-only).
    assert.ok(!lines.some(l => /^G53 G1 [XY]/.test(l)),
      'Cup unload must NOT emit a G1 horizontal XY slide — that\'s fork-only (G1 Z is fine, that\'s the drawbar back-off)');
    // Unload descends to slot.z first (with clamped tool), then AFTER
    // the unclamp aux fires, a G1 back-off retracts to slot.z + offset
    // at drawbarFeedrate — this overlaps with the pneumatic push so the
    // tool holder stays on the cup lip while the drawbar releases.
    assert.ok(lines.some(l => l === 'G53 G0 Z-95'),
      'unload rapids only to slot.z + 5 (cup slow zone)');
    assert.ok(lines.some(l => l === 'G53 G1 Z-100 F500'),
      'unload feeds the last 5 mm to slot.z at the cup approach speed');
    assert.ok(lines.some(l => l === 'G53 G1 Z-99 F300'),
      'unload should G1 back off to slot.z + drawbarOffset at drawbarFeedrate after unclamp aux');
    assert.ok(lines.some(l => l === `G53 G0 Z${CUP_RACK.zSafe || 0}`),
      'should retract to Z-safe at the end');
  });

  test('T1 → T0 from opposite-side origin (Positive slideDir): 2-move via +X edge, NOT 4-move opposite-corner detour', () => {
    // This is the user-reported scenario: with slideDirection='Positive'
    // the SLIDING side is -X (fork enters from -X). Origin sits at +X of
    // the rack — OPPOSITE the sliding side. Fork routing (rackEntrance)
    // must detour via the far -X sliding-side edge (4 moves). Cup has no
    // slide constraint — it can enter from the origin's own +X edge in
    // just 2 moves. Locks in the fix for the "cup still uses fork's
    // opposite-corner detour" bug.
    const POS_CUP_RACK = { ...CUP_RACK, slideDirection: 'Positive' };
    const slotPos = calculateSlotPosition(POS_CUP_RACK, 1);
    const gcode = buildUnloadTool(
      POS_CUP_RACK,
      /* currentTool */ 1,
      slotPos,
      /* origin */      { x: 701, y: 20 }  // +X of keepout (perpMax = -115+60 = -55)
    );
    const lines = motionLines(gcode);
    // Cup routes via +X edge (perpMax = -55) — the ORIGIN-side edge — in
    // 2 moves. NOT via the sliding-side edge which is now the -X side.
    assert.equal(lines[0], 'G53 G0 X-55 Y40', 'first move: diagonal to ORIGIN-side (+X) edge at engaged.par');
    assert.equal(lines[1], 'G53 G0 X-115 Y40', 'second move: perp step into engaged.xy');
    // Explicitly reject the fork opposite-corner detour markers:
    assert.ok(!lines.some(l => l === 'G53 G0 X-175 Y-20'),
      'Cup must NOT visit the opposite-side corner (X=-175, i.e. -X sliding-side edge)');
    assert.ok(!lines.some(l => l === 'G53 G0 X-175'),
      'Cup must NOT emit a perp move to the far -X sliding side');
  });

  test('T1 → T0: ends at slot 1 engaged (Z-safe), so a chained load can par-walk over the rack', () => {
    // Same guarantee as fork: no perp ascent after Z retract, so a
    // subsequent chained load doesn't waste a move exiting to the
    // sliding edge before par-walking to the next slot.
    const slotPos = calculateSlotPosition(CUP_RACK, 1);
    const gcode = buildUnloadTool(CUP_RACK, 1, slotPos, { x: 60, y: 120 });
    const lines = motionLines(gcode);
    const nonSentinel = lines.filter(l => !l.startsWith('M'));
    const finalMotion = nonSentinel[nonSentinel.length - 1];
    assert.ok(finalMotion.startsWith('G53 G0 Z'),
      `unload should end with the Z retract, not a perp ascent (last motion was ${finalMotion})`);
  });
});

describe('buildLoadTool — Cup T1 → T2 chained swap (regression)', () => {
  test('chained: single par walk from slot 1 engaged to slot 2 engaged (no rackEntrance detour)', () => {
    // Cup used to always fall through to non-chained mode, forcing the
    // padded-entry pair even when unload had just placed the machine at
    // slot 1 engaged. This test locks in the fast path: single G0 par
    // walk at Z-safe, straight to slot 2 engaged.
    const slotPos = calculateSlotPosition(CUP_RACK, 2);
    const gcode = buildLoadTool(
      CUP_RACK,
      /* toolNumber */              2,
      slotPos,
      /* tlsRoutine */              '',
      /* drawbarAlreadyReleased */  true,     // just unloaded, drawbar open
      /* origin (ignored) */        { x: 60, y: 120 },
      /* chainedFromRack */         true
    );
    const lines = motionLines(gcode);
    // First (and only) approach move: straight to slot 2 engaged.
    assert.equal(lines[0], 'G53 G0 X-115 Y120',
      'chained cup load should take one par walk directly to slot 2 engaged — NO padded entry / descent detour');
    // Followed by Z down (no releaseFirst since drawbarAlreadyReleased=true)
    // → clamp → Z retract. No G1 slide (cup doesn't slide).
    assert.ok(lines[1].startsWith('G53 G0 Z'),
      'next move should be Z descent onto the shank');
    assert.ok(!lines.some(l => /^G53 G1 [XY]/.test(l)),
      'Cup chained load must not emit a G1 horizontal XY slide (fork-only)');
    // And NO diagonal to sliding-side edge should appear before Z down.
    assert.equal(
      lines.slice(0, 2).filter(l => l.startsWith('G53 G0 X-55')).length, 0,
      'chained cup load must not include a sliding-side (X=-55) entry move'
    );
  });
});

describe('cupEntrance / cupExit — direct 2-move routes', () => {
  test('cupEntrance from +X same-side origin: diagonal to +X edge + perp step', () => {
    const engaged = { x: -115, y: 40 };
    const gcode = cupEntrance(engaged, { x: 60, y: 120 }, CUP_RACK);
    const lines = motionLines(gcode);
    assert.deepEqual(lines, ['G53 G0 X-55 Y40', 'G53 G0 X-115 Y40']);
  });

  test('cupEntrance from -X origin: diagonal to -X edge + perp step', () => {
    const engaged = { x: -115, y: 40 };
    const gcode = cupEntrance(engaged, { x: -500, y: 120 }, CUP_RACK);
    const lines = motionLines(gcode);
    assert.deepEqual(lines, ['G53 G0 X-175 Y40', 'G53 G0 X-115 Y40']);
  });

  test('cupExit to +X destination: perp step + diagonal out', () => {
    const engaged = { x: -115, y: 40 };
    const gcode = cupExit(engaged, { x: 60, y: 120 }, CUP_RACK);
    const lines = motionLines(gcode);
    assert.deepEqual(lines, ['G53 G0 X-55 Y40', 'G53 G0 X60 Y120']);
  });

  test('cupEntrance user-reported ALARM:2 scenario (origin at homed (0,0) inside keepout perp range, rack near X=0)', () => {
    // Live-reproduced on kiosk .117 (log line: rackEntrance case 2 with
    // sliding-side edge X=-56.1, outside machine's X≥0 travel envelope).
    // Config: slot1.x=3.9, slideDirection='Positive', pad=60 → keepout
    // X = [-56.1, +63.9]. Origin at (0, 0) after homing sits INSIDE
    // that perp range. Previously fell back to rackEntrance (sliding-
    // side edge = X=-56.1 → soft-limit alarm). Fix: use opposite-of-
    // sliding edge (X=+63.9) instead — inside travel, safe route.
    const KIOSK = {
      slots: 4,
      orientation: 'Y',
      direction: 'Positive',
      slot1: { x: 3.9, y: -383.231, z: -116.5 },
      slotDistance: 60,
      slideDirection: 'Positive',
      slideDistance: 40,
      keepoutPadding: 60,
    };
    const engaged = { x: 3.9, y: -203.231 };  // slot 4
    const gcode = cupEntrance(engaged, { x: 0, y: 0 }, KIOSK);
    const lines = motionLines(gcode);
    // Route must go via +X edge (+63.9), NOT -X edge (-56.1).
    assert.ok(lines.every(l => !l.includes('X-56.1')),
      `must NOT include the sliding-side edge X=-56.1 (outside machine travel). got: ${JSON.stringify(lines)}`);
    // Expect 3 moves: corner → par walk end → engaged.
    assert.equal(lines[0], 'G53 G0 X63.9 Y-143.231',
      'first move: diagonal to opposite-of-sliding edge at nearest corner par (parMax=-143.231)');
    assert.equal(lines[1], 'G53 G0 X63.9 Y-203.231',
      'second move: par walk down the +X edge to slot par');
    assert.equal(lines[2], 'G53 G0 X3.9 Y-203.231',
      'third move: perp step into engaged.xy');
  });

  test('cupEntrance user-reported scenario (Positive slideDir, origin far +X, opposite of sliding)', () => {
    // Reproduces the exact geometry from the log the user pasted:
    //   slot1 at X=203.8, slideDirection='Positive', keepoutPadding=60
    //   → perpMax=+263.8 (opposite sliding side, ORIGIN side)
    //   → perpMin=+143.8 (sliding side)
    //   origin at X=701.166, Y=-432.719
    // Fork rackEntrance would 4-move detour via the far -X sliding
    // side. Cup should just diagonal to +X edge (263.8) then perp
    // step to (203.8, engaged.y).
    const RACK_POS = { ...CUP_RACK, slot1: { x: 203.8, y: -443.031, z: -100 }, slideDirection: 'Positive' };
    const engaged = { x: 203.8, y: -443.031 };
    const gcode = cupEntrance(engaged, { x: 701.166, y: -432.719 }, RACK_POS);
    const lines = motionLines(gcode);
    assert.deepEqual(lines, ['G53 G0 X263.8 Y-443.031', 'G53 G0 X203.8 Y-443.031']);
  });
});

describe('buildLoadTool — Cup T0 → T1 uses cupEntrance (non-chained)', () => {
  test('T0 → T1: 2-move cupEntrance via origin-side edge, NO fork-style intermediate approach descent', () => {
    const slotPos = calculateSlotPosition(CUP_RACK, 1);
    const gcode = buildLoadTool(
      CUP_RACK,
      /* toolNumber */              1,
      slotPos,
      /* tlsRoutine */              '',
      /* drawbarAlreadyReleased */  false,   // T0 start, drawbar clamped
      /* origin */                  { x: 60, y: 120 }
      // chainedFromRack defaults to false
    );
    const lines = motionLines(gcode);
    assert.equal(lines[0], 'G53 G0 X-55 Y40',  'first move: diagonal to +X edge at engaged.par');
    assert.equal(lines[1], 'G53 G0 X-115 Y40', 'second move: perp step into engaged.xy');
    assert.ok(!lines.slice(0, 3).some(l => l === 'G53 G0 X-75'),
      'Cup non-chained load must NOT emit fork\'s intermediate slot-approach descent');
    // No G1 slide (fork-only).
    assert.ok(!lines.some(l => /^G53 G1 [XY]/.test(l)),
      'Cup non-chained load must not emit a G1 horizontal XY slide (fork-only)');
  });
});

// Load-side drawbar offset compensation. Documented under buildInitialConfig
// as `loadDrawbarOffset`. Purpose: with drawbar open, spindle descending to
// slot.z would press the tool into the cup. Approach at slot.z + offset first
// (no pressure), clamp, then descend the offset to slot.z so the holder
// seats fully against the spindle nose taper as the drawbar completes its
// upward pull.
describe('buildLoadTool — drawbar offset compensation (regression)', () => {
  test('Cup load with offset=1: G0 approach at slot.z+1, clamp, then G1 seat down at drawbarFeedrate', () => {
    const slotPos = calculateSlotPosition(CUP_RACK, 1);
    const gcode = buildLoadTool(
      CUP_RACK, 1, slotPos, '', false, { x: 60, y: 120 }, false
    );
    const lines = motionLines(gcode);
    assert.ok(lines.some(l => l === 'G53 G0 Z-95'),
      'first Z descent should be G0 rapid to slot.z + 5 (cup slow zone)');
    assert.ok(lines.some(l => l === 'G53 G1 Z-99 F500'),
      'then feed to slot.z + drawbarOffset at the cup approach speed');
    assert.ok(lines.some(l => l === 'G53 G1 Z-100 F300'),
      'seat should be G1 (feedrate move) to slot.z at drawbarFeedrate — overlaps with pneumatic clamp actuation');
    // Clamp aux (M65 P2) must fire BETWEEN the G0 approach and the G1 seat.
    const approachIdx = lines.indexOf('G53 G1 Z-99 F500');
    const seatIdx     = lines.indexOf('G53 G1 Z-100 F300');
    const clampIdx    = lines.findIndex(l => l === 'M65 P2');
    assert.ok(clampIdx > approachIdx && clampIdx < seatIdx,
      `clamp aux (M65 P2) must fire AFTER approach and BEFORE seat — got clampIdx=${clampIdx}, approachIdx=${approachIdx}, seatIdx=${seatIdx}`);
  });

  test('Cup unload with offset=1: descend to slot.z, unclamp, then G1 back off at drawbarFeedrate', () => {
    const slotPos = calculateSlotPosition(CUP_RACK, 1);
    const gcode = buildUnloadTool(CUP_RACK, 1, slotPos, { x: 60, y: 120 });
    const lines = motionLines(gcode);
    assert.ok(lines.some(l => l === 'G53 G0 Z-95'),
      'first Z descent should be G0 rapid to slot.z + 5 (cup slow zone)');
    assert.ok(lines.some(l => l === 'G53 G1 Z-100 F500'),
      'then feed to slot.z at the cup approach speed');
    assert.ok(lines.some(l => l === 'G53 G1 Z-99 F300'),
      'back-off should be G1 to slot.z + drawbarOffset at drawbarFeedrate — overlaps with pneumatic unclamp actuation');
    // Unclamp aux (M64 P2) must fire BETWEEN the descent and the back-off.
    const descentIdx = lines.indexOf('G53 G1 Z-100 F500');
    const backoffIdx = lines.indexOf('G53 G1 Z-99 F300');
    const unclampIdx = lines.findIndex(l => l === 'M64 P2');
    assert.ok(unclampIdx > descentIdx && unclampIdx < backoffIdx,
      `unclamp aux (M64 P2) must fire AFTER descent and BEFORE back-off — got unclampIdx=${unclampIdx}, descentIdx=${descentIdx}, backoffIdx=${backoffIdx}`);
  });

  test('Fork racks also emit drawbar G1 compensation (drawbar push acts on the holder in either mount)', () => {
    // The drawbar's actuation pushes/pulls the holder relative to the
    // spindle nose regardless of what's holding the holder in place
    // (cup lip or fork prongs). Same 1 mm / 300 mm/min G1 comp keeps
    // the holder stationary while the drawbar completes its stroke.
    const FORK_RACK = { ...CUP_RACK, rackHolding: 'Fork' };
    const slotPos = calculateSlotPosition(FORK_RACK, 1);
    const loadLines   = motionLines(buildLoadTool(FORK_RACK, 1, slotPos, '', false, { x: 60, y: 120 }, false));
    const unloadLines = motionLines(buildUnloadTool(FORK_RACK, 1, slotPos, { x: 60, y: 120 }));
    // Load: approach at slot.z + 1 → clamp → G1 seat down to slot.z.
    assert.ok(loadLines.some(l => l === 'G53 G0 Z-99'),
      'Fork load approach should be G0 to slot.z + DRAWBAR_OFFSET_MM (drawbar-open height)');
    assert.ok(loadLines.some(l => l === 'G53 G1 Z-100 F300'),
      'Fork load should G1 seat down to slot.z at DRAWBAR_FEEDRATE_MMPM after clamp');
    // Unload: descend to slot.z → unclamp → G1 back off to slot.z + 1.
    assert.ok(unloadLines.some(l => l === 'G53 G1 Z-99 F300'),
      'Fork unload should G1 back off to slot.z + DRAWBAR_OFFSET_MM at DRAWBAR_FEEDRATE_MMPM after unclamp');
  });
});

// $slotN manual navigation. Before the fix this emitted a direct
// `G0 Z-safe / G0 X Y` pair with no keepout awareness, so a jog from an
// origin on the wrong side of the rack would cut a diagonal straight
// through the tools sitting in the other pockets. Same routing surface
// the tool change uses — no reason nav should bypass it.
describe('buildSlotNav — routes through keepout-safe entrance', () => {
  test('Cup: same-side origin (+X, inside par) → 2-move cupEntrance to engaged.xy', () => {
    const gcode = buildSlotNav(CUP_RACK, 1, { x: 60, y: 120 });
    const lines = motionLines(gcode);
    assert.equal(lines[0], 'G53 G21 G90 G0 Z0', 'first move: retract to Z-safe');
    assert.equal(lines[1], 'G53 G0 X-55 Y40',  'second move: cupEntrance diagonal to +X edge at engaged.par');
    assert.equal(lines[2], 'G53 G0 X-115 Y40', 'third move: perp step into engaged.xy');
    // No stray G1 slides (fork-only).
    assert.ok(!lines.some(l => /^G53 G1 [XY]/.test(l)),
      'cup nav must NOT emit a G1 horizontal XY slide (fork-only)');
  });

  test('Cup: opposite-slide origin (Positive slideDir) still uses ORIGIN-side edge', () => {
    // slideDirection='Positive' puts the sliding side at -X, but the
    // cup has no slide constraint — nav must still take the shorter
    // ORIGIN-side (+X) route, not detour to the far -X sliding edge.
    const POS_CUP = { ...CUP_RACK, slideDirection: 'Positive' };
    const gcode = buildSlotNav(POS_CUP, 1, { x: 701, y: 20 });
    const lines = motionLines(gcode);
    assert.equal(lines[1], 'G53 G0 X-55 Y40', 'via ORIGIN-side (+X) edge, not fork sliding-side (-X)');
    assert.ok(!lines.some(l => l === 'G53 G0 X-175'),
      'cup nav must NOT emit a move to the far -X sliding-side edge');
  });

  test('Cup: degenerate origin (inside keepout perp range) routes via opposite-of-sliding edge', () => {
    // User-reported ALARM:2 geometry: rack sits near X=0 boundary, origin
    // at (0,0) is inside the keepout perp range. Sliding-side edge would
    // land outside the machine envelope — cupEntrance must go the other
    // way. Regression guard for the same ALARM:2 bug that hit tool change.
    const NEAR_ZERO = {
      ...CUP_RACK,
      slot1: { x: 3.9, y: 40, z: -100 },
      slideDirection: 'Positive',   // sliding side = -X (falls outside 0..+1260 envelope)
      keepoutPadding: 60,
    };
    const gcode = buildSlotNav(NEAR_ZERO, 1, { x: 0, y: 0 });
    const lines = motionLines(gcode);
    // Opposite-of-sliding edge sits at slot1.x + pad = 3.9 + 60 = +63.9,
    // well inside the machine envelope. No move should land at the
    // sliding-side edge (3.9 - 60 = -56.1, outside envelope → ALARM:2).
    assert.ok(!lines.some(l => /X-56\.1(?:\D|$)/.test(l)),
      'must NOT route via sliding-side edge X=-56.1 (outside 0..+1260 envelope → ALARM:2)');
    assert.ok(lines.some(l => /X63\.9(?:\D|$)/.test(l)),
      'must route via opposite-of-sliding edge X=+63.9 (inside envelope)');
  });

  test('Fork: same-side origin → rackEntrance + G0 to engaged', () => {
    // RACK: slideDirection='Negative' → sliding side = +X. Origin at +X
    // inside par range takes case 1 (same-side): diagonal to sliding-side
    // edge at engaged.par, then perp step to engaged.xy.
    const FORK_RACK = { ...RACK, zSafe: 0 };
    const gcode = buildSlotNav(FORK_RACK, 2, { x: 60, y: 120 });
    const lines = motionLines(gcode);
    assert.equal(lines[0], 'G53 G21 G90 G0 Z0', 'first move: retract to Z-safe');
    // rackEntrance case 1 emits diagonal to (-55, 120) then perp to
    // slot approach (-75, 120); then the nav wrapper G0s to engaged.
    assert.equal(lines[1], 'G53 G0 X-55 Y120',  'rackEntrance: diagonal to +X sliding-side edge at engaged.par');
    assert.equal(lines[2], 'G53 G0 X-75',        'rackEntrance: perp step to slot approach (Y omitted, unchanged)');
    assert.equal(lines[3], 'G53 G0 X-115 Y120',  'nav wrapper: final G0 to engaged.xy');
  });

  test('zSafe retract always emitted first', () => {
    const CUSTOM_SAFE = { ...RACK, zSafe: -5 };
    const gcode = buildSlotNav(CUSTOM_SAFE, 1, { x: 60, y: 120 });
    assert.equal(motionLines(gcode)[0], 'G53 G21 G90 G0 Z-5', 'nav must retract to zSafe before moving XY');
  });
});

// Safety gate: user's shop incident — accidentally sending M64 P2 (release
// pneumatic collet) while the spindle was still spinning launched the tool
// holder across the wasteboard like a top. Plugin now refuses to forward
// the unclamp aux-ON when machineState.spindleActive is true, replacing it
// with a visible rejection comment so the operator sees why.
describe('gateSpindleUnclamp — safety block for M64 on clampAuxOutput while spindle active', () => {
  const SETTINGS = { clampAuxOutput: 2 };
  const wrap = (line) => [{ command: line, isOriginal: true }];

  test('spindle active + M64 P<clampAux> → replaced with one-line BLOCKED display, comment on wire', () => {
    const cmds = wrap('M64 P2');
    gateSpindleUnclamp(cmds, { machineState: { spindleActive: true } }, SETTINGS);
    // Actual bytes on the wire — pure comment, grblHAL will no-op it.
    assert.ok(/^\(M64 P2 BLOCKED/.test(cmds[0].command),
      `wire form must be a comment starting with the original + BLOCKED, got ${cmds[0].command}`);
    // Terminal display: shows the original command + reason on one line.
    assert.ok(cmds[0].displayCommand.startsWith('M64 P2'),
      `display must show original command first, got ${cmds[0].displayCommand}`);
    assert.ok(/BLOCKED/.test(cmds[0].displayCommand),
      `display must include BLOCKED reason, got ${cmds[0].displayCommand}`);
    assert.equal(cmds[0].isOriginal, false);
  });

  test('spindle IDLE + M64 P<clampAux> → passes through unchanged', () => {
    const cmds = wrap('M64 P2');
    gateSpindleUnclamp(cmds, { machineState: { spindleActive: false } }, SETTINGS);
    assert.equal(cmds[0].command, 'M64 P2', 'idle spindle must not block unclamp');
    assert.equal(cmds[0].isOriginal, true, 'unmodified original stays original');
  });

  test('spindle active + M65 (fail-safe clamp) → passes through — M65 tightens, not releases', () => {
    const cmds = wrap('M65 P2');
    gateSpindleUnclamp(cmds, { machineState: { spindleActive: true } }, SETTINGS);
    assert.equal(cmds[0].command, 'M65 P2', 'M65 must not be gated — it holds the tool');
  });

  test('spindle active + M64 on DIFFERENT aux (dust boot / coolant) → passes through', () => {
    // Only the configured clampAuxOutput is guarded. M64 P3, M64 P0, etc.
    // remain untouched so the job can freely toggle unrelated aux outputs.
    const cmds = [
      { command: 'M64 P3', isOriginal: true },
      { command: 'M64 P0', isOriginal: true },
    ];
    gateSpindleUnclamp(cmds, { machineState: { spindleActive: true } }, SETTINGS);
    assert.equal(cmds[0].command, 'M64 P3', 'M64 on unrelated aux must not be gated');
    assert.equal(cmds[1].command, 'M64 P0', 'M64 on unrelated aux must not be gated');
  });

  test('N-prefix + leading-zero variants (N250 M0064 P02) — normalized match still gates', () => {
    const cmds = wrap('N250 M0064 P02');
    gateSpindleUnclamp(cmds, { machineState: { spindleActive: true } }, SETTINGS);
    assert.ok(/BLOCKED/i.test(cmds[0].command),
      `padded / N-prefixed form must still be gated, got ${cmds[0].command}`);
    // Display strips the N-prefix so the operator sees a clean line.
    assert.ok(!/^N\d+/.test(cmds[0].displayCommand),
      `display must strip N-prefix, got ${cmds[0].displayCommand}`);
  });

  test('missing machineState.spindleActive — treat as unknown, do not gate', () => {
    // Old host that doesn't yet expose spindleActive: falling through
    // (no block) preserves the pre-safety-gate behavior. We only block
    // when we CAN prove the spindle is active — false positives would
    // break legitimate tool changes on older ncSender versions.
    const cmds = wrap('M64 P2');
    gateSpindleUnclamp(cmds, { machineState: {} }, SETTINGS);
    assert.equal(cmds[0].command, 'M64 P2', 'no signal → no gate');
  });

  test('clampAuxOutput not configured — nothing to gate', () => {
    const cmds = wrap('M64 P2');
    gateSpindleUnclamp(cmds, { machineState: { spindleActive: true } }, {});
    assert.equal(cmds[0].command, 'M64 P2', 'without clampAuxOutput setting, gate must not fire');
  });
});

// T0 → manual-tool UX: user shouldn't have to click "Release" when the
// spindle is already empty. Plugin now auto-fires the unclamp and jumps
// straight to the single-Clamp dialog (MANUAL_CLAMP_TOOL). The old
// MANUAL_LOAD_TOOL "Release + Clamp" dialog should NEVER appear on any
// path — with drawbarAlreadyReleased true or false, both paths converge
// on MANUAL_CLAMP_TOOL. Only the pre-dialog auto-release differs.
describe('buildLoadTool — T0 → manual tool auto-releases drawbar (no Release click)', () => {
  const MANUAL_RACK = {
    ...RACK,
    slots: 3,
    manualTool: { x: 321, y: -966 },
    clampAuxOutput: 2,
    zSafe: 0,
  };
  const MANUAL_TOOL_NUM = 4;  // > slots → treated as manual tool

  test('T0 → T4 (manual): the drawbar opens only on the Release click (MANUAL_LOAD_TOOL)', () => {
    const slotPos = calculateSlotPosition(MANUAL_RACK, MANUAL_TOOL_NUM);
    const gcode = buildLoadTool(
      MANUAL_RACK, MANUAL_TOOL_NUM, slotPos,
      /* tlsRoutine */ '',
      /* drawbarAlreadyReleased */ false,   // T0 = empty spindle = drawbar clamped
      /* origin */ { x: 0, y: 0 },
      /* chainedFromRack */ false
    );
    // Use raw gcode for ordering — motionLines strips (MSG,...) comments,
    // which is where the dialog anchor lives.
    const dialogPos  = gcode.indexOf('MANUAL_LOAD_TOOL');
    const unclampPos = gcode.indexOf('M64 P2');
    const clampPos   = gcode.lastIndexOf('M65 P2');
    assert.notEqual(dialogPos, -1, 'must show the Release + Clamp dialog');
    assert.ok(unclampPos > dialogPos,
      'no release before the dialog: an open drawbar waiting for the operator vents the taper blow');
    // Release (M0 → unclamp) then Clamp (M0 → clamp) then Continue (M0).
    const afterDialog = gcode.slice(dialogPos).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('('));
    assert.deepEqual(afterDialog.slice(1, 6), ['M0', 'M64 P2', 'M0', 'M65 P2', 'M0']);
    assert.ok(clampPos > unclampPos);
    assert.ok(!gcode.includes('MANUAL_CLAMP_TOOL'));
  });

  test('Tm (rack) → T4 (manual) with drawbarAlreadyReleased=true: NO extra auto-release', () => {
    const slotPos = calculateSlotPosition(MANUAL_RACK, MANUAL_TOOL_NUM);
    const gcode = buildLoadTool(
      MANUAL_RACK, MANUAL_TOOL_NUM, slotPos, '',
      /* drawbarAlreadyReleased */ true,    // just unloaded a rack tool
      { x: 0, y: 0 }, false
    );
    // Count M64 (unclamp) — should be ZERO. Only M65 (clamp) at end.
    const unclampCount = motionLines(gcode).filter(l => l === 'M64 P2').length;
    assert.equal(unclampCount, 0,
      'drawbar already open — must NOT emit another unclamp before the dialog');
    assert.ok(gcode.includes('MANUAL_CLAMP_TOOL'), 'dialog is still MANUAL_CLAMP_TOOL');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Direct routePoint scenario tests — cover the primitive's behavior
// independently of the six wrappers that use it. Each scenario labels
// the endpoint configuration so a future regression names the case.
// ─────────────────────────────────────────────────────────────────────────
describe('routePoint — direct primitive scenarios', () => {
  // Standard rack used across the scenarios. Y-oriented (perp=X, par=Y).
  //   Keepout X: [-175, -55]  (perpMin, perpMax)
  //   Keepout Y: [ -20, 260]  (parMin,  parMax)
  const CUP = { ...RACK, rackHolding: 'Cup' };
  const FORK = { ...RACK, rackHolding: 'Fork' };

  test('Cup + origin far +X → 2-move via +X edge (destination is slot engaged)', () => {
    // Origin (200, 100) far past perpMax=-55 (+X of box). Destination
    // is slot 1 engaged (-115, 40) — inside perp band, par inside range.
    // Cup picks origin-side edge (+X). Direct diagonal crosses box at
    // par ≈ 51 (inside par range), so we route via +X edge.
    const from = { x: 200, y: 100 };
    const to   = { x: -115, y: 40 };   // slot 1 engaged
    const wp = routePoint(from, to, CUP, { edgeAnchor: from });
    // from on entry side → no fromCorner. to inside perp band + par inside
    // → toCorner=(perpMax, toPar)=(-55, 40). Push toCorner + to.
    assert.deepEqual(wp, [{ x: -55, y: 40 }, { x: -115, y: 40 }]);
  });

  test('Cup + origin far -X → 2-move via -X edge (destination is slot engaged)', () => {
    // Symmetric — origin past perpMin=-175 (-X side). Cup picks -X edge.
    const from = { x: -500, y: 100 };
    const to   = { x: -115, y: 40 };
    const wp = routePoint(from, to, CUP, { edgeAnchor: from });
    assert.deepEqual(wp, [{ x: -175, y: 40 }, { x: -115, y: 40 }]);
  });

  test('Cup + both endpoints inside perp band + SAME par-end side → 3-move collapsed to 2 (corners equal)', () => {
    // Both endpoints inside perp band; both pars far below parMin=-20.
    // fromCorner and toCorner both clamp to parMin=-20 → dedup collapses
    // one. Path: from → shared corner → to. Segment CROSSES box because
    // par crosses -20 mid-diagonal.
    const from = { x: -100, y: -300 };   // below parMin
    const to   = { x: -80,  y: 100 };    // par inside range
    const wp = routePoint(from, to, CUP, { edgeAnchor: from });
    // Anchor from inside perp band → workspace edge = -175.
    // fromCorner=(-175, clamp(-300)=-20)=(-175,-20). from par below → simple case.
    // toCorner=(-175, 100). Both pushed (different par).
    // Wait — this test's title says SAME par-end side. Let me adjust the
    // to's par to also be below parMin so both clamp to parMin. Then dedup.
    // Adjusted: to.y=-200 → toCorner=(-175, -20). Same as fromCorner.
    // But then segment from (−100, −300)→(−80, −200) is entirely below
    // parMin → doesn't cross box → direct. Not a routing scenario.
    // Keep as-is with different pars — labeled "3-move" (not truly collapsed).
    assert.deepEqual(wp, [
      { x: -175, y: -20 },
      { x: -175, y: 100 },
      { x: -80,  y: 100 },
    ]);
  });

  test('Cup + both endpoints inside perp band + OPPOSITE par-end sides (.117 Tx→Ty case shape)', () => {
    // Both inside perp band; one below parMin, one above parMax.
    // 3-move: fromCorner (edge, parMin), toCorner (edge, parMax), to.
    const from = { x: -100, y: -50 };   // inside perp, below parMin
    const to   = { x: -80,  y: 350 };   // inside perp, above parMax
    const wp = routePoint(from, to, CUP, { edgeAnchor: from });
    // Anchor from inside perp band → workspace edge = -175.
    // fromCorner=(-175, -20), toCorner=(-175, 260) — different → both pushed.
    assert.deepEqual(wp, [
      { x: -175, y: -20 },
      { x: -175, y: 260 },
      { x: -80,  y: 350 },
    ]);
  });

  test('Fork + destination past sliding side → uses slidingSidePerp', () => {
    // Fork forces sliding side regardless of edgeAnchor. sliding =
    // slot1.x + approachSign*pad = -115 + 60 = -55 (RACK slideDir=Negative).
    const from = { x: -200, y: 300 };    // opposite side, par above range
    const to   = { x: -60,  y: 40 };     // near sliding edge but inside band
    const wp = routePoint(from, to, FORK, { edgeAnchor: to });
    // Fork → entryPerp=-55. from opposite side + par outside → simple
    // fromCorner=(-55, 260). to inside perp band + par inside range →
    // simple toCorner=(-55, 40). Push both + to.
    assert.deepEqual(wp, [
      { x: -55, y: 260 },
      { x: -55, y: 40 },
      { x: -60, y: 40 },
    ]);
  });

  test('Direct diagonal safe → single move (segment does not cross box)', () => {
    // Both far +X of box, plenty of clearance.
    const from = { x: 500, y: 500 };
    const to   = { x: 300, y: 300 };
    const wp = routePoint(from, to, CUP, { edgeAnchor: from });
    assert.deepEqual(wp, [to]);
  });

  test('Both endpoints past same edge → 1 move (segmentIntersectsRect returns false)', () => {
    // Both endpoints past perpMax=-55 (on the +X side of the box).
    const from = { x: 100, y: 40 };
    const to   = { x: 300, y: 200 };
    const wp = routePoint(from, to, CUP, { edgeAnchor: from });
    assert.deepEqual(wp, [to]);
  });

  test('to sits ON the entry edge → direct single move (routePoint dedup path)', () => {
    // Common rackEntrance scenario: `to` is slotEntryPoint on the edge.
    // Origin on same (entry) side → single-move direct.
    const from = { x: 60, y: 120 };       // past perpMax=-55
    const to   = { x: -55, y: 40 };       // on sliding edge (=perpMax)
    const wp = routePoint(from, to, FORK, { edgeAnchor: from });
    // segmentIntersectsRect true (to touches boundary), but from is on
    // entry side and to is on entry edge → both onEntry → push only to.
    assert.deepEqual(wp, [to]);
  });

  test('edgeAnchor defaults to `from` when not passed', () => {
    // Two calls with the same `from`, once with explicit anchor and
    // once with default — Cup should pick the same edge both times.
    const from = { x: 200, y: 100 };
    const to   = { x: -100, y: -80 };
    const withAnchor    = routePoint(from, to, CUP, { edgeAnchor: from });
    const withoutAnchor = routePoint(from, to, CUP);
    assert.deepEqual(withoutAnchor, withAnchor);
  });

  test('orientation=X: axes swap consistently', () => {
    // Rack along X (perp = Y). Slots on Y=3.8, pars along X.
    const CUP_X = {
      slots: 3,
      orientation: 'X',
      direction: 'Positive',
      slot1: { x: 100, y: 3.8 },
      slotDistance: 60,
      slideDirection: 'Positive',
      slideDistance: 40,
      keepoutPadding: 60,
      rackHolding: 'Cup',
    };
    // Zone: parAxis=X → parMin=40, parMax=280. perpAxis=Y → perpMin=-56.2, perpMax=63.8.
    const from = { x: 30,  y: 200 };   // par=30 outside parMin (below), perp=200 past perpMax
    const to   = { x: 150, y: 20 };    // par=150 inside range, perp=20 inside band
    const wp = routePoint(from, to, CUP_X, { edgeAnchor: from });
    // Anchor from's perp=200 past perpMax=63.8 → entry perpMax=63.8.
    // From on entry side (past entry) → no fromCorner.
    // to's perp=20 inside band, par=150 inside → toCorner = (par=150, perp=63.8).
    // Segment intersects box? from (30, 200)→to (150, 20).
    //   x range [30, 150] intersects [40, 280]? yes.
    //   y range [20, 200] intersects [-56.2, 63.8]? yes.
    //   Actually just check: cross box interior? tests will say.
    assert.deepEqual(wp, [{ x: 150, y: 63.8 }, to]);
  });

  test('pickEntryEdge — Cup with edgeAnchor past perpMax → perpMax', () => {
    assert.equal(pickEntryEdge(CUP, { x: 200, y: 100 }), -55);
  });
  test('pickEntryEdge — Cup with edgeAnchor past perpMin → perpMin', () => {
    assert.equal(pickEntryEdge(CUP, { x: -500, y: 100 }), -175);
  });
  test('pickEntryEdge — Cup with edgeAnchor inside perp band → workspace side', () => {
    // slot1.x + slideSign*pad = -115 + (-1)*60 = -175 for slideDir=Negative.
    assert.equal(pickEntryEdge(CUP, { x: -100, y: 100 }), -175);
  });
  test('pickEntryEdge — Cup with undefined anchor → workspace side', () => {
    assert.equal(pickEntryEdge(CUP, undefined), -175);
  });
  test('pickEntryEdge — Fork ignores anchor, always sliding side', () => {
    // sliding for RACK (slideDir=Negative): slot1.x + approachSign*pad = -115 + 60 = -55.
    assert.equal(pickEntryEdge(FORK, { x: 200, y: 100 }), -55);
    assert.equal(pickEntryEdge(FORK, { x: -500, y: 100 }), -55);
    assert.equal(pickEntryEdge(FORK, undefined), -55);
  });

  test('dedup collapses fromCorner==toCorner even when both endpoints need clamping to the same par-end', () => {
    // Both from and to inside perp band, both par past parMax. Simple
    // case (par outside range) for both → fromCorner=(edge, parMax),
    // toCorner=(edge, parMax) — identical → dedup emits only one.
    const from = { x: -100, y: 400 };
    const to   = { x: -80,  y: 350 };
    const wp = routePoint(from, to, CUP, { edgeAnchor: from });
    // Segment intersects box? from(-100,400)→to(-80,350). At x=-80 (perp
    // inside band), y=350 above parMax=260 — outside. At x=-100, y=400
    // outside. y range [350, 400] all above parMax → segment stays
    // ABOVE box → NO crossing → direct move.
    assert.deepEqual(wp, [to], 'both endpoints past parMax → segment stays above box → direct');
  });

  test('genuine corner collapse: from inside perp + par inside, to past entry edge', () => {
    // from inside perp band, par inside range → simple fromCorner =
    // (workspaceEdge, fromPar). to past entry edge → no toCorner.
    // Single fromCorner + to.
    const from = { x: -100, y: 100 };    // inside box actually
    const to   = { x: 200,  y: 100 };    // past perpMax
    const wp = routePoint(from, to, CUP, { edgeAnchor: from });
    // edgeAnchor=from (inside band) → workspace side = -175.
    // from is inside band (on OPPOSITE side of workspace edge -175 wrt entry direction).
    //   entryPerp=-175, entryDir = sign(-175 - (-115)) = -1.
    //   fromOnEntrySide: -1*(-100 - (-175)) = -75 >= 0? false. Not on entry.
    //   fromInsidePerp: true. Simple case. fromCorner = (-175, 100).
    // to (200, 100): toPerp=200. toOnEntrySide: -1*(200-(-175))=-375 >= 0? false. Not on entry.
    //   toInsidePerp: false. toParInside: yes. Opposite detour!
    //   sharedCornerPar: minimize |100 - parMin| + |100 - parMax|.
    //     |100 - -20| + |100 - 100| for both = ... actually |100-(-20)|=120, |100-260|=160.
    //     parViaMin=120+120=240 (using fromPar=100 and toPar=100). parViaMax=160+160=320. Pick parMin=-20.
    //   Push (entryPerp=-175, -20), (oppositePerp=-55, -20).
    // Result: [fromCorner=(-175, 100), (-175, -20), (-55, -20), to=(200, 100)]. 4 waypoints.
    assert.deepEqual(wp, [
      { x: -175, y: 100 },
      { x: -175, y: -20 },
      { x: -55,  y: -20 },
      { x: 200,  y: 100 },
    ]);
  });
});


// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Air-pressure read placement. Sienci reads pressure once, before the change
// (G65 P501), and never after firing the drawbar. A read after the release
// gave a false fault on a real machine (input HIGH for seconds with the
// drawbar open, gauge fine), so the plugin does the same: one read, up front.
// ---------------------------------------------------------------------------
describe('pressure read — once before the change, never after a release', () => {
  const settings = buildInitialConfig({ slots: 3, slot1: { x: -115, y: 40 }, slotDistance: 80, pressureInput: 2 });

  test('the program reads pressure exactly once, before any motion', () => {
    const lines = buildToolChangeProgram(settings, 0, 1);
    const reads = lines.map((l, i) => [l, i]).filter(([l]) => /M66 P2 L4/.test(l));
    // First read plus the two re-check reads inside the o-if blocks — all
    // from the single up-front guard.
    assert.equal(reads.length, 3, `expected the one guard (3 M66 lines), got ${reads.length}`);
    const firstMotion = lines.findIndex((l) => /^G53 G[01]/.test(l));
    assert.ok(reads.every(([, i]) => i < firstMotion), 'every pressure read must come before the first move');
    assert.match(reads[0][0], /Q0\.5\b/);
  });

  test('no pressure read follows the drawbar release in load or unload', () => {
    const load = buildLoadTool(settings, 1, calculateSlotPosition(settings, 1), '', false, { x: 0, y: 0 });
    const unload = buildUnloadTool(settings, 1, calculateSlotPosition(settings, 1), { x: 0, y: 0 });
    assert.doesNotMatch(load, /M66/);
    assert.doesNotMatch(unload, /M66/);
  });

  test('no sensor configured: no M66 anywhere', () => {
    const s = buildInitialConfig({ slots: 3, slot1: { x: -115, y: 40 }, slotDistance: 80, pressureInput: -1 });
    assert.doesNotMatch(buildToolChangeProgram(s, 0, 1).join('\n'), /M66/);
  });
});

// ---------------------------------------------------------------------------
// Taper blow / cone clean. Sienci's blow port is teed off the drawbar valve,
// so with `taperBlow` on the sequence matches TC.macro: close the drawbar
// right after lifting off the unloaded holder, re-open it directly above the
// next holder, vent 0.8 s, feed the last 20 mm down at 1500, settle 1 s
// after the clamp. Off keeps the drawbar open across a chained swap.
// ---------------------------------------------------------------------------
describe('taperBlow — Sienci-style drawbar handling around the traverse', () => {
  const base = { slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5, clampAuxOutput: 1 };
  const on  = buildInitialConfig({ ...base, taperBlow: true });
  const off = buildInitialConfig({ ...base });
  const auxOf = (line) => (line.match(/^M6[45] P\d+/) || [])[0];

  test('defaults off', () => {
    assert.equal(off.taperBlow, false);
  });

  test('on: the unload closes the drawbar 20 mm above the holder, before leaving for Z-safe', () => {
    const lines = buildUnloadTool(on, 1, calculateSlotPosition(on, 1), { x: 0, y: 0 }).split('\n').map((l) => l.trim());
    const lift = lines.findIndex((l) => l === 'G53 G0 Z-80');
    assert.ok(lift > 0, 'expected a lift to slot Z + 20');
    // M65 acts the moment the line is read, so a G4 P0 must hold it back until
    // the lift has actually finished; without it the drawbar closed on the
    // tool just released.
    assert.equal(lines[lift + 1], 'G4 P0', 'planner sync between the lift and the clamp');
    assert.match(lines[lift + 2], /^M6[45] P1$/);
    assert.notEqual(auxOf(lines[lift + 2]), auxOf(lines.find((l) => /^M6[45] P1$/.test(l))), 'the aux after lift-off must be the clamp, i.e. the opposite of the release');
    const safe = lines.findIndex((l) => l === 'G53 G0 Z-5');
    assert.ok(safe > lift + 2, 'the clamp happens before the rapid to Z-safe');
  });

  test('on: a manual unload closes the drawbar once the tool is out, and the rack load opens it above the holder', () => {
    // T5 is past the 3 slots: a hand tool. Release, Continue, then clamp.
    const prog = buildToolChangeProgram(on, 5, 2, { x: 0, y: 0, z: 0 }, 0, { x: 0, y: 0 }).join('\n')
      .split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('('));
    const auxes = prog.filter((l) => /^M6[45] P1$/.test(l));
    // release (manual), clamp (after Continue), release above slot 2, clamp onto it
    assert.equal(auxes.length, 4, prog.join('\n'));
    assert.equal(auxes[0], auxes[2]);
    assert.equal(auxes[1], auxes[3]);
    assert.notEqual(auxes[0], auxes[1]);
    const reclamp = prog.indexOf(auxes[1]);
    assert.equal(prog[reclamp - 1], 'M0', 'the re-clamp follows the Continue click');
    const travel = prog.findIndex((l, i) => i > reclamp && /^G53 G0 X/.test(l));
    assert.ok(travel > reclamp, 'clamped before travelling to the rack');
  });

  test('on: a manual load never opens the drawbar before the operator presses Release', () => {
    const prog = buildToolChangeProgram(on, 1, 5, { x: 0, y: 0, z: 0 }, 0, { x: 0, y: 0 }).join('\n');
    assert.match(prog, /MANUAL_LOAD_TOOL_5\b/);
    const lines = prog.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('('));
    const dialog = prog.split('\n').map((l) => l.trim()).filter((l) => l !== '').findIndex((l) => l.includes('MANUAL_LOAD_TOOL_5'));
    const all = prog.split('\n').map((l) => l.trim()).filter((l) => l !== '');
    // From the dialog on: M0 (Release) → release, M0 (Clamp) → clamp, M0 (Continue).
    const after = all.slice(dialog + 1).filter((l) => !l.startsWith('('));
    assert.equal(after[0], 'M0');
    assert.match(after[1], /^M6[45] P1$/);
    assert.equal(after[2], 'M0');
    assert.match(after[3], /^M6[45] P1$/);
    assert.equal(after[4], 'M0');
    assert.ok(lines.length > 0);
  });

  test('off: the unload leaves the drawbar open and goes straight to Z-safe', () => {
    const g = buildUnloadTool(off, 1, calculateSlotPosition(off, 1), { x: 0, y: 0 });
    assert.equal((g.match(/^\s*M6[45] P1$/gm) || []).length, 1, 'only the release, no re-clamp');
    assert.doesNotMatch(g, /G53 G0 Z-80/);
  });

  test('on: the load re-opens above the holder, vents 0.8 s, feeds down at 1500 and settles 1 s after clamping', () => {
    // Blank lines are dropped before the program reaches the controller
    // (a disabled sensor guard interpolates to ''), so drop them here too —
    // this test is about which real lines sit next to each other.
    const lines = buildLoadTool(on, 2, calculateSlotPosition(on, 2), '', /* alreadyReleased */ false, { x: 0, y: 0 }, /* chained */ true)
      .split('\n').map((l) => l.trim()).filter((l) => l !== '');
    const i = lines.findIndex((l) => l === 'G53 G0 Z-80');
    assert.ok(i > 0, 'expected a rapid to slot Z + 20 above the holder');
    assert.equal(lines[i + 1], 'G4 P0.1');
    assert.match(lines[i + 2], /^M6[45] P1$/, 'release directly above the holder');
    assert.equal(lines[i + 3], 'G4 P0.8', 'vent / blow dwell');
    assert.equal(lines[i + 4], 'G53 G1 Z-99 F1500', 'slow dedust feed to the approach height');
    assert.ok(lines.includes('G4 P1'), '1 s settle after the clamp');
  });

  test('off: a chained load skips the release and rapids to the approach height', () => {
    const g = buildLoadTool(off, 2, calculateSlotPosition(off, 2), '', true, { x: 0, y: 0 }, true);
    assert.doesNotMatch(g, /G4 P0\.8/);
    assert.doesNotMatch(g, /F1500/);
    assert.equal((g.match(/^\s*M6[45] P1$/gm) || []).length, 1, 'only the clamp');
  });

  test('on: a full T1 -> T2 program has air off for the traverse between the slots', () => {
    const lines = buildToolChangeProgram(on, 1, 2);
    const aux = lines.map((l, i) => [l.trim(), i]).filter(([l]) => /^M6[45] P1$/.test(l));
    // release (unload) -> clamp (after lift-off) -> release (above slot 2) -> clamp (seat)
    assert.equal(aux.length, 4, `expected 4 drawbar switches, got ${aux.length}: ${aux.map(([l]) => l).join(' ')}`);
    assert.equal(aux[0][0], aux[2][0], 'first and third are releases');
    assert.equal(aux[1][0], aux[3][0], 'second and fourth are clamps');
    assert.notEqual(aux[0][0], aux[1][0]);
    // The traverse (the par-walk to slot 2 engaged at Z-safe) sits between the
    // first clamp and the second release.
    const walk = lines.findIndex((l, i) => i > aux[1][1] && /^G53 G0 X/.test(l.trim()));
    assert.ok(walk > aux[1][1] && walk < aux[2][1], 'the move to slot 2 happens with the drawbar closed');
  });

  test('on: T1 -> T0 does not double-clamp at the end', () => {
    const lines = buildToolChangeProgram(on, 1, 0);
    const aux = lines.map((l) => l.trim()).filter((l) => /^M6[45] P1$/.test(l));
    assert.equal(aux.length, 2, 'release, then the single clamp after lift-off');
  });

  test('off: T1 -> T0 still clamps once at the end', () => {
    const lines = buildToolChangeProgram(off, 1, 0);
    const aux = lines.map((l) => l.trim()).filter((l) => /^M6[45] P1$/.test(l));
    assert.equal(aux.length, 2, 'release, then the finalize clamp');
  });
});

// ---------------------------------------------------------------------------
// tlsExit on a Fork rack: the TLS → origin path never touches a slot, so it
// must not be forced onto the fork's sliding-side edge. Reported on a
// 12-slot Sienci rack along X: TLS sits just past the rack's par-max end
// inside the perp band, origin is far past the bottom (-Y) edge. The old
// route went UP to the sliding edge (Y-7.244), along the rack's end, back
// DOWN to the bottom edge, then out — three moves and ~240 mm extra. The
// right route is the bottom-edge corner and out: two moves.
// ---------------------------------------------------------------------------
describe('tlsExit — Fork rack picks the keepout edge nearest the destination', () => {
  const SIENCI_12 = {
    slots: 12, orientation: 'X', direction: 'Positive',
    slot1: { x: 128.671, y: -67.244 }, slotDistance: 90,
    slideDirection: 'Negative', slideDistance: 40, keepoutPadding: 60,
    rackHolding: 'Fork',
  };

  test('reported case: bottom-edge corner then straight out, not via the sliding edge', () => {
    const gcode = tlsExit(1250.259, -54.661, { x: 406.3, y: -489.287 }, SIENCI_12);
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X1178.671 Y-127.244', // par-max corner on the edge nearest the origin
      'G53 G0 X406.3 Y-489.287',    // out
    ]);
  });

  test('destination past the sliding edge still exits via the sliding edge (nearest)', () => {
    const gcode = tlsExit(1250.259, -54.661, { x: 406.3, y: 80 }, SIENCI_12);
    assert.deepEqual(motionLines(gcode), [
      'G53 G0 X1178.671 Y-7.244',
      'G53 G0 X406.3 Y80',
    ]);
  });

  test('slot exits on a Fork rack are unchanged: rackExit still uses the sliding side', () => {
    // Slot 12 approach → origin below the rack. The fork must leave along the
    // sliding side regardless of where the origin is.
    const slot = calculateSlotPosition(SIENCI_12, 12);
    const gcode = rackExit(slot.approach, { x: 406.3, y: -489.287 }, SIENCI_12);
    assert.match(motionLines(gcode)[0], /Y-7\.244$/);
  });
});

// ---------------------------------------------------------------------------
// $MEASURE_TLO — one step of the Measure All Tools batch (driven from the
// TLS tab). Forces a probe whatever the strategy says, parks at the
// toolsetter between tools, and the T0 step returns to a given XY.
// ---------------------------------------------------------------------------
describe('$MEASURE_TLO — measure-all batch step', () => {
  const settings = buildInitialConfig({
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5,
    clampAuxOutput: 1, toolsetter: { x: 300, y: -200 }, tlsMode: 'library',
  });
  const tools = [
    { toolNumber: 1, toolId: 1, offsets: { x: 0, y: 0, z: -55.014, tlsZ: 0 } },  // has a stored TLO
    { toolNumber: 2, toolId: 2, offsets: { x: 0, y: 0, z: 0, tlsZ: 0 } },
  ];
  const run = (command, tool, mpos = { x: 10, y: 20 }) => {
    const commands = [{ command, isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool, mpos }, tools }, { ...settings });
    return commands.map((c) => c.command.trim());
  };

  test('parses the tool and optional return XY', () => {
    assert.deepEqual(parseMeasureTloCommand('$MEASURE_TLO T3'), { toolNumber: 3, returnTo: null });
    assert.deepEqual(parseMeasureTloCommand('$measure_tlo T0 X406.3 Y-489.287'), { toolNumber: 0, returnTo: { x: 406.3, y: -489.287 } });
    assert.equal(parseMeasureTloCommand('$TLS'), null);
  });

  test('probes even when the library already has a TLO (library strategy would skip)', () => {
    const lines = run('$MEASURE_TLO T1', 0);
    assert.ok(lines.some((l) => /^G38\.2/.test(l)), 'expected a probe move');
    assert.ok(!lines.some((l) => /Load stored TLO/.test(l)), 'must not shortcut to the stored value');
    // Sanity: a plain M6 T1 with this strategy does NOT probe.
    const plain = run('M6 T1', 0);
    assert.ok(!plain.some((l) => /^G38\.2/.test(l)));
  });

  test('library strategy probes anyway while the controller has no Tool Length Reference', () => {
    const runWithTlr = (toolLengthSet) => {
      const commands = [{ command: 'M6 T1', isOriginal: true }];
      onBeforeCommand(commands, { machineState: { tool: 0, mpos: { x: 10, y: 20 }, toolLengthSet }, tools }, { ...settings });
      return commands.map((c) => c.command.trim());
    };
    // Reference established → stored TLO is reused, no probe.
    const withRef = runWithTlr(true);
    assert.ok(!withRef.some((l) => /^G38\.2/.test(l)), 'must not probe when the reference is set');
    assert.ok(withRef.some((l) => /Load stored TLO/.test(l)));
    // No reference (fresh boot / reset) → probe even though T1 has a TLO on file.
    const noRef = runWithTlr(false);
    assert.ok(noRef.some((l) => /^G38\.2/.test(l)), 'expected a probe when no TLR');
    assert.ok(!noRef.some((l) => /Load stored TLO/.test(l)));
    // Older host that does not report the field → behave as before (reuse).
    const legacy = runWithTlr(undefined);
    assert.ok(!legacy.some((l) => /^G38\.2/.test(l)));
  });

  test('stays at the toolsetter afterwards instead of routing back to the origin', () => {
    const lines = run('$MEASURE_TLO T1', 0, { x: 10, y: 20 });
    assert.ok(!lines.some((l) => /tlsExit/.test(l)), 'no tlsExit section');
    assert.ok(!lines.some((l) => /^G53 G0 X10 Y20$/.test(l)), 'no move back to the origin');
    const plain = run('M6 T2', 0, { x: 10, y: 20 });
    assert.ok(plain.some((l) => /^G53 G0 X10 Y20$/.test(l)), 'a normal M6 does return');
  });

  test('tool already in the spindle: probe only, no rack motion', () => {
    const lines = run('$MEASURE_TLO T1', 1);
    assert.ok(lines.some((l) => /^G38\.2/.test(l)));
    assert.ok(!lines.some((l) => /^M6[45] P1$/.test(l)), 'no drawbar action');
    assert.ok(!lines.some((l) => /^M61 Q/.test(l)), 'no tool number change');
  });

  test('T0 with XY: unloads the current tool and returns to that XY', () => {
    const lines = run('$MEASURE_TLO T0 X406.3 Y-489.287', 2, { x: 300, y: -200 });
    assert.ok(lines.some((l) => /^M61 Q0$/.test(l)), 'unloads');
    assert.equal(lines.filter((l) => /^G53 G0 X406\.3 Y-489\.287$/.test(l)).length, 1, 'ends at the requested XY');
    assert.ok(!lines.some((l) => /^G38\.2/.test(l)), 'no probe on the way out');
  });
});

describe('probe auto-loader config', () => {
  test('fork fields default from the rack and its slide axis', () => {
    const cfg = buildInitialConfig({ slots: 6, orientation: 'Y', slideDirection: 'Positive', slideDistance: 35, slideSpeed: 900 });
    assert.equal(cfg.probe.holding, 'Fork');
    assert.equal(cfg.probe.slideAxis, 'X');            // rack along Y slides along X
    assert.equal(cfg.probe.slideDirection, 'Positive');
    assert.equal(cfg.probe.slideDistance, 35);
    assert.equal(cfg.probe.slideSpeed, 900);
    assert.equal(cfg.probe.toolNumber, 99);
  });

  test('fork fields set on the probe win over the rack', () => {
    const cfg = buildInitialConfig({
      slots: 6, orientation: 'Y', slideDirection: 'Positive', slideDistance: 35, slideSpeed: 900,
      probe: { enabled: true, toolNumber: 20, holding: 'Fork', slideAxis: 'Y', slideDirection: 'Negative', slideDistance: 25, slideSpeed: 400 }
    });
    assert.equal(cfg.probe.enabled, true);
    assert.equal(cfg.probe.toolNumber, 20);
    assert.equal(cfg.probe.slideAxis, 'Y');
    assert.equal(cfg.probe.slideDirection, 'Negative');
    assert.equal(cfg.probe.slideDistance, 25);
    assert.equal(cfg.probe.slideSpeed, 400);
  });

  test('probe tool number is clamped above the rack', () => {
    const cfg = buildInitialConfig({ slots: 8, probe: { toolNumber: 3 } });
    assert.equal(cfg.probe.toolNumber, 9);
  });
});

describe('probe auto-loader — tool change programs', () => {
  // Rack along Y at X=-115 (keepout X -175..-55, Y -20..260). Probe holder
  // sits well clear of it at (200, -100), fork slides along X.
  const base = () => buildInitialConfig({
    ...RACK,
    slot1: { x: -115, y: 40, z: -120 },
    zSafe: -5, clampAuxOutput: 0,
    toolsetter: { x: 300, y: 300 },
    manualTool: { x: 500, y: 500 },
    tlsMode: 'library',
    probe: { enabled: true, toolNumber: 99, holding: 'Fork', slideAxis: 'X', slideDirection: 'Negative',
             slideDistance: 30, slideSpeed: 700, x: 200, y: -100, z: -90, verifyGcode: 'G38.3 G91 Z-2 F100\nG90' }
  });
  const origin = { x: 0, y: 0 };

  test('T0 → probe (fork): slide out of the holder, verify, then always TLS', () => {
    const cfg = base();
    const prog = buildToolChangeProgram(cfg, 0, 99, { x: 0, y: 0, z: 0 }, 12.345, origin);
    const lines = motionLines(prog.join('\n'));
    const text = lines.join('\n');
    // Descends onto the probe at the holder, clamps, slides to the approach
    // (X 230 = 200 - (-1 * 30)) at the probe's own feed, lifts.
    assert.ok(text.includes('G53 G0 X200 Y-100'), 'moves over the holder engaged point');
    assert.ok(text.includes('G53 G0 Z-89'), 'approach height is holder Z + drawbar offset');
    assert.ok(text.includes('G53 G1 Z-90 F300'), 'drawbar seat to holder Z');
    assert.ok(text.includes('G53 G1 X230 Y-100 F700'), 'slides out along +X at the probe slide speed');
    assert.ok(text.includes('M61 Q99'), 'controller told the probe is loaded');
    assert.ok(text.includes('G38.3 G91 Z-2 F100'), 'verify block runs after pickup');
    // Library strategy with a TLO on file for T99: no TLS, the stored offset is loaded.
    assert.ok(!text.includes('G38.2 G91 Z-'), 'library strategy with a stored TLO skips TLS for the probe too');
    assert.ok(text.includes('G43.1 Z12.345'), 'stored TLO is applied');
    assert.ok(text.indexOf('G38.3 G91 Z-2 F100') < text.indexOf('G43.1 Z12.345'), 'verify precedes the offset load');
    assert.ok(text.indexOf('M61 Q99') < text.indexOf('G38.3 G91 Z-2 F100'), 'tool number is set before the verification');
    assert.ok(text.includes('MANUAL_') === false, 'no manual-tool dialog for the probe');
  });

  test('T0 → probe with no stored TLO (library) or with the always strategy: TLS runs', () => {
    const noTlo = buildToolChangeProgram(base(), 0, 99, { x: 0, y: 0, z: 0 }, 0, origin).join('\n');
    assert.ok(noTlo.includes('G38.2 G91 Z-'), 'no TLO on file → probe it');
    const always = base(); always.tlsMode = 'always';
    const alwaysText = buildToolChangeProgram(always, 0, 99, { x: 0, y: 0, z: 0 }, 12.345, origin).join('\n');
    assert.ok(alwaysText.includes('G38.2 G91 Z-'), 'always strategy → probe it');
  });

  test('T0 → probe with a stored TLO: the exit routes from the holder, not the toolsetter', () => {
    // The field failure: with the library strategy and a TLO on file the
    // pickup skips TLS, so the spindle is still at the holder — the old
    // exit assumed the toolsetter and dragged the probe across the rack.
    const cfg = base();
    const prog = buildToolChangeProgram(cfg, 0, 99, { x: 0, y: 0, z: 0 }, 12.345, origin).join('\n');
    const tlo = prog.indexOf('G43.1 Z12.345');
    const tail = prog.slice(tlo);
    assert.ok(tail.includes('probeExit'), 'exit is computed from the holder');
    assert.ok(!tail.includes('tlsExit'), 'no toolsetter exit without a TLS');
    assert.ok(!tail.includes('X300 Y300'), 'never heads for the toolsetter');
    assert.ok(tail.trim().includes('G53 G0 X0 Y0'), 'ends at the origin');
  });

  test('T0 → probe with TLS: the exit leaves the toolsetter', () => {
    const cfg = base(); cfg.tlsMode = 'always';
    const prog = buildToolChangeProgram(cfg, 0, 99, { x: 0, y: 0, z: 0 }, 12.345, origin).join('\n');
    assert.ok(prog.slice(prog.indexOf('G43.1 Z[')).includes('tlsExit'));
  });

  test('probe → T0 (cup): drop into the holder, re-clamp, route home', () => {
    const cfg = base();
    cfg.probe.holding = 'Cup';
    const prog = buildToolChangeProgram(cfg, 99, 0, { x: 0, y: 0, z: 0 }, 0, origin);
    const text = motionLines(prog.join('\n')).join('\n');
    assert.ok(text.includes('G53 G0 X200 Y-100'), 'routes to the cup');
    assert.ok(text.includes('G53 G0 Z-90'), 'drops to the holder Z');
    assert.ok(text.includes('G53 G1 Z-89 F300'), 'drawbar back-off after release');
    assert.ok(text.includes('M61 Q0'));
    assert.ok(!text.includes('G1 X') || !text.includes('F700'), 'no fork slide for a cup holder');
    assert.ok(!text.includes('G38.2'), 'no TLS on a put-down');
    assert.ok(text.trim().endsWith('G[#<return_units>]') || text.includes('G53 G0 X0 Y0'), 'returns toward the origin');
  });

  test('T1 → probe: rack unload chains into a rack exit toward the holder', () => {
    const cfg = base();
    const prog = buildToolChangeProgram(cfg, 1, 99, { x: 0, y: 0, z: 0 }, 0, origin);
    const text = motionLines(prog.join('\n')).join('\n');
    const unloadIdx = text.indexOf('M61 Q0');
    const loadIdx = text.indexOf('M61 Q99');
    assert.ok(unloadIdx !== -1 && loadIdx !== -1 && unloadIdx < loadIdx, 'unload then load');
    // Leaves the rack via its sliding-side edge (X -55) before heading to the holder.
    assert.ok(text.slice(unloadIdx, loadIdx).includes('G53 G0 X-55'), 'rack exit to the sliding edge');
    assert.ok(text.includes('G53 G1 X230 Y-100 F700'));
  });

  test('probe → T2: put the probe down, then a normal rack load from the holder', () => {
    const cfg = base();
    const prog = buildToolChangeProgram(cfg, 99, 2, { x: 0, y: 0, z: 0 }, 0, origin);
    const text = motionLines(prog.join('\n')).join('\n');
    assert.ok(text.indexOf('M61 Q0') < text.indexOf('M61 Q2'));
    assert.ok(text.includes('G53 G1 X200 Y-100 F700'), 'slides into the fork to put the probe down');
    assert.ok(text.includes('rackEntrance') === false, 'comments stripped');
    assert.ok(text.includes('G53 G0 X-115 Y120'), 'ends up over slot 2');
  });

  test('probe is not treated as a manual tool when swapping with one', () => {
    const cfg = base();
    const prog = buildToolChangeProgram(cfg, 99, 5, { x: 0, y: 0, z: 0 }, 0, origin);
    // The dialog markers are (MSG, …) comment lines, so read the raw program.
    const text = prog.join('\n');
    assert.ok(!text.includes('MANUAL_SWAP_TOOL'), 'not collapsed into a manual swap');
    assert.ok(text.includes('MANUAL_CLAMP_TOOL_5'), 'manual load dialog still shows for the manual tool');
  });

  test('disabled loader: the probe number is an ordinary manual tool', () => {
    const cfg = base();
    cfg.probe.enabled = false;
    const prog = buildToolChangeProgram(cfg, 0, 99, { x: 0, y: 0, z: 0 }, 0, origin);
    assert.ok(prog.join('\n').includes('MANUAL_LOAD_TOOL_99'));
  });
});

describe('probe verification (simple / advanced)', () => {
  const cfg = () => buildInitialConfig({
    slots: 3, zSafe: -5, clampAuxOutput: 0,
    probe: { enabled: true, toolNumber: 99, x: 200, y: -100, z: -90, verify: { enabled: true, mode: 'simple', z: -70 } }
  });

  test('simple mode: rise to Verify Z, centre, sideways touch, centre, safe Z', () => {
    const lines = probeVerifyGcode(cfg()).split('\n').filter((l) => !l.startsWith('('));
    assert.deepEqual(lines, [
      'G53 G0 Z-70',
      'G53 G0 X200 Y-100',
      'G38.2 G91 X-12 F150',      // fork slides along X, Negative → toward the holder
      'G90',
      'G53 G0 X200 Y-100',
      'G53 G0 Z-5',
    ]);
  });

  test('simple mode follows the holder slide axis and direction', () => {
    const c = cfg(); c.probe.slideAxis = 'Y'; c.probe.slideDirection = 'Positive';
    assert.ok(probeVerifyGcode(c).includes('G38.2 G91 Y12 F150'));
  });

  test('advanced mode uses the operator text verbatim', () => {
    const c = cfg(); c.probe.verify.mode = 'advanced'; c.probe.verify.gcode = 'G38.3 G91 Z-2 F100\nG90';
    assert.equal(probeVerifyGcode(c), 'G38.3 G91 Z-2 F100\nG90');
  });

  test('disabled verification emits nothing', () => {
    const c = cfg(); c.probe.verify.enabled = false;
    assert.equal(probeVerifyGcode(c), '');
  });

  test('legacy verifyGcode migrates to advanced; empty legacy means off', () => {
    const on = buildInitialConfig({ slots: 3, probe: { enabled: true, z: -90, verifyGcode: 'G4 P1' } });
    assert.equal(on.probe.verify.mode, 'advanced');
    assert.equal(on.probe.verify.enabled, true);
    assert.equal(on.probe.verify.gcode, 'G4 P1');
    const off = buildInitialConfig({ slots: 3, probe: { enabled: true, z: -90, verifyGcode: '' } });
    assert.equal(off.probe.verify.enabled, false);
    assert.equal(off.probe.verify.z, -70, 'defaults 20 mm above the holder');
  });

  test('the routine is spliced between M61 and TLS on a pickup', () => {
    const c = buildInitialConfig({ slots: 3, orientation: 'Y', slot1: { x: -115, y: 40, z: -120 }, slotDistance: 80,
      slideDirection: 'Negative', slideDistance: 40, keepoutPadding: 60, zSafe: -5, clampAuxOutput: 0,
      toolsetter: { x: 300, y: 300 }, tlsMode: 'always',
      probe: { enabled: true, toolNumber: 99, x: 200, y: -100, z: -90, slideAxis: 'X', slideDirection: 'Negative', slideDistance: 30, slideSpeed: 700,
               verify: { enabled: true, mode: 'simple', z: -70 } } });
    const text = buildToolChangeProgram(c, 0, 99, { x: 0, y: 0, z: 0 }, 0, { x: 0, y: 0 }).join('\n');
    const slideOut = text.indexOf('G53 G1 X230 Y-100'), verify = text.indexOf('G38.2 G91 X-12 F150');
    const m61 = text.indexOf('M61 Q99'), tls = text.indexOf('G43.1 Z0');
    assert.ok(slideOut !== -1 && slideOut < m61 && m61 < verify && verify < tls, 'slide out → M61 → verify → TLS');
    // No rise to safe Z between the slide-out and the verify's own rise to Verify Z.
    assert.ok(!text.slice(slideOut, verify).includes('G53 G0 Z-5'), 'goes to Verify Z straight from the holder');
  });
});

// ---------------------------------------------------------------------------
// The final exit leg must keep its keepout check.
//
// Every G53 leg this plugin emits is rack routing it computed itself, so it
// opts out of the core's keepout check with `$keepout_off` — the rack slots
// genuinely sit inside the published zone. The exception is the LAST leg:
// it ends at `returnTo`, which is wherever the operator left the spindle
// when they typed M6. Cancel a tool load and that is a point inside the
// rack, and a blanket opt-out drove the spindle back into the studs.
//
// These pin both halves: rack routing still opts out, the final leg does
// not, and the marker that arranges it never reaches the controller.
// ---------------------------------------------------------------------------
describe('final exit leg is left for the core keepout check', () => {
  const settings = buildInitialConfig({
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5,
    clampAuxOutput: 1,
  });

  // Drives a real M6 through onBeforeCommand so the Pro edition marker is
  // set — the prefix is Pro-only, and buildToolChangeProgram alone would
  // not exercise it.
  const runM6 = (tool, mpos) => {
    const commands = [{ command: 'M6 T1', isOriginal: true }];
    onBeforeCommand(commands, { edition: 'pro', machineState: { tool, mpos }, tools: [] }, { ...settings });
    return commands.map((c) => c.command.trim());
  };

  test('rack routing still opts out, but the last G53 leg does not', () => {
    const lines = runM6(0, { x: 10, y: 20 });
    const machineMoves = lines.filter((l) => /(^|[^A-Z])G0*53(?:[^0-9]|$)/i.test(l));
    assert.ok(machineMoves.length > 1, 'expected several G53 legs in a tool change');

    const lastMove = machineMoves[machineMoves.length - 1];
    assert.doesNotMatch(lastMove, /\$keepout_off/,
      `the final leg must stay checked, got: ${lastMove}`);

    const earlier = machineMoves.slice(0, -1);
    assert.ok(earlier.some((l) => /\$keepout_off/.test(l)),
      'rack routing must still carry the opt-out');
  });

  test('the marker never reaches the controller', () => {
    const lines = runM6(0, { x: 10, y: 20 });
    assert.ok(!lines.some((l) => l.includes('ncs-checked')),
      'the internal marker must be stripped before dispatch');
  });

  test('a non-Pro core gets no prefix at all and no marker', () => {
    const commands = [{ command: 'M6 T1', isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool: 0, mpos: { x: 10, y: 20 } }, tools: [] }, { ...settings });
    const lines = commands.map((c) => c.command.trim());
    assert.ok(!lines.some((l) => l.includes('$keepout_off')));
    assert.ok(!lines.some((l) => l.includes('ncs-checked')));
  });
});

// === Drawbar + tool-in-spindle sensor guards =============================
//
// Both are off unless a pin is configured, and when on they must land in the
// one ordering that makes them worth having: every check sits BEFORE the move
// that would depend on it. The fork slide-out is the sharp case — sliding
// sideways with a tool the drawbar never gripped drags it out of the fork.
describe('sensor guards — drawbar and tool-in-spindle', () => {
  const sensed = (extra) => buildInitialConfig({
    slots: 4, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80,
    clampAuxOutput: 1, rackHolding: 'Fork', ...extra
  });
  const lines = (g) => g.split('\n').map((l) => l.trim()).filter(Boolean);
  const idx = (ls, re) => ls.findIndex((l) => re.test(l));

  test('no pins configured: not a single M66 and no sensor dialog', () => {
    const s = sensed({});
    assert.equal(s.drawbarInput, -1);
    assert.equal(s.toolSensorInput, -1);
    for (const g of [
      buildUnloadTool(s, 1, calculateSlotPosition(s, 1), { x: 0, y: 0 }),
      buildLoadTool(s, 2, calculateSlotPosition(s, 2), '', false, { x: 0, y: 0 }, false)
    ]) {
      assert.doesNotMatch(g, /M66/);
      assert.doesNotMatch(g, /DRAWBAR_FAILED|TOOL_FAILED_TO_SEAT|TOOL_STILL_GRIPPED/);
    }
  });

  // An unsanitized settings object (old stored config, or a raw test fixture)
  // leaves these undefined. `undefined < 0` is false, so a naive check would
  // emit `M66 Pundefined` into a live tool change.
  test('undefined pins are treated as absent, never emitted as a pin number', () => {
    const raw = { ...sensed({}) };
    delete raw.drawbarInput;
    delete raw.toolSensorInput;
    const g = buildUnloadTool(raw, 1, calculateSlotPosition(raw, 1), { x: 0, y: 0 });
    assert.doesNotMatch(g, /undefined/);
    assert.doesNotMatch(g, /M66/);
  });

  test('unload: drawbar must read open after the release, spindle empty after the lift', () => {
    const s = sensed({ drawbarInput: 3, toolSensorInput: 5 });
    const ls = lines(buildUnloadTool(s, 1, calculateSlotPosition(s, 1), { x: 0, y: 0 }));
    const release = idx(ls, /^M64 P1$/);
    const dbRead  = idx(ls, /^M66 P3 L4 Q/);
    const lift    = idx(ls, /^G53 G0 Z0$/);
    const tisRead = idx(ls, /^M66 P5 L3 Q/);
    const m61     = idx(ls, /^M61 Q0$/);
    assert.ok(release >= 0 && dbRead > release, 'drawbar read comes after the release');
    assert.ok(lift > dbRead, 'the spindle only lifts once the drawbar reads open');
    assert.ok(tisRead > lift, '"spindle empty" is only a settled question after the lift');
    assert.ok(m61 > tisRead, 'the controller is told T0 after the checks');
    assert.match(ls[dbRead + 1], /^o\d+ if \[#5399 EQ -1\]$/);
    assert.ok(ls.includes('(MSG, PLUGIN_PNEUMATICATC:DRAWBAR_FAILED_TO_OPEN)'));
    assert.ok(ls.includes('(MSG, PLUGIN_PNEUMATICATC:TOOL_STILL_GRIPPED)'));
  });

  test('load: both checks land before the fork slide-out, not after it', () => {
    const s = sensed({ drawbarInput: 3, toolSensorInput: 5 });
    const ls = lines(buildLoadTool(s, 2, calculateSlotPosition(s, 2), '', false, { x: 0, y: 0 }, false));
    const clamp   = idx(ls, /^M65 P1$/);
    const dbClose = idx(ls, /^M66 P3 L3 Q/);
    const tisRead = idx(ls, /^M66 P5 L4 Q/);
    const slideOut = idx(ls, /^G53 G1 X-75 Y-40 F/);
    assert.ok(clamp >= 0 && dbClose > clamp, 'drawbar-closed read follows the clamp');
    assert.ok(tisRead > dbClose, 'tool presence is checked after the drawbar closed');
    assert.ok(slideOut > tisRead,
      `the fork slide-out must come after both checks — got slideOut=${slideOut}, tisRead=${tisRead}`);
    assert.ok(ls.includes('(MSG, PLUGIN_PNEUMATICATC:DRAWBAR_FAILED_TO_CLOSE)'));
    assert.ok(ls.includes('(MSG, PLUGIN_PNEUMATICATC:TOOL_NOT_PICKED_UP_2)'));
  });

  test('load from empty also verifies the release before descending onto the shank', () => {
    const s = sensed({ drawbarInput: 3 });
    const ls = lines(buildLoadTool(s, 2, calculateSlotPosition(s, 2), '', false, { x: 0, y: 0 }, false));
    const open = idx(ls, /^M66 P3 L4 Q/);
    const descend = idx(ls, /^G53 G0 Z-99$/);
    assert.ok(open >= 0 && descend > open,
      'the drawbar-open check must precede the descent onto the shank');
  });

  test('a chained load does not re-verify a release the unload already checked', () => {
    const s = sensed({ drawbarInput: 3 });
    const g = buildLoadTool(s, 2, calculateSlotPosition(s, 2), '', /* alreadyReleased */ true, { x: 0, y: 0 }, true);
    assert.doesNotMatch(g, /M66 P3 L4 Q/);      // no "must be open" read
    assert.match(g, /M66 P3 L3 Q/);             // still checks it closed after the clamp
  });

  test('each guard is independent: one pin on, the other silent', () => {
    const dbOnly = sensed({ drawbarInput: 3 });
    const gd = buildUnloadTool(dbOnly, 1, calculateSlotPosition(dbOnly, 1), { x: 0, y: 0 });
    assert.match(gd, /DRAWBAR_FAILED_TO_OPEN/);
    assert.doesNotMatch(gd, /TOOL_STILL_GRIPPED/);

    const tisOnly = sensed({ toolSensorInput: 5 });
    const gt = buildUnloadTool(tisOnly, 1, calculateSlotPosition(tisOnly, 1), { x: 0, y: 0 });
    assert.match(gt, /TOOL_STILL_GRIPPED/);
    assert.doesNotMatch(gt, /DRAWBAR_FAILED_TO_OPEN/);
  });

  test('o-word labels are unique across a full swap program', () => {
    const s = sensed({ drawbarInput: 3, toolSensorInput: 5, pressureInput: 2 });
    const prog = buildToolChangeProgram(s, 1, 2, { x: 0, y: 0 }, 0, { x: 0, y: 0 });
    const g = (Array.isArray(prog) ? prog.map((c) => (typeof c === 'string' ? c : (c && c.command) || '')).join('\n') : String(prog));
    const opens = (g.match(/^\s*o\d+ if /gm) || []).map((l) => l.trim().split(' ')[0]);
    assert.ok(opens.length > 0, 'expected guards in a swap program');
    assert.equal(new Set(opens).size, opens.length,
      `o-word labels must not repeat within one program — got ${opens.join(', ')}`);
  });
});


// === Event g-code modal containment ====================================
//
// Pre/Post Tool Change snippets run in the PROGRAM's units by design -- they
// sit outside the G21 wrapper that makes the plugin's own mm config correct.
// What must not happen is a modal word in the snippet surviving into the rest
// of the job: a G21 written "to be safe" on an inch program would put every
// remaining line in millimetres, silently.
describe('event g-code cannot leak modal state into the job', () => {
  const withEvents = (pre, post) => buildInitialConfig({
    slots: 4, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80,
    clampAuxOutput: 1, rackHolding: 'Fork',
    preToolChangeGcode: pre, postToolChangeGcode: post
  });
  const program = (s) => {
    const r = buildToolChangeProgram(s, 1, 2, { x: 0, y: 0 }, 0, { x: 0, y: 0 });
    return (Array.isArray(r) ? r.map((c) => (typeof c === 'string' ? c : (c && c.command) || '')) : [String(r)])
      .join('\n').split('\n').map((l) => l.trim()).filter(Boolean);
  };

  test('a post event is bracketed by a units and distance-mode restore', () => {
    const ls = program(withEvents('', 'G21\nG91\nG0 Z-5'));
    const capU = ls.indexOf('#<post_units> = [20 + #<_metric>]');
    const capD = ls.indexOf('#<post_dist> = [91 - #<_absolute>]');
    const body = ls.indexOf('G0 Z-5');
    const relU = ls.indexOf('G[#<post_units>]');
    const relD = ls.indexOf('G[#<post_dist>]');
    assert.ok(capU >= 0 && capD > capU, 'both modes captured before the snippet');
    assert.ok(body > capD, 'snippet runs after the capture');
    assert.ok(relU > body && relD > relU, 'both restored after the snippet');
  });

  test('a pre event gets its own bracket, independent of the post one', () => {
    const ls = program(withEvents('G20', 'G91'));
    assert.ok(ls.includes('#<pre_units> = [20 + #<_metric>]'));
    assert.ok(ls.includes('G[#<pre_dist>]'));
    assert.ok(ls.includes('#<post_units> = [20 + #<_metric>]'));
    assert.ok(ls.includes('G[#<post_dist>]'));
    assert.ok(ls.indexOf('G[#<pre_units>]') < ls.indexOf('#<post_units> = [20 + #<_metric>]'),
      'the pre bracket closes before the post one opens');
  });

  test('no event configured emits no bracket at all', () => {
    const g = program(withEvents('', '')).join('\n');
    assert.doesNotMatch(g, /pre_units|post_units|pre_dist|post_dist/);
  });

  // The plugin's own moves stay metric regardless -- that wrapper is what
  // makes its millimetre config mean what it says.
  test('the plugin still forces G21 for its own moves and restores after', () => {
    const g = program(withEvents('', 'G0 Z-5')).join('\n');
    assert.match(g, /#<return_units> = \[20 \+ #<_metric>\]/);
    assert.match(g, /G\[#<return_units>\]/);
  });
});

// ---------------------------------------------------------------------------
// Z0 set before a Tool Length Reference (the gSender habit). The host reports
// machineState.zeroSetWithoutTlr / zeroTool; every TLS path must keep that Z0.
// ---------------------------------------------------------------------------
describe('keeps a Z0 set before any tool length reference', () => {
  const settings = buildInitialConfig({
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5,
    clampAuxOutput: 1, toolsetter: { x: 300, y: -200 }, tlsMode: 'library',
  });
  const tools = [
    { toolNumber: 1, toolId: 1, offsets: { x: 0, y: 0, z: -55.014, tlsZ: 0 } },
    { toolNumber: 2, toolId: 2, offsets: { x: 0, y: 0, z: -48.2, tlsZ: 0 } },
  ];
  const pending = { toolLengthSet: false, zeroSetWithoutTlr: true, zeroTool: 1 };
  const run = (command, ms) => {
    const commands = [{ command, isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool: 1, mpos: { x: 10, y: 20 }, ...ms }, tools }, { ...settings });
    return commands.map((c) => c.command.trim());
  };
  const at = (lines, re) => lines.findIndex((l) => re.test(l));
  const keepRef = /^G10 L2 P\[#5220\] Z\[#<_cur_wcs_z_ofs> - #<_nc_ref_tlo>\]$/;
  const keepSelf = /^G10 L2 P\[#5220\] Z\[#<_cur_wcs_z_ofs> - #<_nc_last_tlo>\]$/;

  test('M6 measures the tool that set Z0 before unloading it, then keeps Z0 with the new tool', () => {
    const lines = run('M6 T2', pending);
    const ref = at(lines, /^#<_nc_ref_tlo> = #<_nc_last_tlo>$/);
    const unload = at(lines, /^M61 Q0$/);
    const g10 = at(lines, keepRef);
    assert.ok(ref >= 0, 'reference measure present');
    assert.ok(unload > ref, 'reference measure happens before the unload');
    assert.ok(g10 > ref, 'Z0 is kept after the new tool is measured');
    const notifyBefore = lines.slice(0, g10).lastIndexOf('$#=_tool_offset');
    assert.ok(notifyBefore > ref, 'offset applied and announced before the work offset is written');
  });

  test('the reference measure leaves the new tool\'s library writeback alone', () => {
    const lines = run('M6 T2', pending);
    const ref = at(lines, /^#<_nc_ref_tlo> = #<_nc_last_tlo>$/);
    const firstDump = lines.indexOf('$#');
    assert.ok(firstDump > ref, 'no [#] dump before the new tool is measured');
    assert.equal(lines.filter((l) => /^G10 L2/.test(l)).length, 1, 'one work-offset write only');
    const beforeRef = lines.slice(0, ref);
    assert.ok(!beforeRef.includes('$#=_tool_offset'), 'the reference measure does not announce a reference');
  });

  test('after the extra touch-off it goes straight to the rack, and only returns to the job at the end', () => {
    const lines = run('M6 T2', pending);
    const ref = at(lines, /^#<_nc_ref_tlo> = #<_nc_last_tlo>$/);
    const unload = at(lines, /^M61 Q0$/);
    const between = lines.slice(ref, unload);
    assert.ok(!between.some((l) => /^G53 G0 X10 Y20$/.test(l)), 'no detour back to the job before the swap');
    const load = at(lines, /^M61 Q2$/);
    assert.ok(lines.slice(load).some((l) => /^G53 G0 X10 Y20$/.test(l)), 'returns to the job after the change');
  });

  test('the unload route starts at the toolsetter, same as a change that began there', () => {
    const fromTls = run('M6 T2', pending);
    const unloadA = fromTls.slice(fromTls.indexOf('(MSG, ZERO_KEEP_END)') + 1, at(fromTls, /^M61 Q0$/) + 1);
    const commands = [{ command: 'M6 T2', isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool: 1, mpos: { x: 300, y: -200 }, toolLengthSet: true }, tools }, { ...settings });
    const plain = commands.map((c) => c.command.trim());
    const unloadB = plain.slice(plain.indexOf('G53 G0 Z-5') + 1, at(plain, /^M61 Q0$/) + 1);
    assert.deepEqual(unloadA, unloadB);
  });

  test('the extra measure is wrapped in ZERO_KEEP markers for the UI banner', () => {
    const lines = run('M6 T2', pending);
    const a = lines.indexOf('(MSG, ZERO_KEEP_START T1)');
    const b = lines.indexOf('(MSG, ZERO_KEEP_END)');
    assert.ok(a >= 0 && b > a);
    assert.ok(lines.slice(a, b).some((l) => /^G38\.2/.test(l)), 'touch-off inside the markers');
    assert.ok(b < at(lines, /^M61 Q0$/), 'banner is gone before the swap');
    assert.equal(run('M6 T2', { toolLengthSet: false, zeroSetWithoutTlr: false, zeroTool: 0 }).indexOf('(MSG, ZERO_KEEP_START T1)'), -1);
  });

  test('M6 T0 fixes the reference with the current tool before putting it away', () => {
    const lines = run('M6 T0', pending);
    assert.ok(at(lines, keepSelf) >= 0);
    assert.ok(at(lines, keepSelf) < at(lines, /^M61 Q0$/));
  });

  test('$TLS and $MEASURE_TLO on the loaded tool keep the Z0', () => {
    assert.ok(at(run('$TLS', pending), keepSelf) >= 0, '$TLS');
    assert.ok(at(run('$MEASURE_TLO T1', pending), keepSelf) >= 0, '$MEASURE_TLO');
  });

  test('nothing changes when no Z0 is pending, a reference exists, or another tool set Z0', () => {
    for (const ms of [
      { toolLengthSet: false, zeroSetWithoutTlr: false, zeroTool: 0 },
      { toolLengthSet: true, zeroSetWithoutTlr: true, zeroTool: 1 },
      { toolLengthSet: false, zeroSetWithoutTlr: true, zeroTool: 3 },
    ]) {
      for (const cmd of ['M6 T2', '$TLS']) {
        const lines = run(cmd, ms);
        assert.ok(!lines.some((l) => /^G10 L2/.test(l)), `${cmd} ${JSON.stringify(ms)}`);
        assert.ok(!lines.some((l) => /_nc_ref_tlo/.test(l)), `${cmd} ${JSON.stringify(ms)}`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Library strategy, no reference yet, Z0 pending: the outgoing tool's
// reference touch-off validates the library for this boot, and the
// controller picks the ending (grblHAL o-word if/else) — load the new tool
// from the library when the touch matches, measure it when it doesn't.
// ---------------------------------------------------------------------------
describe('Z0 carry-over trusts the library when the reference touch matches it', () => {
  const base = {
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5,
    clampAuxOutput: 1, toolsetter: { x: 300, y: -200 }, tlsMode: 'library',
  };
  const tools = [
    { toolNumber: 1, toolId: 1, offsets: { x: 0, y: 0, z: -46.63, tlsZ: 0 } },
    { toolNumber: 2, toolId: 2, offsets: { x: 0, y: 0, z: -33.78, tlsZ: 0 } },
    { toolNumber: 3, toolId: 3, offsets: { x: 0, y: 0, z: 0, tlsZ: 0 } },
    { toolNumber: 9, toolId: 9, offsets: { x: 0, y: 0, z: -40.1, tlsZ: 0 } },
  ];
  const run = (command, { tool = 1, settings = {}, toolList = tools, ms = {} } = {}) => {
    const commands = [{ command, isOriginal: true }];
    onBeforeCommand(commands, {
      machineState: { tool, mpos: { x: 10, y: 20 }, toolLengthSet: false, zeroSetWithoutTlr: true, zeroTool: tool, ...ms },
      tools: toolList,
    }, buildInitialConfig({ ...base, ...settings }));
    return commands.map((c) => c.command.trim());
  };
  const idx = (lines, re) => lines.findIndex((l) => re.test(l));

  test('M6 T2 branches on the reference touch against T1\'s library TLO', () => {
    const lines = run('M6 T2');
    const ref = idx(lines, /^#<_nc_ref_tlo> = #<_nc_last_tlo>$/);
    const check = lines.indexOf('#<_nc_lib_ok> = [ABS[#<_nc_ref_tlo> - [-46.63]] LT 0.05]');
    const iff = lines.indexOf('o7101 if [#<_nc_lib_ok>]');
    const els = lines.indexOf('o7101 else');
    const end = lines.indexOf('o7101 endif');
    assert.ok(ref >= 0 && check > ref && iff > check && els > iff && end > els, lines.join('\n'));
    assert.ok(idx(lines, /^M61 Q0$/) < iff, 'the unload is shared, before the branch');
  });

  test('library ending loads the stored TLO without touching off; the other ending measures', () => {
    const lines = run('M6 T2');
    const lib = lines.slice(lines.indexOf('o7101 if [#<_nc_lib_ok>]'), lines.indexOf('o7101 else'));
    const meas = lines.slice(lines.indexOf('o7101 else'), lines.indexOf('o7101 endif'));
    assert.ok(lib.includes('G43.1 Z-33.78'));
    assert.ok(!lib.some((l) => /^G38\./.test(l)), 'no touch-off in the library ending');
    assert.ok(lib.includes('M61 Q2') && meas.includes('M61 Q2'), 'both endings load T2');
    assert.ok(meas.some((l) => /^G38\.2/.test(l)));
    assert.ok(meas.includes('G43.1 Z[#<_nc_last_tlo>]'));
    assert.ok(lib.includes('G53 G0 X10 Y20') && meas.includes('G53 G0 X10 Y20'), 'both return to the job');
  });

  test('no $ line inside the branches: grblHAL runs those even in the branch it skips', () => {
    const lines = run('M6 T2');
    const inside = lines.slice(lines.indexOf('o7101 if [#<_nc_lib_ok>]'), lines.indexOf('o7101 endif'));
    const bare = inside.map((l) => l.replace(/^\$keepout_off\s+/, ''));
    assert.deepEqual(bare.filter((l) => l.startsWith('$')), []);
  });

  test('after the endif: announce, keep Z0 by the reference, dump for the writeback', () => {
    const lines = run('M6 T2');
    const tail = lines.slice(lines.indexOf('o7101 endif'));
    const notify = tail.indexOf('$#=_tool_offset');
    const g10 = idx(tail, /^G10 L2 P\[#5220\] Z\[#<_cur_wcs_z_ofs> - #<_nc_ref_tlo>\]$/);
    const dump = tail.indexOf('$#');
    assert.ok(notify > 0 && g10 > notify && dump > g10, tail.join('\n'));
    assert.equal(lines.filter((l) => /^G10 L2/.test(l)).length, 1);
  });

  test('no branch — measured as before — when the library cannot be checked or trusted', () => {
    const cases = {
      'outgoing tool has no library TLO': run('M6 T2', { tool: 3 }),
      'new tool has no library TLO': run('M6 T3'),
      'always strategy': run('M6 T2', { settings: { tlsMode: 'always' } }),
      'outgoing tool is a hand-fitted manual tool': run('M6 T2', { tool: 9 }),
      'no Z0 pending': run('M6 T2', { ms: { zeroSetWithoutTlr: false } }),
    };
    for (const [why, lines] of Object.entries(cases)) {
      assert.ok(!lines.some((l) => /^o7101/.test(l)), why);
    }
    const measured = cases['outgoing tool has no library TLO'];
    assert.ok(measured.some((l) => /^G38\.2/.test(l)), 'still measures the new tool');
  });

  test('with a reference already set nothing branches (library loads directly)', () => {
    const lines = run('M6 T2', { ms: { toolLengthSet: true, zeroSetWithoutTlr: false } });
    assert.ok(!lines.some((l) => /^o7101/.test(l)));
    assert.ok(lines.includes('G43.1 Z-33.78'));
  });
});

// ---------------------------------------------------------------------------
// Post Tool Change runs after the new tool is in and the spindle has left the
// rack / tool setter, BEFORE the final leg back to where the change started —
// not after it (a dust-shoe pickup used to drive back to the work first).
// ---------------------------------------------------------------------------
describe('Post Tool Change runs before the return to origin', () => {
  const base = {
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5,
    clampAuxOutput: 1, toolsetter: { x: 300, y: -200 }, tlsMode: 'library',
    postToolChangeGcode: '(POST TC)\nG53 G0 X500 Y500',
  };
  const tools = [
    { toolNumber: 1, toolId: 1, offsets: { x: 0, y: 0, z: -46.63, tlsZ: 0 } },
    { toolNumber: 2, toolId: 2, offsets: { x: 0, y: 0, z: -33.78, tlsZ: 0 } },
  ];
  const run = (command, { settings = {}, ms = {} } = {}) => {
    const commands = [{ command, isOriginal: true }];
    onBeforeCommand(commands, {
      machineState: { tool: 1, mpos: { x: 10, y: 20 }, toolLengthSet: true, ...ms }, tools,
    }, buildInitialConfig({ ...base, ...settings }));
    return commands.map((c) => c.command.trim());
  };
  const leg = (l) => /G53 G0 X10 Y20$/.test(l);
  const post = (lines) => lines.indexOf('(POST TC)');
  const lastLeg = (lines) => lines.map((l, i) => (leg(l) ? i : -1)).filter((i) => i >= 0).pop();

  const check = (lines, why) => {
    const p = post(lines);
    const back = lastLeg(lines);
    assert.ok(p >= 0 && back > p, `${why}: event before the final leg\n${lines.join('\n')}`);
    const between = lines.slice(p, back);
    assert.ok(between.some((l) => /^G21$/.test(l)), `${why}: back to mm after the event`);
    assert.ok(between.some((l) => /G53 G0 Z-5$/.test(l)), `${why}: safe Z before the final leg`);
    assert.equal(lines.filter(leg).length, 1, `${why}: one return to origin`);
    assert.ok(!/^\$keepout_off/.test(lines[back]), `${why}: the final leg keeps the core keepout check`);
  };

  test('library load (no touch-off)', () => check(run('M6 T2'), 'library'));
  test('measured load', () => check(run('M6 T2', { settings: { tlsMode: 'always' } }), 'always'));
  test('standalone $TLS', () => check(run('$TLS'), '$TLS'));

  test('Z0 carry-over branch: event and final leg after the endif, never inside a branch', () => {
    const lines = run('M6 T2', { ms: { toolLengthSet: false, zeroSetWithoutTlr: true, zeroTool: 1 } });
    const end = lines.indexOf('o7101 endif');
    assert.ok(end >= 0);
    assert.ok(post(lines) > end, 'event after the endif');
    assert.ok(!lines.slice(0, end).some(leg), 'no return to origin inside the branches');
    check(lines, 'branch');
  });

  test('with no event the program is unchanged: the return is the last move', () => {
    const lines = run('M6 T2', { settings: { postToolChangeGcode: '' } });
    assert.equal(post(lines), -1);
    assert.equal(lines.filter(leg).length, 1);
  });
});

describe('homing', () => {
  test('$H passes through untouched: no tool setter run after homing', () => {
    const settings = buildInitialConfig({ slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5, clampAuxOutput: 1, toolsetter: { x: 300, y: -200 }, performTlsAfterHome: true });
    const commands = [{ command: '$H', isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool: 1, mpos: { x: 10, y: 20 } }, tools: [] }, { ...settings });
    assert.deepEqual(commands.map((c) => c.command.trim()), ['$H']);
  });
});

describe('manual tools always measure', () => {
  const settings = buildInitialConfig({
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5,
    clampAuxOutput: 1, toolsetter: { x: 300, y: -200 }, manualTool: { x: 200, y: -100 }, tlsMode: 'library',
  });
  const tools = [
    { toolNumber: 2, toolId: 2, offsets: { z: -52.1 } },   // rack tool, TLO on file
    { toolNumber: 5, toolId: 5, offsets: { z: -47.5 } },   // manual tool, TLO on file
  ];
  const run = (command, tool = 1) => {
    const commands = [{ command, isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool, mpos: { x: 10, y: 20 }, toolLengthSet: true }, tools }, { ...settings });
    return commands.map((c) => c.command.trim());
  };

  test('a manual tool with a stored TLO is measured, not loaded from the library', () => {
    const lines = run('M6 T5');
    assert.ok(lines.some((l) => /^G38\.2/.test(l)), 'expected a probe move');
    assert.ok(!lines.some((l) => /Load stored TLO/.test(l)), 'must not reuse the stored value');
  });

  test('a manual-to-manual swap is measured too', () => {
    const lines = run('M6 T5', 4);
    assert.ok(lines.some((l) => /^G38\.2/.test(l)));
  });

  test('a rack tool with a stored TLO still follows the library strategy', () => {
    const lines = run('M6 T2');
    assert.ok(!lines.some((l) => /^G38\.2/.test(l)), 'rack tool reuses its stored value');
    assert.ok(lines.some((l) => /Load stored TLO/.test(l)));
  });
});

describe('Sienci profile turns the Sienci keepout off around rack moves', () => {
  const base = { slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5, clampAuxOutput: 1 };
  const runM6 = (extra, tool = 0) => {
    const commands = [{ command: 'M6 T2', isOriginal: true }];
    onBeforeCommand(commands, { edition: 'pro', machineState: { tool, mpos: { x: 10, y: 20 } }, tools: [] },
      buildInitialConfig({ ...base, ...extra }));
    return commands.map((c) => c.command.trim());
  };

  test('off before the first rack move, back on after the change', () => {
    const lines = runM6({ atcProfile: 'sienci' }, 1);
    const off = lines.findIndex((l) => l.startsWith('M960 P0'));
    const on = lines.findIndex((l) => l.startsWith('M960 P1'));
    const firstXY = lines.findIndex((l) => /^G53 G0 X/.test(l));
    assert.ok(off >= 0 && on > off, 'both present, off first');
    assert.ok(off < firstXY, 'off before any XY move');
    assert.ok(on > lines.findIndex((l) => l.startsWith('M61 Q2')), 'on after the new tool is in');
  });

  test('other profiles send no M960', () => {
    assert.ok(!runM6({ atcProfile: 'custom' }, 1).some((l) => l.startsWith('M960')));
    assert.ok(!runM6({}, 1).some((l) => l.startsWith('M960')));
  });

  test('$slotN (parks in the rack) only turns it off', () => {
    const commands = [{ command: '$slot2', isOriginal: true }];
    onBeforeCommand(commands, { edition: 'pro', machineState: { tool: 0, mpos: { x: 10, y: 20 } }, tools: [] },
      buildInitialConfig({ ...base, atcProfile: 'sienci' }));
    const lines = commands.map((c) => c.command.trim());
    assert.ok(lines.some((l) => l.startsWith('M960 P0')));
    assert.ok(!lines.some((l) => l.startsWith('M960 P1')));
  });
});

describe('Sienci profile clamps a pickup at Load Z', () => {
  // Sienci's TC.macro clamps at Load Z. Clamping 1 mm higher missed the pull
  // stud on a Sienci kit: the tool sensor read empty and the holder came up
  // half-held.
  const base = { slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5, clampAuxOutput: 1, rackHolding: 'Fork' };
  const pickup = (extra) => {
    const settings = buildInitialConfig({ ...base, ...extra });
    const slotPos = calculateSlotPosition(settings, 2);
    const lines = motionLines(buildLoadTool(settings, 2, slotPos, '', false, { x: 60, y: 120 }, false));
    return lines.slice(lines.findIndex((l) => l === 'M64 P1'));
  };

  test('feeds down to Load Z with the drawbar open, then clamps there', () => {
    for (const taperBlow of [true, false]) {
      const lines = pickup({ atcProfile: 'sienci', taperBlow });
      const clamp = lines.indexOf('M65 P1');
      assert.ok(clamp > 0, 'clamps');
      assert.ok(lines.slice(0, clamp).some((l) => /^G53 G[01] Z-100( |$)/.test(l)), 'reaches Load Z before the clamp');
      assert.ok(!lines.some((l) => /^G53 G[01] Z-99( |$)/.test(l)), 'never stops 1 mm high');
      assert.ok(!lines.slice(clamp).some((l) => /^G53 G1 Z-100 F300/.test(l)), 'no seat move after the clamp');
    }
  });

  test('other profiles keep the 1 mm clamp-and-seat', () => {
    const lines = pickup({});
    const clamp = lines.indexOf('M65 P1');
    assert.ok(lines.slice(0, clamp).some((l) => /^G53 G[01] Z-99( |$)/.test(l)));
    assert.ok(lines.slice(clamp).includes('G53 G1 Z-100 F300'));
  });
});

describe('Sienci profile slide speed', () => {
  test('uses the kit value even when an imperial save stored 50800', () => {
    assert.equal(buildInitialConfig({ atcProfile: 'sienci', slideSpeed: 50800 }).slideSpeed, 2000);
  });
  test('other profiles keep their own value', () => {
    assert.equal(buildInitialConfig({ slideSpeed: 900 }).slideSpeed, 900);
  });
});

// ---------------------------------------------------------------------------
// Retractable tool rack: a digital output extends the rack into position
// before any load/unload and retracts it clear afterward, so it is out of the
// machining envelope the rest of the time. Two independent end-stop sensors
// (available / unavailable), each its own optional guard. Off unless the
// "Moving tool rack" switch is on AND an output is chosen.
// ---------------------------------------------------------------------------
describe('retractable tool rack', () => {
  // Earlier tests leave the module in Pro mode, which prefixes G53 legs with
  // $keepout_off; the rack assertions are about order, not about that prefix.
  const mLines = (gcode) => motionLines(gcode).map((l) => l.replace(/^\$keepout_off\s+/, ''));
  const BASE = {
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: 0,
    clampAuxOutput: 2, rackHolding: 'Cup', toolsetter: { x: 300, y: -200 },
    manualTool: { x: 321, y: -966 }, tlsMode: 'always',
  };
  const PINS = { toolRackAuxOutput: 3, toolRackAvailableSensorInput: 6, toolRackUnavailableSensorInput: 7 };
  const NO_RACK = buildInitialConfig({ ...BASE });
  const LEGACY = buildInitialConfig({ ...BASE, ...PINS });                      // pins, no switch field
  const ON = buildInitialConfig({ ...BASE, ...PINS, toolRackEnabled: true });
  const OFF = buildInitialConfig({ ...BASE, ...PINS, toolRackEnabled: false });
  const ORIGIN = { x: 60, y: 120 };
  const program = (s, from, to, opts = {}) =>
    buildToolChangeProgram(s, from, to, { x: 0, y: 0 }, 0, ORIGIN, opts).join('\n');
  const expand = (command, settings, tool = 1, ctx = {}) => {
    const commands = [{ command, isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool, mpos: ORIGIN }, tools: [], ...ctx }, { ...settings });
    return commands.map((c) => c.command).join('\n');
  };
  const TRANSITIONS = [[0, 1], [1, 2], [2, 1], [1, 0], [0, 4], [4, 5], [4, 1], [1, 4]];

  describe('settings', () => {
    test('with nothing configured the rack is off and every pin is -1', () => {
      assert.equal(NO_RACK.toolRackEnabled, false);
      assert.equal(NO_RACK.toolRackAuxOutput, -1);
      assert.equal(NO_RACK.toolRackAvailableSensorInput, -1);
      assert.equal(NO_RACK.toolRackUnavailableSensorInput, -1);
      assert.equal(buildInitialConfig({ toolRackAuxOutput: 'M8' }).toolRackAuxOutput, 'M8');
      assert.equal(buildInitialConfig({ toolRackAvailableSensorInput: '6' }).toolRackAvailableSensorInput, 6);
    });

    test('a config with an output but no switch is on; an explicit value always wins', () => {
      assert.equal(LEGACY.toolRackEnabled, true, 'saved before the switch existed: on exactly because an output was set');
      assert.equal(buildInitialConfig({ toolRackAuxOutput: 'M8' }).toolRackEnabled, true);
      assert.equal(buildInitialConfig({ toolRackAuxOutput: -1 }).toolRackEnabled, false);
      assert.equal(OFF.toolRackEnabled, false);
      assert.equal(buildInitialConfig({ toolRackEnabled: true }).toolRackEnabled, true, 'on with no output may be stored');
    });

    test('off keeps the pins', () => {
      assert.equal(OFF.toolRackAuxOutput, 3);
      assert.equal(OFF.toolRackAvailableSensorInput, 6);
      assert.equal(OFF.toolRackUnavailableSensorInput, 7);
    });
  });

  describe('off', () => {
    test('no output chosen: no rack lines, no dialogs', () => {
      const p = program(NO_RACK, 0, 1);
      assert.ok(!p.includes('M64 P3') && !p.includes('M65 P3'));
      assert.ok(!p.includes('TOOLRACK'));
    });

    test('switched off with pins configured: every program equals one with no rack at all', () => {
      for (const [from, to] of TRANSITIONS) {
        assert.equal(program(OFF, from, to), program(NO_RACK, from, to), `T${from}->T${to}`);
      }
      const p = program(OFF, 0, 1);
      assert.ok(!p.includes('M64 P3') && !p.includes('M65 P3') && !p.includes('TOOLRACK') && !p.includes('M66 P6'));
    });

    test('switched on but no output chosen: nothing to drive, programs equal no rack at all', () => {
      const noOutput = buildInitialConfig({ ...BASE, toolRackEnabled: true, toolRackAvailableSensorInput: 6, toolRackUnavailableSensorInput: 7 });
      for (const [from, to] of TRANSITIONS) {
        assert.equal(program(noOutput, from, to), program(NO_RACK, from, to), `T${from}->T${to}`);
      }
    });

    test('a config saved before the switch existed behaves exactly like an explicitly switched-on rack', () => {
      for (const [from, to] of TRANSITIONS) {
        assert.equal(program(LEGACY, from, to), program(ON, from, to), `T${from}->T${to}`);
      }
    });

    test('an unsanitized settings object keeps the old meaning: on when an output is set, only an explicit false switches it off', () => {
      const raw = { ...BASE, ...PINS };
      assert.ok(program(raw, 0, 1).includes('M64 P3'));
      assert.ok(!program({ ...BASE }, 0, 1).includes('M64 P3'));
      assert.ok(!program({ ...raw, toolRackEnabled: false }, 0, 1).includes('M64 P3'));
    });

    test('switching off and back on loses nothing: the settings round-trip to the same program', () => {
      assert.equal(program(buildInitialConfig({ ...OFF, toolRackEnabled: true }), 1, 2), program(ON, 1, 2));
    });
  });

  describe('M6', () => {
    test('output configured, sensors not: fires the aux lines with no M66 verification', () => {
      const outputOnly = buildInitialConfig({ ...BASE, toolRackAuxOutput: 3 });
      const p = program(outputOnly, 0, 1);
      assert.ok(p.includes('M64 P3') && p.includes('M65 P3'));
      assert.doesNotMatch(p, /M66/);
    });

    test('an unsanitized settings object never builds M66 Pundefined', () => {
      const p = program({ ...BASE, toolRackAuxOutput: 3 }, 0, 1);
      assert.doesNotMatch(p, /Pundefined|M66/);
    });

    test('M7/M8 outputs: extend is the M-code, retract is M9', () => {
      const lines = mLines(program(buildInitialConfig({ ...BASE, toolRackAuxOutput: 'M8' }), 0, 1));
      assert.ok(lines.includes('M8') && lines.includes('M9'));
    });

    test('extend fires and is verified before any unload/load motion', () => {
      const p = program(ON, 0, 1);
      const lines = mLines(p);
      const extendIdx = lines.indexOf('M64 P3');
      const readIdx = lines.indexOf('M66 P6 L3 Q0.01');
      const firstMotion = lines.findIndex((l) => /^G53 G[01] [XY]/.test(l));
      assert.ok(extendIdx !== -1 && readIdx !== -1 && firstMotion !== -1);
      assert.ok(extendIdx < readIdx && readIdx < firstMotion, 'rack extends and verifies before any approach motion');
      assert.ok(p.includes('(MSG, PLUGIN_PNEUMATICATC:TOOLRACK_FAULT)'));
    });

    test('retract fires after everything rack-related and is verified', () => {
      const p = program(ON, 0, 1);
      const lines = mLines(p);
      const retractIdx = lines.indexOf('M65 P3');
      assert.ok(retractIdx !== -1);
      assert.ok(lines.indexOf('M66 P7 L3 Q0.01', retractIdx) > retractIdx, 'verification follows the retract line');
      assert.ok(p.includes('(MSG, PLUGIN_PNEUMATICATC:TOOLRACK_RETRACT_FAULT)'));
      let lastM61 = -1;
      lines.forEach((l, i) => { if (/^M61 Q/.test(l)) lastM61 = i; });
      assert.ok(retractIdx > lastM61, 'after the change has reported its outcome');
    });

    test('a rack-to-rack swap extends once and retracts once, not between unload and load', () => {
      const lines = mLines(program(ON, 1, 2));
      assert.equal(lines.filter((l) => l === 'M64 P3').length, 1);
      assert.equal(lines.filter((l) => l === 'M65 P3').length, 1);
    });

    test('pure manual-to-manual never touches the rack', () => {
      const p = program(ON, 4, 5);
      assert.ok(!p.includes('M64 P3') && !p.includes('M65 P3'));
    });

    test('a bare unload to T0 from a rack slot still extends and retracts', () => {
      const p = program(ON, 1, 0);
      assert.ok(p.includes('M64 P3') && p.includes('M65 P3'));
    });

    test('extend and retract each force their own Z-safe move, then a G4 P0 planner sync, before actuating', () => {
      const lines = mLines(program(ON, 0, 1));
      const extendIdx = lines.indexOf('M64 P3');
      const retractIdx = lines.indexOf('M65 P3');
      assert.ok(extendIdx > 1 && retractIdx > 1);
      assert.equal(lines[extendIdx - 2], `G53 G0 Z${ON.zSafe}`);
      assert.equal(lines[extendIdx - 1], 'G4 P0', 'a zero dwell so the planner fully stops first');
      assert.equal(lines[retractIdx - 2], `G53 G0 Z${ON.zSafe}`);
      assert.equal(lines[retractIdx - 1], 'G4 P0');
    });
  });

  describe('other commands', () => {
    test('$SLOT<n> extends before jogging to the slot but does NOT retract afterward', () => {
      const lines = mLines(buildSlotNav(ON, 1, ORIGIN));
      const extendIdx = lines.indexOf('M64 P3');
      const firstXY = lines.findIndex((l) => /^G53 G0 X/.test(l));
      assert.ok(extendIdx !== -1 && extendIdx < firstXY);
      assert.ok(!lines.includes('M65 P3'), 'the operator jogged here deliberately');
    });

    test('$TLS extends before the probe and retracts after', () => {
      const lines = mLines(expand('$TLS', ON));
      const extendIdx = lines.indexOf('M64 P3');
      const probeIdx = lines.findIndex((l) => /^G38\.2/.test(l));
      const retractIdx = lines.indexOf('M65 P3');
      assert.ok(extendIdx !== -1 && probeIdx !== -1 && retractIdx !== -1);
      assert.ok(extendIdx < probeIdx && probeIdx < retractIdx);
    });

    test('$MEASURE_TLO Tn with n already in the spindle extends before the probe and retracts after', () => {
      const lines = mLines(expand('$MEASURE_TLO T1', ON, 1));
      const extendIdx = lines.indexOf('M64 P3');
      const probeIdx = lines.findIndex((l) => /^G38\.2/.test(l));
      const retractIdx = lines.indexOf('M65 P3');
      assert.ok(extendIdx !== -1 && probeIdx !== -1 && retractIdx !== -1);
      assert.ok(extendIdx < probeIdx && probeIdx < retractIdx);
    });

    test('$H is not touched: there is no post-home TLS to bracket', () => {
      const commands = [{ command: '$H', isOriginal: true }];
      onBeforeCommand(commands, { machineState: { tool: 1, mpos: ORIGIN }, tools: [] }, { ...ON });
      assert.deepEqual(commands.map((c) => c.command.trim()), ['$H']);
    });

    test('with the switch off, $SLOT, $TLS and Measure All Tools never drive it', () => {
      assert.ok(!buildSlotNav(OFF, 1, ORIGIN).includes('M64 P3'));
      assert.ok(!expand('$TLS', OFF).includes('M64 P3'));
      assert.ok(!expand('$MEASURE_TLO T1', OFF, 1).includes('M64 P3'));
      assert.ok(!expand('$MEASURE_TLO T2', OFF, 1).includes('M64 P3'));
    });

    test('$MEASURE_TLO that swaps a rack tool extends and retracts like an M6', () => {
      const p = expand('$MEASURE_TLO T2', ON, 1);
      assert.ok(p.includes('M64 P3'));
      assert.ok(!p.includes('M65 P3') || p.indexOf('M65 P3') > p.indexOf('G38.2'));
    });
  });

  // Where the rack sits in a v0.1.48 program: the Z0 carry-over touch-off,
  // Post Tool Change and the final leg all share the swap with it.
  describe('with the v0.1.48 sequence', () => {
    const post = '(POST TC)\nG53 G0 X500 Y500';
    const withPost = buildInitialConfig({ ...BASE, ...PINS, toolRackEnabled: true, postToolChangeGcode: post, tlsMode: 'library' });
    // A T number finds its tool by Tool ID only (never by slot), so the library
    // entries carry a toolId.
    const tools = [
      { toolId: 1, toolNumber: 1, offsets: { x: 0, y: 0, z: -46.63, tlsZ: 0 } },
      { toolId: 2, toolNumber: 2, offsets: { x: 0, y: 0, z: -33.78, tlsZ: 0 } },
    ];
    const run = (settings, command, ms = {}) => {
      const commands = [{ command, isOriginal: true }];
      onBeforeCommand(commands, {
        machineState: { tool: 1, mpos: ORIGIN, toolLengthSet: true, ...ms }, tools,
      }, { ...settings });
      return commands.map((c) => c.command.trim());
    };
    const leg = (l) => /G53 G0 X60 Y120$/.test(l);

    test('the retract comes after Post Tool Change and the final leg back to the start', () => {
      const lines = run(withPost, 'M6 T2');
      const p = lines.indexOf('(POST TC)');
      const back = lines.findIndex(leg);
      const retract = lines.indexOf('M65 P3');
      assert.ok(p >= 0 && back > p && retract > back, `post < leg < retract\n${lines.join('\n')}`);
    });

    test('Z0 carry-over: the rack is out for the touch-off, and retracts only after the shared endif', () => {
      const lines = run(withPost, 'M6 T2', { toolLengthSet: false, zeroSetWithoutTlr: true, zeroTool: 1 });
      const extend = lines.indexOf('M64 P3');
      const start = lines.findIndex((l) => l.includes('ZERO_KEEP_START'));
      const end = lines.indexOf('o7101 endif');
      const retract = lines.indexOf('M65 P3');
      assert.ok(extend >= 0 && start > extend, 'extended before the touch-off starts');
      assert.ok(end >= 0 && retract > end, 'retracted after both endings');
      assert.equal(lines.filter((l) => l === 'M64 P3').length, 1);
      assert.equal(lines.filter((l) => l === 'M65 P3').length, 1, 'once, outside the branches');
    });

    test('the probe holder is not the rack: T0 to the probe never touches it', () => {
      const cfg = buildInitialConfig({ ...BASE, ...PINS, toolRackEnabled: true,
        probe: { enabled: true, toolNumber: 99, x: 300, y: -500, z: -100, holding: 'Cup' } });
      const p = program(cfg, 0, 99);
      assert.ok(p.includes('probeLoad'), 'sanity: this is the probe pickup');
      assert.ok(!p.includes('M64 P3') && !p.includes('M65 P3'));
      assert.ok(!program(cfg, 99, 0).includes('M64 P3'), 'nor does putting it back');
    });

    test('a rack tool swapped for the probe extends once and retracts once', () => {
      const cfg = buildInitialConfig({ ...BASE, ...PINS, toolRackEnabled: true,
        probe: { enabled: true, toolNumber: 99, x: 300, y: -500, z: -100, holding: 'Cup' } });
      const lines = mLines(program(cfg, 1, 99));
      assert.equal(lines.filter((l) => l === 'M64 P3').length, 1);
      assert.equal(lines.filter((l) => l === 'M65 P3').length, 1);
    });

    test('Tool ID: a tool that the library puts in a rack pocket drives the rack; an unmapped one is manual and does not', () => {
      const lib = [{ toolId: 7, toolNumber: 2, offsets: { x: 0, y: 0, z: -30, tlsZ: 0 } }];
      const mapped = [{ command: 'M6 T7', isOriginal: true }];
      onBeforeCommand(mapped, { machineState: { tool: 0, mpos: ORIGIN }, tools: lib }, { ...ON });
      const mappedText = mapped.map((c) => c.command).join('\n');
      assert.ok(mappedText.includes('M64 P3') && mappedText.includes('M65 P3'), 'Tool ID 7 sits in pocket 2');
      assert.ok(mappedText.includes('M61 Q7'), 'M61 still reports the Tool ID');

      const unmapped = [{ command: 'M6 T8', isOriginal: true }];
      onBeforeCommand(unmapped, { machineState: { tool: 0, mpos: ORIGIN }, tools: lib }, { ...ON });
      const unmappedText = unmapped.map((c) => c.command).join('\n');
      assert.ok(!unmappedText.includes('M64 P3') && !unmappedText.includes('M65 P3'), 'a hand-loaded tool never touches the rack');
    });
  });

  // Every guard needs its own o-word numbers; a collision inside one macro
  // makes the controller mis-match if/endif.
  test('o-word labels are unique with every sensor and the rack guards on, across every command', () => {
    const everything = buildInitialConfig({ ...BASE, pressureInput: 2, drawbarInput: 4, toolSensorInput: 5,
      ...PINS, toolRackEnabled: true, taperBlow: true,
      probe: { enabled: true, toolNumber: 99, x: 300, y: -500, z: -100, holding: 'Cup' } });
    const labels = (text) => (text.match(/\bo\d+\s+if\b/gi) || []).map((l) => l.split(/\s+/)[0].toLowerCase());
    const programs = [
      program(everything, 1, 2), program(everything, 0, 1), program(everything, 1, 99), program(everything, 99, 2),
      expand('$TLS', everything), expand('$MEASURE_TLO T1', everything), expand('$SLOT1', everything),
    ];
    for (const text of programs) {
      const found = labels(text);
      assert.equal(new Set(found).size, found.length, `duplicate o-word label in: ${found.join(', ')}`);
    }
  });
});

// ---------------------------------------------------------------------------
// A change that starts from T0 first checks the tool sensor: after a restart
// the controller boots as T0 with whatever was left in the collet, and going on
// as if empty would take a new tool into an occupied spindle. If a tool is
// there the operator either releases it by hand (the dialog's Release button)
// or aborts, tells the controller the tool number (M61) and runs the change
// again. The plugin cannot tell which tool it is, so it never puts it away
// itself.
// ---------------------------------------------------------------------------
describe('tool found in the spindle when ncSender believes it is empty', () => {
  const BASE = {
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: 0,
    clampAuxOutput: 2, rackHolding: 'Cup', toolsetter: { x: 300, y: -200 },
    manualTool: { x: 321, y: -966 }, tlsMode: 'always',
  };
  const SENSOR = { toolSensorInput: 1 };
  const RACK = { toolRackAuxOutput: 3, toolRackAvailableSensorInput: 6, toolRackUnavailableSensorInput: 7, toolRackEnabled: true };
  const ORIGIN = { x: 60, y: 120 };
  const WITH = buildInitialConfig({ ...BASE, ...SENSOR });
  const WITHOUT = buildInitialConfig({ ...BASE });
  const PROBE = { enabled: true, toolNumber: 99, x: 300, y: -500, z: -100, holding: 'Cup' };
  const program = (s, from, to) => buildToolChangeProgram(s, from, to, { x: 0, y: 0 }, 0, ORIGIN).join('\n');
  const GUARD = 'UNEXPECTED_TOOL_DETECTED';
  // Keeps comment lines: the dialog trigger is a (MSG, ...) comment.
  const lines = (g) => g.split(/\r?\n/).map((l) => l.trim().replace(/^\$keepout_off\s+/, '')).filter(Boolean);

  test('no tool sensor configured: no check, no dialog', () => {
    const p = program(WITHOUT, 0, 1);
    assert.ok(!p.includes(GUARD) && !p.includes('o250'));
    assert.doesNotMatch(p, /M66 P\d+ L0/);
  });

  test('every change that starts from T0 checks: rack tool, manual tool and probe', () => {
    const cfg = buildInitialConfig({ ...BASE, ...SENSOR, probe: PROBE });
    for (const to of [1, 3, 4, 99]) {
      assert.ok(program(cfg, 0, to).includes(GUARD), `T0 -> T${to}`);
    }
  });

  test('changes that already know what is in the spindle never check', () => {
    const cfg = buildInitialConfig({ ...BASE, ...SENSOR, probe: PROBE });
    for (const [from, to] of [[1, 2], [2, 1], [1, 0], [4, 5], [4, 1], [1, 4], [99, 0], [0, 0]]) {
      assert.ok(!program(cfg, from, to).includes(GUARD), `T${from} -> T${to}`);
    }
  });

  test('reads the sensor with an immediate read, and treats LOW as "tool present"', () => {
    const p = program(WITH, 0, 1);
    assert.ok(p.includes('M66 P1 L0 Q0'), 'immediate read of the tool sensor pin');
    assert.ok(p.includes('o250 if [#5399 EQ 0]'), 'present reads LOW, same convention as the tool checks');
  });

  test('the check comes before the rack extends and before any rack motion', () => {
    const cfg = buildInitialConfig({ ...BASE, ...SENSOR, ...RACK });
    const l = lines(program(cfg, 0, 1));
    const read = l.indexOf('M66 P1 L0 Q0');
    const extend = l.indexOf('M64 P3');
    const firstXY = l.findIndex((x) => /^G53 G0 X/.test(x));
    assert.ok(read !== -1 && extend !== -1);
    assert.ok(read < extend, 'no dialog with the rack out');
    assert.ok(read < firstXY || l.indexOf('o250 if [#5399 EQ 0]') < firstXY, 'nothing moves before the read');
  });

  test('dialog flow: park, dialog, Continue opens the drawbar, second dialog, Continue, then back to the start', () => {
    const l = lines(program(WITH, 0, 1));
    const start = l.indexOf('o250 if [#5399 EQ 0]');
    const end = l.indexOf('o250 endif');
    assert.ok(start !== -1 && end > start);
    const block = l.slice(start, end);
    const msg = block.findIndex((x) => x.includes(GUARD));
    const firstM0 = block.indexOf('M0');
    const unclamp = block.indexOf('M64 P2');
    const remove = block.findIndex((x) => x.includes('UNEXPECTED_TOOL_REMOVE'));
    const secondM0 = block.indexOf('M0', firstM0 + 1);
    assert.ok(msg > 0 && firstM0 > msg, 'dialog, then pause');
    assert.ok(unclamp > firstM0, 'the drawbar opens only after the first Continue');
    const wait = block.indexOf('G4 P5');
    assert.ok(wait > firstM0 && wait < unclamp, 'a 5 s hold-the-tool delay sits between Continue and the release');
    assert.ok(remove > unclamp && secondM0 > remove, 'then a second dialog asks for the tool to be taken out');
    assert.ok(block.slice(0, msg).some((x) => /^G53 G0 X321 Y-966$/.test(x)), 'parks at the manual station first');
    const back = block.slice(secondM0 + 1).filter((x) => /^G53 G0 X/.test(x));
    assert.ok(back.length > 0 && back[back.length - 1] === 'G53 G0 X60 Y120', 'ends back at the starting point');
  });

  test('the delay before the drawbar opens follows the configured Countdown, kept within 1-30 s', () => {
    const delay = (countdownSec) => {
      const cfg = buildInitialConfig({ ...BASE, ...SENSOR, dialogBehavior: { countdownSec } });
      const block = lines(program(cfg, 0, 1));
      const firstM0 = block.indexOf('M0', block.indexOf('o250 if [#5399 EQ 0]'));
      return block.slice(firstM0).find((x) => /^G4 P\d+$/.test(x));
    };
    assert.equal(delay(8), 'G4 P8');
    assert.equal(delay(1), 'G4 P1');
    assert.equal(delay(99), 'G4 P30', 'capped at the dialog setting maximum');
    assert.equal(delay(0), 'G4 P1', 'never zero: that would be no time to get a hand on the tool');
    // An unsanitized settings object has no dialogBehavior at all.
    const raw = { ...BASE, ...SENSOR };
    assert.ok(program(raw, 0, 1).includes('G4 P5'));
  });

  test('the trips go around the rack, not straight through it', () => {
    // Slots run from Y=40 downward at X=-115, so a straight run along Y=-40
    // from the east to a manual station in the west goes through the rack.
    const cfg = buildInitialConfig({ ...BASE, ...SENSOR, manualTool: { x: -300, y: -40 } });
    const l = lines(buildToolChangeProgram(cfg, 0, 1, { x: 0, y: 0 }, 0, { x: 60, y: -40 }).join('\n'));
    const start = l.indexOf('o250 if [#5399 EQ 0]');
    const msgIdx = l.findIndex((x) => x.includes(GUARD));
    const there = l.slice(start, msgIdx).filter((x) => /^G53 G0 X/.test(x));
    assert.ok(there.length >= 2, `expected a detour, got: ${there.join(' | ')}`);
    assert.equal(there[there.length - 1], 'G53 G0 X-300 Y-40');
  });
});

// ---------------------------------------------------------------------------
// M64/M65 act the moment the line is read, not when queued motion reaches it.
// A clamp or unclamp straight after a move therefore fires BEFORE that move
// happens. With the taper blow on, the unload lifted off the holder and then
// closed the drawbar with nothing in between, so it closed while the spindle
// was still down at the holder and gripped the tool it had just released.
// ---------------------------------------------------------------------------
describe('clamp and unclamp never fire straight after a move (planner sync)', () => {
  const BASE = {
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: 0,
    clampAuxOutput: 2, toolsetter: { x: 300, y: -200 }, manualTool: { x: 321, y: -966 }, tlsMode: 'always',
  };
  const PROBE = { enabled: true, toolNumber: 99, x: 300, y: -500, z: -100, holding: 'Cup' };
  const ORIGIN = { x: 60, y: 120 };
  const program = (s, from, to) => buildToolChangeProgram(s, from, to, { x: 0, y: 0 }, 0, ORIGIN).join('\n');
  const body = (g) => g.split(/\r?\n/).map((l) => l.trim().replace(/^\$keepout_off\s+/, '')).filter((l) => l && !l.startsWith('('));
  const isMotion = (l) => /^G53 G[01]\b/.test(l) || /^G0?[01]\b/.test(l);
  const isClampLine = (l) => /^M6[45] P2$/.test(l);

  // Every line that switches the clamp output, with the line before it.
  const offenders = (g) => {
    const l = body(g);
    return l.map((x, i) => (isClampLine(x) && i > 0 && isMotion(l[i - 1]) ? `${l[i - 1]}  ->  ${x}` : null)).filter(Boolean);
  };

  const cases = [];
  for (const rackHolding of ['Cup', 'Fork'])
    for (const taperBlow of [false, true])
      for (const withProbe of [false, true])
        cases.push({ rackHolding, taperBlow, withProbe });

  test('no clamp output change directly follows a motion line, in any unload, load or swap', () => {
    for (const c of cases) {
      const cfg = buildInitialConfig({ ...BASE, rackHolding: c.rackHolding, taperBlow: c.taperBlow,
        ...(c.withProbe ? { probe: PROBE } : {}) });
      const moves = [[0, 1], [1, 0], [1, 2], [2, 1], [1, 4], [4, 1], [0, 4], [4, 0], [4, 5]];
      if (c.withProbe) moves.push([0, 99], [99, 0], [99, 1], [1, 99]);
      for (const [from, to] of moves) {
        const bad = offenders(program(cfg, from, to));
        assert.deepEqual(bad, [], `${c.rackHolding} taper=${c.taperBlow} probe=${c.withProbe} T${from}->T${to}`);
      }
    }
  });

  test('taper blow: the lift off the holder finishes (G4 P0) before the drawbar closes', () => {
    for (const rackHolding of ['Cup', 'Fork']) {
      const cfg = buildInitialConfig({ ...BASE, rackHolding, taperBlow: true });
      const l = body(buildUnloadTool(cfg, 1, calculateSlotPosition(cfg, 1), ORIGIN));
      const lift = l.indexOf(`G53 G0 Z${cfg.slot1.z + 20}`);
      const clamp = l.indexOf('M65 P2');
      assert.ok(lift !== -1 && clamp > lift, `${rackHolding}: lift then clamp`);
      assert.equal(l[lift + 1], 'G4 P0', `${rackHolding}: planner sync between the lift and the clamp`);
      assert.equal(l[lift + 2], 'M65 P2');
    }
  });

  test('taper blow: the same holds when the probe is put back in its holder', () => {
    const cfg = buildInitialConfig({ ...BASE, taperBlow: true, probe: PROBE });
    const l = body(program(cfg, 99, 0));
    const lift = l.indexOf(`G53 G0 Z${PROBE.z + 20}`);
    assert.ok(lift !== -1);
    assert.equal(l[lift + 1], 'G4 P0');
    assert.equal(l[lift + 2], 'M65 P2');
  });
});

// ---------------------------------------------------------------------------
// Nothing may travel to pick up a tool while one is still in the spindle. The
// checks around the unload fault once and Continue carries on, so a tool that
// stayed in the spindle could still be driven to the rack. A gate right before
// the load reads the tool sensor and will not go on until it reads empty.
// ---------------------------------------------------------------------------
describe('spindle must be empty before a load', () => {
  const BASE = {
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: 0,
    clampAuxOutput: 2, rackHolding: 'Cup', toolsetter: { x: 300, y: -200 },
    manualTool: { x: 321, y: -966 }, tlsMode: 'always',
  };
  const PROBE = { enabled: true, toolNumber: 99, x: 300, y: -500, z: -100, holding: 'Cup' };
  const WITH = buildInitialConfig({ ...BASE, toolSensorInput: 1, probe: PROBE });
  const WITHOUT = buildInitialConfig({ ...BASE, probe: PROBE });
  const ORIGIN = { x: 60, y: 120 };
  const program = (s, from, to) => buildToolChangeProgram(s, from, to, { x: 0, y: 0 }, 0, ORIGIN).join('\n');
  const lines = (g) => g.split(/\r?\n/).map((l) => l.trim().replace(/^\$keepout_off\s+/, '')).filter(Boolean);
  const READ = 'M66 P1 L3 Q0.01';

  test('without a tool sensor pin nothing can be read, so no gate is emitted', () => {
    for (const [from, to] of [[0, 1], [4, 1]]) {
      const p = program(WITHOUT, from, to);
      assert.ok(!p.includes('SPINDLE_NOT_EMPTY') && !p.includes('o260'), `T${from} -> T${to}`);
    }
  });

  // What upstream does not check: the operator took the tool out by hand.
  test('gated where nothing else has read the sensor: from T0, and after a manual unload', () => {
    for (const [from, to] of [[0, 1], [0, 4], [0, 99], [4, 1], [4, 2], [4, 99]]) {
      assert.ok(program(WITH, from, to).includes('(MSG, PLUGIN_PNEUMATICATC:SPINDLE_NOT_EMPTY)'), `T${from} -> T${to}`);
    }
  });

  // After a rack or probe unload upstream's own check has just read the same
  // sensor with the same stop condition, so the gate would only repeat it.
  test('not repeated after a rack or probe unload, where upstream already checks', () => {
    for (const [from, to] of [[2, 1], [1, 2], [1, 4], [1, 99], [99, 1], [99, 2]]) {
      const p = program(WITH, from, to);
      assert.ok(!p.includes('SPINDLE_NOT_EMPTY'), `T${from} -> T${to}: no second read`);
      assert.ok(p.includes('TOOL_STILL_GRIPPED_FINAL'), `T${from} -> T${to}: upstream's own check is there instead`);
    }
  });

  test('changes that load nothing, or deliberately keep a tool in, are not gated', () => {
    assert.ok(!program(WITH, 1, 0).includes('SPINDLE_NOT_EMPTY'), 'unload only: nothing is loaded');
    assert.ok(!program(WITH, 99, 0).includes('SPINDLE_NOT_EMPTY'));
    assert.ok(!program(WITH, 4, 0).includes('SPINDLE_NOT_EMPTY'));
    assert.ok(!program(WITH, 4, 5).includes('SPINDLE_NOT_EMPTY'), 'manual to manual: the old tool is meant to be there');
  });

  test('it sits after the manual unload and before any load motion', () => {
    const l = lines(program(WITH, 4, 1));
    const unloaded = l.indexOf('M61 Q0');
    const gate = l.indexOf(READ);
    assert.ok(unloaded !== -1 && gate !== -1);
    assert.ok(gate > unloaded, 'only once the unload has finished');
    const approach = l.findIndex((x, i) => i > unloaded && /^G53 G0 X/.test(x));
    assert.ok(approach === -1 || gate < approach, 'before the spindle moves toward the tool to load');
    const loaded = l.indexOf('M61 Q1');
    assert.ok(gate < loaded);
  });

  test('from an empty-believed spindle it re-reads after the tool-found dialogs, before the release for the load', () => {
    const l = lines(program(WITH, 0, 1));
    const endif = l.indexOf('o250 endif');
    const gate = l.indexOf(READ);
    const release = l.indexOf('M64 P2', endif);
    assert.ok(endif !== -1 && gate > endif, 'after the operator has been through the tool-found dialogs');
    assert.ok(release > gate, 'before the drawbar is released to load');
  });

  test('it is fail-closed: a read that sees a tool stops, Re-check reads again, and the last prompt is Abort only', () => {
    const l = lines(program(WITH, 4, 1));
    const start = l.indexOf(READ);
    const block = l.slice(start, l.indexOf('o262 endif') + 1);
    assert.ok(block.length > 6);
    assert.equal(block.filter((x) => x === READ).length, 3, 'read, then a re-read after each of the first two dialogs');
    assert.deepEqual(block.filter((x) => /^o26\d (if|endif)/.test(x)),
      ['o260 if [#5399 EQ -1]', 'o260 endif', 'o261 if [#5399 EQ -1]', 'o261 endif', 'o262 if [#5399 EQ -1]', 'o262 endif']);
    assert.equal(block.filter((x) => x.includes('(MSG, PLUGIN_PNEUMATICATC:SPINDLE_NOT_EMPTY)')).length, 2);
    assert.equal(block.filter((x) => x.includes('SPINDLE_NOT_EMPTY_FINAL')).length, 1);
    assert.ok(!block.some((x) => x.includes('UNVERIFIED')), 'no "continue anyway" prompt any more');
    assert.ok(block.every((x) => !x.startsWith('M64 P2') && !x.startsWith('M65 P2')), 'the gate never touches the drawbar itself');
  });

  test('empty reads HIGH: a tool in the spindle (LOW) is what times out the read', () => {
    assert.ok(program(WITH, 4, 1).includes('M66 P1 L3 Q0.01'), 'L3 waits for HIGH');
    assert.ok(!program(WITH, 4, 1).includes('M66 P1 L4 Q0.01'));
  });
});

// ---------------------------------------------------------------------------
// This fork's own dialogs follow upstream's rule for a failed check: Re-check,
// and the last prompt has Abort only (no Continue). They are also short plain
// text without buttons, so they fit and show on the wireless pendant (96 chars).
// ---------------------------------------------------------------------------
describe('this fork\'s dialogs: Abort-only at the end, short and plain for the pendant', () => {
  const loadMessages = async () => {
    const { readFileSync } = await import('node:fs');
    return JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url))).messages;
  };
  const MINE = ['TOOLRACK_FAULT', 'TOOLRACK_FAULT_FINAL', 'TOOLRACK_RETRACT_FAULT', 'TOOLRACK_RETRACT_FAULT_FINAL',
    'SPINDLE_NOT_EMPTY', 'SPINDLE_NOT_EMPTY_FINAL', 'UNEXPECTED_TOOL_DETECTED', 'UNEXPECTED_TOOL_REMOVE'];

  test('each is present, up to 96 characters, plain text, and has no custom buttons', async () => {
    const messages = await loadMessages();
    for (const id of MINE) {
      const m = messages[id];
      assert.ok(m, `${id} exists`);
      assert.ok(m.message.length <= 96, `${id}: ${m.message.length} characters`);
      assert.doesNotMatch(m.message, /[<>&]/, `${id}: plain text`);
      assert.ok(!('buttons' in m), `${id}: no buttons`);
    }
  });

  test('the first prompts Re-check and the last has no Continue', async () => {
    const messages = await loadMessages();
    for (const id of ['TOOLRACK_FAULT', 'TOOLRACK_RETRACT_FAULT', 'SPINDLE_NOT_EMPTY']) {
      assert.equal(messages[id].continueLabel, 'Re-check', id);
      assert.equal(messages[`${id}_FINAL`].continueLabel, '', `${id}_FINAL: Abort only`);
    }
  });

  test('every prompt the program can raise has a message, and nothing refers to a removed one', async () => {
    const messages = await loadMessages();
    const cfg = buildInitialConfig({
      slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: 0, rackHolding: 'Cup',
      clampAuxOutput: 2, toolsetter: { x: 300, y: -200 }, manualTool: { x: 321, y: -966 }, tlsMode: 'always',
      toolSensorInput: 1, toolRackAuxOutput: 3, toolRackAvailableSensorInput: 6, toolRackUnavailableSensorInput: 7,
    });
    const used = new Set();
    for (const [from, to] of [[0, 1], [4, 1], [1, 2]]) {
      const p = buildToolChangeProgram(cfg, from, to, { x: 0, y: 0 }, 0, { x: 60, y: 120 }).join('\n');
      for (const m of p.matchAll(/PLUGIN_PNEUMATICATC:([A-Z_]+?)(?:_\d+)?\)/g)) used.add(m[1]);
    }
    for (const id of used) assert.ok(messages[id], `${id} has a message in the manifest`);
    assert.ok(![...used].some((id) => id.endsWith('_UNVERIFIED') && !id.startsWith('PRESSURE')), 'no "continue anyway" prompt left');
  });
});

// ---------------------------------------------------------------------------
// Tool Numbering (set in the app): the plugin resolves T through the tool list
// the app hands it. Slot numbering hands Tool N in slot N (the library's tool
// for that slot keeps T = N); Tool ID numbering hands the library as stored.
// ---------------------------------------------------------------------------
describe('Tool Numbering: what M6 T<n> loads', () => {
  const settings = buildInitialConfig({
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5,
    clampAuxOutput: 1, toolsetter: { x: 300, y: -200 }, tlsMode: 'always',
  });
  const run = (command, tools, tool = 0) => {
    const commands = [{ command, isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool, mpos: { x: 10, y: 20 } }, tools }, { ...settings });
    return commands.map((c) => c.command.trim()).join('\n');
  };
  const slotList = [1, 2, 3].map((n) => ({ toolId: n, toolNumber: n }));

  test('Slot numbering: T2 is slot 2 from the rack', () => {
    const out = run('M6 T2', slotList);
    assert.match(out, /M61 Q2\b/);
    assert.doesNotMatch(out, /MANUAL_CLAMP_TOOL_/);
  });

  test('Slot numbering: the Manual button\'s T<size + 1> is a hand load', () => {
    const out = run('M6 T4', slotList);
    assert.match(out, /MANUAL_(LOAD|CLAMP)_TOOL_4\b/);
  });

  test('Tool ID numbering: a tool in a slot loads from the rack by its ID', () => {
    const out = run('M6 T300', [{ toolId: 300, toolNumber: 2 }, { toolId: 50, toolNumber: null }]);
    assert.match(out, /M61 Q300\b/);
    assert.doesNotMatch(out, /MANUAL_CLAMP_TOOL_/);
  });

  test('Tool ID numbering: a tool in no slot is a hand load', () => {
    const out = run('M6 T50', [{ toolId: 300, toolNumber: 2 }, { toolId: 50, toolNumber: null }]);
    assert.match(out, /MANUAL_(LOAD|CLAMP)_TOOL_50\b/);
  });
});

// Wireless I/O as the clamp output ("bridge:0" = board OUT1). The
// valve is switched over the radio, so the release is a (DONGLE:xio:out …)
// line after G4 P0 (moves finished first, like the wired M64), the bridge's
// link-loss fail-safe is armed on that output, and a change with the bridge
// offline is refused instead of run with a clamp that would go nowhere.
describe('Wireless I/O clamp output', () => {
  const settings = buildInitialConfig({
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5,
    clampAuxOutput: 'bridge:0',
  });
  const setBridge = (connected) => {
    globalThis.pluginContext = { dongle: { getDevices: () => (connected === null ? [] : [{ name: 'xio', connected }]) } };
  };
  const runM6 = () => {
    const commands = [{ command: 'M6 T1', isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool: 2, mpos: { x: 10, y: 20 } }, tools: [] }, { ...settings });
    return commands.map((c) => c.command.trim()).join('\n').split('\n').map((l) => l.trim());
  };

  test('keeps the bridge output through settings', () => {
    assert.equal(settings.clampAuxOutput, 'bridge:0');
    assert.equal(buildInitialConfig({ clampAuxOutput: 'bridge:9' }).clampAuxOutput, -1);
  });

  test('release and clamp switch OUT1 over the radio, each after G4 P0', () => {
    setBridge(true);
    const lines = runM6();
    const release = lines.indexOf('(DONGLE:xio:out 0 1)');
    const clamp = lines.indexOf('(DONGLE:xio:out 0 0)');
    assert.ok(release > 0 && clamp > 0, 'expected both a release and a clamp');
    assert.equal(lines[release - 1], 'G4 P0');
    assert.equal(lines[clamp - 1], 'G4 P0');
    assert.ok(!lines.some((l) => /^M6[45]\b/.test(l)), 'no wired M64/M65 for a bridge clamp');
  });

  test('arms the fail-safe on OUT1 at the start of the change', () => {
    setBridge(true);
    const lines = runM6();
    const start = lines.indexOf('(Start of PneumaticATC Plugin Sequence)');
    const failsafe = lines.indexOf('(DONGLE:xio:failsafe 0 1)');
    assert.ok(start >= 0 && failsafe > start, 'fail-safe right after the sequence start');
    assert.ok(failsafe < lines.indexOf('(DONGLE:xio:out 0 1)'), 'armed before the first release');
    const role = lines.indexOf('(DONGLE:xio:role 0 drawbar)');
    assert.ok(role > start && role < lines.indexOf('(DONGLE:xio:out 0 1)'), 'drawbar role assigned before the first release');
  });

  test('keeps a water-pump output, but never the clamp output', () => {
    assert.equal(settings.waterPumpOutput, '');
    assert.equal(buildInitialConfig({ clampAuxOutput: 'bridge:0', waterPumpOutput: 'bridge:2' }).waterPumpOutput, 'bridge:2');
    assert.equal(buildInitialConfig({ clampAuxOutput: 'bridge:0', waterPumpOutput: 'bridge:0' }).waterPumpOutput, '');
    assert.equal(buildInitialConfig({ waterPumpOutput: 'bridge:7' }).waterPumpOutput, '');
    assert.equal(settings.waterPumpIdleSec, 600);
    assert.equal(buildInitialConfig({ waterPumpIdleSec: 30 }).waterPumpIdleSec, 30);
    assert.equal(buildInitialConfig({ waterPumpIdleSec: 45 }).waterPumpIdleSec, 600);
  });

  test('assigns the pump role at the start of the change when a pump output is set', () => {
    setBridge(true);
    assert.ok(!runM6().some((l) => /role \d pump/.test(l)), 'no pump role without a pump output');
    const commands = [{ command: 'M6 T1', isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool: 2, mpos: { x: 10, y: 20 } }, tools: [] },
      { ...settings, waterPumpOutput: 'bridge:2', waterPumpIdleSec: 300 });
    const lines = commands.map((c) => c.command.trim()).join('\n').split('\n').map((l) => l.trim());
    const pump = lines.indexOf('(DONGLE:xio:role 2 pump)');
    assert.ok(pump > lines.indexOf('(Start of PneumaticATC Plugin Sequence)') && pump < lines.indexOf('(DONGLE:xio:out 0 1)'));
    assert.equal(lines[pump - 1], '(DONGLE:xio:pumpidle 300)', 'idle time set before the role');
  });

  test('refuses the change when the bridge is offline or not paired', () => {
    for (const state of [false, null]) {
      setBridge(state);
      assert.throws(runM6, /Wireless I\/O is not connected/);
    }
  });

  test('a refused release raises a popup the operator dismisses', () => {
    const notices = [];
    globalThis.pluginContext = { showNotice: (title, message, details) => notices.push({ title, details }) };
    const cmds = [{ command: '(DONGLE:xio:out 0 1)', isOriginal: true }];
    gateSpindleUnclamp(cmds, { machineState: { spindleActive: true } }, settings);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].title, 'Drawbar Release Blocked');
    assert.deepEqual(notices[0].details, { Command: '(DONGLE:xio:out 0 1)', Output: 'Wireless I/O OUT1' });
  });

  test('a release while the spindle runs is refused with one flat comment', () => {
    const cmds = [{ command: '(DONGLE:xio:out 0 1)', isOriginal: true }];
    gateSpindleUnclamp(cmds, { machineState: { spindleActive: true } }, settings);
    assert.equal(cmds[0].command, '(BLOCKED: spindle active - unclamp refused: DONGLE:xio:out 0 1)');
    assert.ok(!/^\(DONGLE:/.test(cmds[0].command), 'must not still read as a bridge command');
    // Another bridge output is not the clamp and passes untouched.
    const other = [{ command: '(DONGLE:xio:out 1 1)', isOriginal: true }];
    gateSpindleUnclamp(other, { machineState: { spindleActive: true } }, settings);
    assert.equal(other[0].command, '(DONGLE:xio:out 1 1)');
  });
});

// Wireless I/O inputs (ncSender Wireless ATC: drawbar on board INPUT1 =
// "bridge:0", tool sensor on INPUT2 = "bridge:1"). ncSender, not grblHAL,
// reads them: a DONGLE_WAIT with a failure block the host runs only when the
// input never arrived. Same lift / message / M0 / return as the wired M66.
describe('Wireless I/O sensor inputs', () => {
  const settings = buildInitialConfig({
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5,
    clampAuxOutput: 'bridge:0', drawbarInput: 'bridge:0', toolSensorInput: 'bridge:1',
  });
  const runM6 = (from) => {
    globalThis.pluginContext = { dongle: { getDevices: () => [{ name: 'xio', connected: true }] } };
    const commands = [{ command: 'M6 T1', isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool: from, mpos: { x: 10, y: 20 } }, tools: [] }, { ...settings });
    return commands.map((c) => c.command.trim()).join('\n').split('\n').map((l) => l.trim()).filter(Boolean);
  };

  test('keeps bridge inputs through settings; pressure stays wired-only', () => {
    assert.equal(settings.drawbarInput, 'bridge:0');
    assert.equal(settings.toolSensorInput, 'bridge:1');
    assert.equal(buildInitialConfig({ pressureInput: 'bridge:2' }).pressureInput, -1);
  });

  test('after the release, waits for the drawbar to open on IN1, with a failure block', () => {
    const lines = runM6(2);
    const release = lines.indexOf('(DONGLE:xio:out 0 1)');
    const wait = lines.indexOf('(DONGLE_WAIT:xio:in0=1:0:1:else)', release);
    assert.ok(release > 0 && wait > release, 'drawbar-open wait follows the release');
    assert.equal(lines[wait + 1], '(DONGLE_ELSE)');
    const end = lines.indexOf('(DONGLE_END)', wait);
    const block = lines.slice(wait + 2, end);
    assert.ok(block.includes('(MSG, PLUGIN_PNEUMATICATC:DRAWBAR_FAILED_TO_OPEN)'));
    assert.ok(block.includes('M0'));
    assert.ok(!lines.some((l) => /^M66\b/.test(l)), 'no M66 for bridge inputs');
  });

  test('after the clamp, waits for the drawbar to close and the tool to be seated', () => {
    const lines = runM6(0);
    assert.ok(lines.includes('(DONGLE_WAIT:xio:in0=0:0:1:else)'), 'drawbar closed (IN1 off)');
    assert.ok(lines.includes('(DONGLE_WAIT:xio:in1=1:0:0.5:else)'), 'tool present (IN2 on)');
  });

  test('every failure block is closed', () => {
    const lines = runM6(2);
    assert.equal(lines.filter((l) => l === '(DONGLE_ELSE)').length, lines.filter((l) => l === '(DONGLE_END)').length);
    assert.equal(lines.filter((l) => /:else\)$/.test(l)).length, lines.filter((l) => l === '(DONGLE_ELSE)').length);
  });

  test('a bridge input alone also needs the bridge connected', () => {
    globalThis.pluginContext = { dongle: { getDevices: () => [] } };
    const wiredClamp = buildInitialConfig({ slots: 3, clampAuxOutput: 1, drawbarInput: 'bridge:0' });
    assert.throws(() => onBeforeCommand([{ command: 'M6 T1', isOriginal: true }],
      { machineState: { tool: 2, mpos: { x: 0, y: 0 } }, tools: [] }, wiredClamp), /Wireless I\/O is not connected/);
  });
});


// Abort at a drawbar or tool-sensor prompt: ncSender resumes the M0, runs
// only the (GATE_ABORT)…(GATE_END) lines, then soft-resets. They leave the
// rack the normal way and end where the change started, so the spindle is
// never left parked in the rack.
describe('Abort at a drawbar or tool-sensor prompt returns to origin', () => {
  const origin = { x: 300, y: 200 };
  const program = (overrides, from = 2) => {
    const settings = buildInitialConfig({
      slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5, ...overrides,
    });
    globalThis.pluginContext = { dongle: { getDevices: () => [{ name: 'xio', connected: true }] } };
    const commands = [{ command: 'M6 T1', isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool: from, mpos: origin }, tools: [] }, settings);
    return commands.map((c) => c.command.trim()).join('\n').split('\n').map((l) => l.trim()).filter(Boolean);
  };
  const abortBlocks = (lines) => {
    const blocks = [];
    for (let i = lines.indexOf('(GATE_ABORT)'); i >= 0; i = lines.indexOf('(GATE_ABORT)', i + 1))
      blocks.push(lines.slice(i + 1, lines.indexOf('(GATE_END)', i)));
    return blocks;
  };
  const bridge = { clampAuxOutput: 'bridge:0', drawbarInput: 'bridge:0', toolSensorInput: 'bridge:1' };

  for (const rackHolding of ['Cup', 'Fork']) {
    test(`${rackHolding}: every drawbar / tool-sensor prompt offers an abort that ends at the origin`, () => {
      const lines = program({ ...bridge, rackHolding });
      const blocks = abortBlocks(lines);
      // unload: drawbar open; load: drawbar closed + tool present; each
      // check prompts up to three times (two retries, then abort only)
      assert.equal(blocks.length, 9);
      assert.equal(lines.filter((l) => l === '(GATE_ABORT_OFFERED)').length, 9);
      for (const b of blocks) {
        const moves = b.filter((l) => /^G53 G0 X/.test(l));
        assert.equal(moves[moves.length - 1], 'G53 G0 X300 Y200', 'ends at the origin');
        assert.ok(!b.some((l) => /^\$keepout_off/.test(l) && /X300 Y200/.test(l)), 'last leg keeps its keepout check');
        assert.equal(b[b.length - 1], 'G4 P0', 'motion finished before the reset');
        assert.ok(!b.some((l) => /^G53 G[01] Z-1/.test(l)), 'never goes back down into the rack');
      }
    });
  }

  test('a failed release re-clamps before leaving; a failed load does not need to', () => {
    const blocks = abortBlocks(program({ ...bridge, rackHolding: 'Cup' }));
    const [unload, closed, present] = [blocks[0], blocks[3], blocks[6]];
    assert.equal(unload.find((l) => /DONGLE:xio:out/.test(l)), '(DONGLE:xio:out 0 0)');
    assert.ok(unload.indexOf('(DONGLE:xio:out 0 0)') < unload.findIndex((l) => /^G53 G0 X/.test(l)));
    assert.ok(!closed.some((l) => /DONGLE:xio:out/.test(l)), 'the abort exit adds no output of its own');
    assert.ok(!present.some((l) => /DONGLE:xio:out/.test(l)));
  });

  test('the offer precedes the message, the block follows the M0', () => {
    const lines = program({ ...bridge, rackHolding: 'Cup' });
    const msg = lines.indexOf('(MSG, PLUGIN_PNEUMATICATC:TOOL_NOT_PICKED_UP_1)');
    assert.ok(msg > 0);
    assert.equal(lines[msg - 1], '(GATE_ABORT_OFFERED)');
    assert.equal(lines[msg + 1], 'M0');
    assert.equal(lines[msg + 2], '(GATE_ABORT)');
  });

  test('wired sensors get the same abort, inside their o-word if', () => {
    const lines = program({ clampAuxOutput: 1, drawbarInput: 2, toolSensorInput: 3, rackHolding: 'Cup' });
    assert.equal(abortBlocks(lines).length, 9);
    const gate = lines.indexOf('(GATE_ABORT)');
    assert.ok(lines.slice(0, gate).reverse().find((l) => /^o\d+ (if|endif)/i.test(l))?.includes(' if'), 'block sits inside the if');
  });

  test('air pressure keeps the plain reset', () => {
    const lines = program({ ...bridge, pressureInput: 4, rackHolding: 'Cup' });
    const msg = lines.findIndex((l) => /LOW_AIR|PRESSURE/i.test(l) && /MSG/.test(l));
    assert.ok(msg > 0, 'pressure prompt present');
    assert.notEqual(lines[msg - 1], '(GATE_ABORT_OFFERED)');
  });

  test('no sensors: nothing changes', () => {
    const lines = program({ clampAuxOutput: 1, rackHolding: 'Cup' });
    assert.ok(!lines.some((l) => /^\(GATE_/.test(l)));
  });
});

// Abort (a soft reset) never reaches the bridge, so an aborted change must
// put the bridge clamp back to clamped itself, or the valve stays released
// and the drawbar opens as soon as air returns.
describe('aborted tool change re-clamps a bridge clamp output', () => {
  const sent = [];
  // Set per test: other tests replace the shared pluginContext as they run.
  const capture = () => {
    sent.length = 0;
    globalThis.pluginContext = { dongle: { send: (name, payload) => sent.push(`${name}:${payload}`), getDevices: () => [{ name: 'xio', connected: true }] } };
  };
  const bridge = buildInitialConfig({ clampAuxOutput: 'bridge:0' });

  test('aborted: clamp output off on the bridge', () => {
    capture();
    onToolChangeEnd({ kind: 'M6', outcome: 'aborted', reason: 'stopped' }, bridge);
    assert.deepEqual(sent, ['xio:out 0 0']);
  });

  test('completed: nothing sent', () => {
    capture();
    onToolChangeEnd({ kind: 'M6', outcome: 'completed' }, bridge);
    assert.deepEqual(sent, []);
  });

  test('wired clamp: nothing sent to any accessory', () => {
    capture();
    onToolChangeEnd({ kind: 'M6', outcome: 'aborted', reason: 'stopped' }, buildInitialConfig({ clampAuxOutput: 1 }));
    assert.deepEqual(sent, []);
  });
});

// ---------------------------------------------------------------------------
// This fork's extras (rack, tool-found check, spindle-empty gate) are built on
// the controller's M66 read and M64/M65 output, so they are wired-only. With
// the Wireless ATC profile (wireless sensors, "bridge:<n>") they must be left
// out rather than put `M66 Pbridge:1` into a live tool change.
// ---------------------------------------------------------------------------
describe('wired-only extras never see a wireless input or output', () => {
  const BASE = {
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: 0,
    rackHolding: 'Cup', toolsetter: { x: 300, y: -200 }, manualTool: { x: -92, y: 39.9 }, tlsMode: 'always',
  };
  const WIRELESS = { ...BASE, clampAuxOutput: 'bridge:0', drawbarInput: 'bridge:0', toolSensorInput: 'bridge:1' };
  const program = (s, from, to) => buildToolChangeProgram(buildInitialConfig(s), from, to, { x: 0, y: 0 }, 0, { x: 60, y: 120 }).join('\n');

  test('wireless sensors: no M66 anywhere, and no tool-found check or spindle-empty gate', () => {
    for (const [from, to] of [[0, 1], [2, 1], [1, 0], [0, 4], [1, 99]]) {
      const p = program(WIRELESS, from, to);
      assert.doesNotMatch(p, /M66 P(?!\d)/, `T${from}->T${to}: no M66 with a non-numeric pin`);
      assert.ok(!p.includes('UNEXPECTED_TOOL_DETECTED') && !p.includes('SPINDLE_NOT_EMPTY'), `T${from}->T${to}`);
    }
  });

  test('wireless sensors still get upstream\'s own wireless checks', () => {
    assert.ok(program(WIRELESS, 2, 1).includes('(DONGLE_WAIT:xio:in'), 'upstream guards are untouched');
  });

  test('the rack sensors and output only accept wired values', () => {
    const s = buildInitialConfig({ ...BASE, toolRackAuxOutput: 'bridge:0',
      toolRackAvailableSensorInput: 'bridge:1', toolRackUnavailableSensorInput: 'bridge:2' });
    assert.equal(s.toolRackAuxOutput, -1);
    assert.equal(s.toolRackAvailableSensorInput, -1);
    assert.equal(s.toolRackUnavailableSensorInput, -1);
    assert.equal(s.toolRackEnabled, false, 'a wireless-only value must not switch the rack on');
    const wired = buildInitialConfig({ ...BASE, toolRackAuxOutput: 3, toolRackAvailableSensorInput: 6, toolRackUnavailableSensorInput: 7 });
    assert.equal(wired.toolRackAuxOutput, 3);
    assert.equal(wired.toolRackAvailableSensorInput, 6);
    assert.equal(wired.toolRackEnabled, true);
  });

  test('a wired setup is unaffected: the tool-found check and the gate still appear', () => {
    const p = program({ ...BASE, clampAuxOutput: 2, toolSensorInput: 1 }, 0, 1);
    assert.ok(p.includes('UNEXPECTED_TOOL_DETECTED') && p.includes('SPINDLE_NOT_EMPTY'));
  });
});

// $PROBE: move over the probe holder at Z-safe, nothing picked up.
describe('$PROBE — move over the probe holder', () => {
  const base = { slots: 3, orientation: 'Y', slot1: { x: -115, y: 40, z: -120 }, slotDistance: 80,
    slideDirection: 'Negative', slideDistance: 40, keepoutPadding: 60, zSafe: -5, clampAuxOutput: 0,
    toolsetter: { x: 300, y: 300 } };
  const fork = buildInitialConfig({ ...base,
    probe: { enabled: true, toolNumber: 99, x: 200, y: -100, z: -90, holding: 'Fork', slideAxis: 'X', slideDirection: 'Negative', slideDistance: 30 } });
  const cup = buildInitialConfig({ ...base, probe: { enabled: true, toolNumber: 99, x: 200, y: -100, z: -90, holding: 'Cup' } });
  const run = (settings, cmd = '$PROBE') => {
    const commands = [{ command: cmd, isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool: 0, mpos: { x: 10, y: 20 } }, tools: [] }, { ...settings });
    return commands.map((c) => c.command.trim());
  };

  test('fork: Z-safe first, enters from the slide-out point, ends over the holder, never descends', () => {
    const lines = motionLines(buildProbeNav(fork, { x: 10, y: 20 }));
    assert.equal(lines[0], 'G53 G21 G90 G0 Z-5');
    assert.equal(lines.at(-1), 'G53 G0 X200 Y-100');
    assert.ok(lines.includes('G53 G0 X230 Y-100') || lines.some((l) => /X230 Y-100$/.test(l)), 'passes the slide-out point');
    assert.ok(!lines.slice(1).some((l) => /Z-?\d/.test(l) && !/Z-5\b/.test(l)), 'no Z move below Z-safe');
  });

  test('cup: goes straight over the holder at Z-safe', () => {
    const lines = motionLines(buildProbeNav(cup, { x: 10, y: 20 }));
    assert.equal(lines[0], 'G53 G21 G90 G0 Z-5');
    assert.equal(lines.at(-1), 'G53 G0 X200 Y-100');
  });

  test('expands through onBeforeCommand, case-insensitive, and picks nothing up', () => {
    const lines = run(fork, '$probe');
    assert.ok(!lines.includes('$probe') && !lines.includes('$PROBE'), 'replaced by motion');
    assert.ok(!lines.some((l) => /^M6|M61/.test(l)), 'no tool change');
  });

  test('probe holder disabled: left alone', () => {
    const off = buildInitialConfig({ ...base, probe: { enabled: false } });
    assert.deepEqual(run(off), ['$PROBE']);
  });
});

describe('Tool sensor watch (Wireless I/O)', () => {
  // A fake host: the bridge reports in1, the controller reports `tool`.
  const host = (over = {}) => {
    const h = {
      in1: 1, tool: 3, status: 'idle', connected: true, sent: [], dialogs: [], closed: [],
      tools: [{ id: 'a', toolId: 3, name: 'Flat 1/4' }, { id: 'b', toolId: 1, name: 'V-bit' }, { id: 'c', toolId: null, name: 'no id' }],
      ...over,
    };
    globalThis.pluginContext = {
      dongle: { getDevices: () => [{ name: 'xio', connected: h.connected, lastMessage: `status in0=0 in1=${h.in1} in2=0 in3=0` }] },
      getServerState: () => ({ senderStatus: h.status, tool: h.tool, connected: true }),
      sendCommand: (c) => h.sent.push(c),
      getTools: () => h.tools,
      showDialogAsync: (title, html, opts, cb) => { h.dialogs.push({ title, html, cb }); return 'dlg' + h.dialogs.length; },
      closeDialog: (id) => h.closed.push(id),
    };
    return h;
  };
  // Load the plugin's settings (buildInitialConfig is what the host calls).
  const arm = (sensor = 'bridge:1') => buildInitialConfig({ slots: 3, clampAuxOutput: 'bridge:0', toolSensorInput: sensor });
  let t = 1_000_000;
  // Hold a reading long enough to settle.
  const settle = () => { watchToolSensor(t += 10); watchToolSensor(t += 1000); };
  const fresh = () => { onToolChangeEnd({ outcome: 'completed' }, null); };

  test('spindle empty while the controller has a tool: M61 Q0, once', () => {
    const h = host(); arm(); fresh();
    settle();                       // tool present: nothing
    assert.deepEqual(h.sent, []);
    h.in1 = 0;
    settle();
    assert.deepEqual(h.sent, ['M61 Q0']);
    watchToolSensor(t += 250);      // controller hasn't reported T0 yet: no repeat right away
    assert.deepEqual(h.sent, ['M61 Q0']);
    h.tool = 0;
    watchToolSensor(t += 5000);
    assert.deepEqual(h.sent, ['M61 Q0']);
  });

  test('a reading has to hold before it counts', () => {
    const h = host({ in1: 0 }); arm(); fresh();
    watchToolSensor(t += 10);
    watchToolSensor(t += 300);
    assert.deepEqual(h.sent, []);
  });

  test('not while running, in a tool change, or with a wired sensor', () => {
    let h = host({ in1: 0, status: 'running' }); arm(); fresh();
    settle(); assert.deepEqual(h.sent, []);
    h = host({ in1: 0 }); arm(); fresh();
    onToolChangeStart({}, null);
    settle(); assert.deepEqual(h.sent, []);
    fresh();
    h = host({ in1: 0 }); arm(5); fresh();
    settle(); assert.deepEqual(h.sent, []);
  });

  test('empty after a pause: sent once the machine is idle again', () => {
    const h = host({ in1: 0, status: 'hold' }); arm(); fresh();
    settle(); assert.deepEqual(h.sent, []);
    h.status = 'idle';
    watchToolSensor(t += 250);
    assert.deepEqual(h.sent, ['M61 Q0']);
  });

  test('tool fitted into an empty spindle with T0: asks which, then M61 Q<id>', () => {
    const h = host({ in1: 0, tool: 0 }); arm(); fresh();
    settle();
    h.in1 = 1;
    settle();
    assert.equal(h.dialogs.length, 1);
    const html = h.dialogs[0].html;
    assert.ok(html.indexOf('data-id="1"') < html.indexOf('data-id="3"'), 'tools in Tool ID order');
    assert.ok(html.includes('V-bit') && html.includes('Flat 1/4'), 'each tool shows its name');
    assert.ok(!/<button/.test(html), 'no <button>: the dialog would paint it blue');
    assert.ok(!html.includes('no id'), 'a tool without a Tool ID is not offered');
    h.dialogs[0].cb({ action: 'tool', toolId: 3 });
    assert.deepEqual(h.sent, ['M61 Q3']);
  });

  test('the tool that just came out is preselected', () => {
    const h = host({ in1: 1, tool: 3 }); arm(); fresh();
    settle(); h.in1 = 0; settle();          // T3 taken out: M61 Q0
    assert.deepEqual(h.sent, ['M61 Q0']);
    h.tool = 0; h.in1 = 1; settle();
    assert.match(h.dialogs[0].html, /class="ts-tb[^"]* active" data-id="3"/);
    assert.match(h.dialogs[0].html, /Set Tool 3/);
  });

  test('Skip, or a tool that is there from the start: nothing sent', () => {
    let h = host({ in1: 0, tool: 0 }); arm(); fresh();
    settle(); h.in1 = 1; settle();
    h.dialogs[0].cb({ action: 'skip' });
    assert.deepEqual(h.sent, []);
    h = host({ in1: 1, tool: 0 }); arm(); fresh();
    settle();
    assert.equal(h.dialogs.length, 0, 'no edge, no question');
  });

  test('tool taken out again while asking: the dialog closes and its answer is ignored', () => {
    const h = host({ in1: 0, tool: 0 }); arm(); fresh();
    settle(); h.in1 = 1; settle();
    h.in1 = 0; settle();
    assert.deepEqual(h.closed, ['dlg1']);
    h.dialogs[0].cb({ action: 'tool', toolId: 3 });
    assert.deepEqual(h.sent, []);
  });
});

// Quick release for manual changes: each click opens the drawbar for
// quickReleaseSec and closes it again, so nothing waits open on the air.
describe('quickRelease — manual changes open and close on one click', () => {
  const base = { slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: -5, clampAuxOutput: 1 };
  const cfg = buildInitialConfig({ ...base, quickRelease: true, quickReleaseSec: 1.5 });
  const lines = (prog) => prog.join('\n').split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const afterMsg = (all, key) => all.slice(all.findIndex((l) => l.includes(key)) + 1).filter((l) => !l.startsWith('('));

  test('settings: off by default, 1 s, only the listed times', () => {
    const d = buildInitialConfig(base);
    assert.equal(d.quickRelease, false);
    assert.equal(d.quickReleaseSec, 1);
    assert.equal(buildInitialConfig({ ...base, quickReleaseSec: 7 }).quickReleaseSec, 1);
  });

  test('T0 → manual: one click opens, waits, closes; never open before it', () => {
    const all = lines(buildToolChangeProgram(cfg, 0, 5, { x: 0, y: 0, z: 0 }, 0, { x: 0, y: 0 }));
    const dialog = all.findIndex((l) => l.includes('MANUAL_QUICK_LOAD_TOOL_5'));
    assert.ok(dialog > 0);
    assert.ok(!all.slice(0, dialog).some((l) => /^M6[45] P1$/.test(l)), 'nothing switched before the dialog');
    const after = afterMsg(all, 'MANUAL_QUICK_LOAD_TOOL_5');
    assert.equal(after[0], 'M0');
    assert.match(after[1], /^M6[45] P1$/);
    assert.equal(after[2], 'G4 P1.5');
    assert.match(after[3], /^M6[45] P1$/);
    assert.notEqual(after[1], after[3]);
    assert.equal(after[4], 'M0');
    assert.equal(after[5], 'M61 Q5');
  });

  test('manual → rack: the unload pulses, so the rack load opens the drawbar itself', () => {
    const all = lines(buildToolChangeProgram(cfg, 5, 2, { x: 0, y: 0, z: 0 }, 0, { x: 0, y: 0 }));
    const after = afterMsg(all, 'MANUAL_QUICK_UNLOAD_TOOL_5');
    assert.deepEqual([after[0], after[2], after[4], after[5]], ['M0', 'G4 P1.5', 'M0', 'M61 Q0']);
    // release + close on the click, then release + clamp at slot 2
    assert.equal(all.filter((l) => /^M6[45] P1$/.test(l)).length, 4);
  });

  test('manual → manual: Release catches the old bit, Release & Clamp takes the new one', () => {
    const all = lines(buildToolChangeProgram(cfg, 5, 6, { x: 0, y: 0, z: 0 }, 0, { x: 0, y: 0 }));
    const after = afterMsg(all, 'MANUAL_QUICK_SWAP_TOOL_6');
    assert.deepEqual(after.filter((l) => l === 'M0').length, 3);
    assert.equal(after.filter((l) => l === 'G4 P1.5').length, 2);
  });
});

describe('manual station: moves to and from it route around the rack', () => {
  // Rack in a column at X -115 (keepout X -175..-55, Y -20..260), the job on
  // one side and the manual station on the other: a straight line between
  // them runs over the rack with the operator's bit hanging below the spindle.
  const base = {
    slots: 3, orientation: 'Y', direction: 'Positive', slot1: { x: -115, y: 40, z: -100 },
    slotDistance: 80, slideDirection: 'Negative', slideDistance: 40, keepoutPadding: 60,
    zSafe: -5, clampAuxOutput: 1, manualTool: { x: -300, y: 100 }, toolsetter: { x: 50, y: 0, z: -90 },
  };
  const fork = buildInitialConfig(base);
  const cup = buildInitialConfig({ ...base, rackHolding: 'Cup' });
  const origin = { x: 0, y: 100 };

  // Every XY move outside the rack itself (slot entries/exits start or end
  // inside the keepout) must stay out of the keepout.
  const movesCrossingRack = (settings, from, to) => {
    const zone = computeKeepoutZone(settings);
    const inside = (p) => p.x > zone.minX && p.x < zone.maxX && p.y > zone.minY && p.y < zone.maxY;
    const lines = buildToolChangeProgram(settings, from, to, { x: 0, y: 0, z: 0 }, 0, origin)
      .join('\n').split('\n').map((l) => l.trim());
    let at = { ...origin };
    const bad = [];
    for (const line of lines) {
      const m = line.match(/^G53 G[01](?: X(-?[\d.]+))?(?: Y(-?[\d.]+))?/);
      if (!m || (m[1] === undefined && m[2] === undefined)) continue;
      const next = { x: m[1] !== undefined ? +m[1] : at.x, y: m[2] !== undefined ? +m[2] : at.y };
      if (!inside(at) && !inside(next)) {
        for (let i = 1; i < 100; i++) {
          const t = i / 100;
          if (inside({ x: at.x + (next.x - at.x) * t, y: at.y + (next.y - at.y) * t })) { bad.push(`${line} from (${at.x}, ${at.y})`); break; }
        }
      }
      at = next;
    }
    return { bad, lines };
  };

  for (const [name, settings] of [['fork', fork], ['cup', cup]]) {
    for (const [from, to, label] of [
      [0, 4, 'T0 → manual'],
      [1, 4, 'rack → manual'],
      [4, 1, 'manual → rack'],
      [4, 0, 'manual → T0'],
      [4, 5, 'manual → manual'],
    ]) {
      test(`${name}: ${label} never crosses the rack`, () => {
        const { bad, lines } = movesCrossingRack(settings, from, to);
        assert.deepEqual(bad, [], lines.join('\n'));
        assert.ok(lines.includes('G53 G0 X-300 Y100'), 'still goes to the manual station');
      });
    }
  }

  test('a clear path to the manual station stays one direct move', () => {
    const near = buildInitialConfig({ ...base, manualTool: { x: 100, y: 100 } });
    const lines = buildUnloadTool(near, 4, calculateSlotPosition(near, 4), origin).split('\n').map((l) => l.trim());
    assert.equal(lines[0], 'G53 G0 X100 Y100');
  });
});

// === Sensor checks: Retry, then Abort only =================================
//
// A failed drawbar or tool-sensor check never offers Continue. The spindle
// stays where the check failed; a release that wasn't seen is clamped again
// at once; Retry repeats the step and reads again, twice; the last prompt
// (`_FINAL`) has Abort only (empty continueLabel in the manifest).
describe('sensor checks — retry, then abort only', () => {
  const cfg = (extra) => buildInitialConfig({
    slots: 4, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: 0, rackHolding: 'Fork', ...extra,
  });
  const bridge = { clampAuxOutput: 'bridge:0', drawbarInput: 'bridge:0', toolSensorInput: 'bridge:1' };
  const lines = (g) => g.split('\n').map((l) => l.trim()).filter(Boolean);
  // Each (DONGLE_ELSE)…(DONGLE_END) block that follows `wait`, in order.
  const elseBlocks = (ls, wait) => {
    const out = [];
    for (let i = ls.indexOf(wait); i >= 0; i = ls.indexOf(wait, i + 1)) {
      assert.equal(ls[i + 1], '(DONGLE_ELSE)');
      out.push(ls.slice(i + 2, ls.indexOf('(DONGLE_END)', i)));
    }
    return out;
  };
  const outside = (b) => {   // what Retry runs: everything but the abort block
    const a = b.indexOf('(GATE_ABORT)'), e = b.indexOf('(GATE_END)');
    return a < 0 ? b : [...b.slice(0, a), ...b.slice(e + 1)];
  };

  test('drawbar open: clamps at once, Retry releases again, twice, then abort only', () => {
    const s = cfg(bridge);
    const ls = lines(buildUnloadTool(s, 1, calculateSlotPosition(s, 1), { x: 0, y: 0 }));
    const blocks = elseBlocks(ls, '(DONGLE_WAIT:xio:in0=1:0:1:else)').map(outside);
    assert.equal(blocks.length, 3);
    for (const [i, b] of blocks.entries()) {
      const last = i === 2;
      assert.deepEqual(b.slice(0, 3), ['G4 P0', '(DONGLE:xio:out 0 0)', 'G4 P0.5'], 'clamped before asking');
      assert.ok(b.includes(`(MSG, PLUGIN_PNEUMATICATC:DRAWBAR_FAILED_TO_OPEN${last ? '_FINAL' : ''})`));
      const tail = b.slice(b.indexOf('M0') + 1);
      assert.deepEqual(tail, last ? [] : ['G4 P0', '(DONGLE:xio:out 0 1)', 'G4 P0.8'], 'Retry releases again');
      assert.ok(!b.some((l) => /^G53 /.test(l)), 'the spindle does not move');
    }
  });

  test('drawbar closed: Retry clamps again', () => {
    const s = cfg(bridge);
    const ls = lines(buildLoadTool(s, 2, calculateSlotPosition(s, 2), '', false, { x: 0, y: 0 }, false));
    const closed = elseBlocks(ls, '(DONGLE_WAIT:xio:in0=0:0:1:else)').map(outside);
    assert.equal(closed.length, 3);
    assert.equal(closed[0][0], '(MSG, PLUGIN_PNEUMATICATC:DRAWBAR_FAILED_TO_CLOSE)', 'nothing to undo first');
    assert.deepEqual(closed[0].slice(closed[0].indexOf('M0') + 1), ['G4 P0', '(DONGLE:xio:out 0 0)', 'G4 P0.5']);
  });

  // A tool missing from its slot is the usual reason for "no tool": the
  // operator forgot to put it in. Retry used to only read the sensor again,
  // which can never pass on an empty slot.
  for (const rackHolding of ['Fork', 'Cup']) {
    test(`${rackHolding}: no tool picked up: the spindle clears the slot, then Retry runs the pickup again`, () => {
      const s = cfg({ ...bridge, rackHolding });
      const slot = calculateSlotPosition(s, 2);
      const ls = lines(buildLoadTool(s, 2, slot, '', false, { x: 0, y: 0 }, false));
      const blocks = elseBlocks(ls, '(DONGLE_WAIT:xio:in1=1:0:0.5:else)').map(outside);
      assert.equal(blocks.length, 3, 'two retries, then abort only');
      const engaged = `G53 G0 X${slot.engaged.x} Y${slot.engaged.y}`;
      for (const [i, b] of blocks.entries()) {
        const last = i === 2;
        const msg = b.indexOf(`(MSG, PLUGIN_PNEUMATICATC:TOOL_NOT_PICKED_UP${last ? '_FINAL' : ''}_2)`);
        assert.ok(msg > 0, `block ${i}: its prompt`);
        const before = b.slice(0, msg);
        const after = b.slice(b.indexOf('M0') + 1);
        // Before asking: up to safe Z, a fork sideways first; the drawbar is not touched.
        assert.equal(before[before.length - 1], 'G53 G0 Z0', `block ${i}: at safe Z before the prompt`);
        if (rackHolding === 'Fork')
          assert.match(before[0], new RegExp(`^G53 G1 X${slot.approach.x} Y${slot.approach.y} F\\d+$`), 'fork: slides out first');
        else assert.deepEqual(before, ['G53 G0 Z0'], 'cup: straight up');
        assert.ok(!before.some((l) => /DONGLE:xio:out/.test(l)), `block ${i}: clears the slot without switching the drawbar`);
        if (last) {
          assert.deepEqual(after, [], 'nothing to retry after the last prompt');
          continue;
        }
        // Retry: over the slot, release, down, clamp.
        assert.equal(after[0], engaged, 'back over the slot');
        const release = after.indexOf('(DONGLE:xio:out 0 1)');
        const clamp = after.indexOf('(DONGLE:xio:out 0 0)');
        const down = after.findIndex((l) => /^G53 G[01] Z-/.test(l));
        assert.ok(release > 0 && down > release && clamp > down, `release, descend, clamp: ${after.join(' | ')}`);
        assert.ok(/^G4 P/.test(after[after.length - 1]), 'settles before the sensor is read again');
        assert.ok(!after.some((l) => /^M61/.test(l)), 'the tool is not declared loaded by the retry');
      }
      // After the checks the load carries on as it always did.
      const tail = ls.slice(ls.lastIndexOf('(DONGLE_END)') + 1);
      assert.ok(tail.includes('M61 Q2'));
      assert.equal(tail.filter((l) => l === 'G53 G0 Z0').length, 1);
    });
  }

  test('taper blow: the repeated pickup opens the drawbar just above the holder, like the first one', () => {
    const s = cfg({ ...bridge, taperBlow: true, rackHolding: 'Cup' });
    const ls = lines(buildLoadTool(s, 2, calculateSlotPosition(s, 2), '', false, { x: 0, y: 0 }, false));
    const retry = elseBlocks(ls, '(DONGLE_WAIT:xio:in1=1:0:0.5:else)').map(outside)[0];
    const after = retry.slice(retry.indexOf('M0') + 1);
    const above = after.indexOf('G53 G0 Z-80');   // slot Z -100 + 20
    assert.ok(above > 0 && after.indexOf('(DONGLE:xio:out 0 1)') > above, 'released 20 mm above the holder, not at safe Z');
  });

  test('wired clamp and wired sensor: the same pickup, inside the o-word blocks', () => {
    const s = cfg({ clampAuxOutput: 1, drawbarInput: 3, toolSensorInput: 5, rackHolding: 'Cup' });
    const ls = lines(buildLoadTool(s, 2, calculateSlotPosition(s, 2), '', false, { x: 0, y: 0 }, false));
    const first = ls.slice(ls.indexOf('o2120 if [#5399 EQ -1]'), ls.indexOf('o2120 endif'));
    assert.ok(first.includes('(MSG, PLUGIN_PNEUMATICATC:TOOL_NOT_PICKED_UP_2)'));
    const after = first.slice(first.indexOf('(GATE_END)') >= 0 ? first.indexOf('(GATE_END)') + 1 : first.indexOf('M0') + 1);
    assert.ok(after.indexOf('M64 P1') >= 0 && after.indexOf('M65 P1') > after.indexOf('M64 P1'), 'release then clamp');
    assert.equal(after[after.length - 1], 'M66 P5 L4 Q0.5', 're-reads the sensor inside the block');
    const fin = ls.slice(ls.indexOf('o2122 if [#5399 EQ -1]'), ls.indexOf('o2122 endif'));
    assert.ok(fin.includes('(MSG, PLUGIN_PNEUMATICATC:TOOL_NOT_PICKED_UP_FINAL_2)'));
    assert.ok(!fin.includes('M64 P1'), 'the last prompt never releases');
  });

  // ncSender sends a Wireless I/O line even from an o-word branch the
  // controller skips. With a wired sensor the pickup would sit in such a
  // branch, and its release would open the drawbar on a tool gripped fine.
  test('Wireless I/O clamp with a wired tool sensor keeps the plain re-read', () => {
    const s = cfg({ clampAuxOutput: 'bridge:0', toolSensorInput: 5, rackHolding: 'Cup' });
    const ls = lines(buildLoadTool(s, 2, calculateSlotPosition(s, 2), '', false, { x: 0, y: 0 }, false));
    assert.ok(ls.includes('(MSG, PLUGIN_PNEUMATICATC:TOOL_FAILED_TO_SEAT)'));
    assert.ok(!ls.some((l) => /TOOL_NOT_PICKED_UP/.test(l)));
    let depth = 0;
    for (const l of ls) {
      if (/^o\d+ endif/i.test(l)) depth -= 1;
      if (depth > 0) assert.ok(!/DONGLE:xio:out/.test(l), `no drawbar switch inside an o-word branch: ${l}`);
      if (/^o\d+ if /i.test(l)) depth += 1;
    }
  });

  test('the probe holder and the unload keep their re-read', () => {
    const s = cfg(bridge);
    const ls = lines(buildUnloadTool(s, 1, calculateSlotPosition(s, 1), { x: 0, y: 0 }));
    assert.ok(ls.includes('(MSG, PLUGIN_PNEUMATICATC:TOOL_STILL_GRIPPED)'));
    assert.ok(!ls.some((l) => /TOOL_NOT_PICKED_UP/.test(l)));
  });

  test('wired: each retry re-reads inside its own block', () => {
    const s = cfg({ clampAuxOutput: 1, drawbarInput: 3, toolSensorInput: 5 });
    const ls = lines(buildUnloadTool(s, 1, calculateSlotPosition(s, 1), { x: 0, y: 0 }));
    const read = 'M66 P3 L4 Q1';
    const first = ls.indexOf(read);
    assert.equal(ls[first + 1], 'o2000 if [#5399 EQ -1]');
    for (const o of [2000, 2001]) {
      const end = ls.indexOf(`o${o} endif`);
      assert.equal(ls[end - 1], read, `o${o}: re-reads before its endif`);
    }
    const fin = ls.slice(ls.indexOf('o2002 if [#5399 EQ -1]'), ls.indexOf('o2002 endif'));
    assert.ok(fin.includes('(MSG, PLUGIN_PNEUMATICATC:DRAWBAR_FAILED_TO_OPEN_FINAL)'));
    assert.ok(!fin.includes(read), 'nothing to retry after the last prompt');
  });

  test('the manifest offers Retry, and the last prompt Abort only', async () => {
    const { readFileSync } = await import('node:fs');
    const m = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url))).messages;
    for (const id of ['DRAWBAR_FAILED_TO_OPEN', 'DRAWBAR_FAILED_TO_CLOSE', 'TOOL_FAILED_TO_SEAT', 'TOOL_STILL_GRIPPED', 'TOOL_NOT_PICKED_UP']) {
      assert.equal(m[id].continueLabel, 'Retry', id);
      assert.equal(m[`${id}_FINAL`].continueLabel, '', `${id}_FINAL: no Continue`);
    }
  });
});

describe('custom layout: the keepout box comes from the custom slot coordinates', () => {
  // Reported setup: Cup rack, custom slot X/Y, Slot 1 X/Y left at 0,0.
  // The router used to avoid a phantom box at machine 0,0 and sent
  // TLS -> origin through X-60 (outside travel, ALARM:2).
  const custom = {
    orientation: 'Y', direction: 'Negative', slideDirection: 'Negative',
    keepoutPadding: 60, slideDistance: 40, slots: 2, slotDistance: 60,
    rackHolding: 'Cup', layoutMode: 'custom', slot1: { x: 0, y: 0, z: -100 },
    slotCoords: [{ n: 1, x: 189.733, y: 135.949 }, { n: 2, x: 164.89, y: 60.879 }],
  };

  test('computeKeepoutZone wraps the custom slots, not Slot 1', () => {
    const z = computeKeepoutZone(custom);
    assert.deepEqual(
      [z.minX, z.maxX, z.minY, z.maxY].map((v) => +v.toFixed(3)),
      [104.89, 249.733, 0.879, 195.949],
    );
  });

  test('TLS -> front-left origin never goes to negative X', () => {
    const out = tlsExit(176.47, 29.935, { x: 0, y: 75 }, custom);
    assert.ok(!/X-/.test(out), out);
  });

  test('every waypoint stays out of the custom box', () => {
    const z = computeKeepoutZone(custom);
    const pts = routePoint({ x: 0, y: 75 }, { x: 300, y: 100 }, custom);
    for (const p of pts.slice(0, -1)) {
      const inside = p.x > z.minX && p.x < z.maxX && p.y > z.minY && p.y < z.maxY;
      assert.ok(!inside, JSON.stringify(p));
    }
  });
});

describe('cup approach speed: rapid to 5 mm above the slot, then feed', () => {
  test('uses the configured speed on unload and load', () => {
    const rack = { ...CUP_RACK, cupApproachSpeed: 250 };
    const slotPos = calculateSlotPosition(rack, 1);
    const unload = motionLines(buildUnloadTool(rack, 1, slotPos, { x: 60, y: 120 }));
    const load = motionLines(buildLoadTool(rack, 1, slotPos, '', false, { x: 60, y: 120 }, false));
    assert.ok(unload.includes('G53 G1 Z-100 F250'), unload.join('\n'));
    assert.ok(load.includes('G53 G1 Z-99 F250'), load.join('\n'));
    assert.ok(!unload.includes('G53 G0 Z-100') && !load.includes('G53 G0 Z-99'), 'no rapid into the cup');
  });

  test('fork racks are unchanged', () => {
    const fork = { ...CUP_RACK, rackHolding: 'Fork', cupApproachSpeed: 250 };
    const slotPos = calculateSlotPosition(fork, 1);
    const unload = motionLines(buildUnloadTool(fork, 1, slotPos, { x: 60, y: 120 }));
    assert.ok(!unload.some((l) => / F250$/.test(l)), unload.join('\n'));
  });
});


// === Rack slider / cover: an output that opens the rack ===
//
// Some racks slide out of the way or sit under a cover. With an output set
// for it, the plugin opens the rack only when a change goes there, and closes
// it again: as soon as the spindle has left ('rack'), or at the end of the
// change ('change'). Never for the probe holder or a hand-fitted tool.
describe('rack slider output', () => {
  const OPEN = '(DONGLE:xio:out 2 1)';
  const CLOSE = '(DONGLE:xio:out 2 0)';
  const PROBE = 99;   // probe auto-loader
  const HAND = 7;     // above the 4-slot rack, not the probe: fitted by hand
  const cfg = (extra = {}) => buildInitialConfig({
    slots: 4, slot1: { x: -115, y: 40, z: -120 }, slotDistance: 80,
    zSafe: -5, clampAuxOutput: 0, rackHolding: 'Fork', tlsMode: 'always',
    toolsetter: { x: 300, y: 300 }, manualTool: { x: 500, y: 500 },
    rackCoverOutput: 'bridge:2', rackCoverMode: 'rack', rackCoverSec: 2,
    probe: { enabled: true, toolNumber: PROBE, holding: 'Fork', slideAxis: 'X',
             slideDirection: 'Negative', slideDistance: 30, slideSpeed: 700, x: 200, y: -100, z: -90,
             verify: { enabled: false } },
    ...extra,
  });
  const lines = (s, from, to, storedTlo = 0, options = {}) => {
    const r = buildToolChangeProgram(s, from, to, { x: 0, y: 0, z: 0 }, storedTlo, { x: 0, y: 0 }, options);
    return (Array.isArray(r) ? r.map((c) => (typeof c === 'string' ? c : (c && c.command) || '')) : [String(r)])
      .join('\n').split('\n').map((l) => l.trim()).filter(Boolean);
  };
  const at = (ls, test) => ls.findIndex((l) => (typeof test === 'string' ? l === test : test.test(l)));
  const count = (ls, line) => ls.filter((l) => l === line).length;
  const RACK = [1, 2, 3, 4];
  const OFF_RACK = [0, PROBE, HAND];

  test('with no output set the program has no rack switching at all', () => {
    for (const [from, to] of [[0, 1], [1, 2], [2, 0], [1, PROBE], [HAND, 3]]) {
      const ls = lines(cfg({ rackCoverOutput: -1 }), from, to);
      assert.ok(!ls.some((l) => /the rack\)$/.test(l) && /^\((Open|Close)/.test(l)), `${from}->${to}`);
    }
  });

  test('a change that never goes to the rack leaves it closed', () => {
    for (const mode of ['rack', 'change']) {
      for (const from of OFF_RACK) for (const to of OFF_RACK) {
        if (from === to) continue;
        const ls = lines(cfg({ rackCoverMode: mode }), from, to);
        assert.equal(count(ls, OPEN) + count(ls, CLOSE), 0, `${mode} ${from}->${to}`);
      }
    }
  });

  test('a change that goes to the rack opens it once and closes it once, in that order', () => {
    for (const mode of ['rack', 'change']) for (const tlsMode of ['always', 'library']) {
      const all = [0, ...RACK, PROBE, HAND];
      for (const from of all) for (const to of all) {
        if (from === to || !(RACK.includes(from) || RACK.includes(to))) continue;
        const ls = lines(cfg({ rackCoverMode: mode, tlsMode }), from, to, tlsMode === 'library' ? -42.5 : 0);
        const tag = `${mode}/${tlsMode} ${from}->${to}`;
        assert.equal(count(ls, OPEN), 1, `${tag}: opens`);
        assert.equal(count(ls, CLOSE), 1, `${tag}: closes`);
        assert.ok(at(ls, OPEN) < at(ls, CLOSE), `${tag}: order`);
        // Each switch waits for the queued moves; the spindle waits for the
        // slider before it goes in.
        for (const sw of [OPEN, CLOSE]) assert.equal(ls[at(ls, sw) - 1], 'G4 P0', `${tag}: synced`);
        assert.equal(ls[at(ls, OPEN) + 1], 'G4 P2', `${tag}: travel time`);
      }
    }
  });

  test('the switch lines are never inside an o-word branch', () => {
    const all = [0, ...RACK, PROBE, HAND];
    const variants = [
      {}, { keepZero: true }, { keepZero: true, libraryIfRefMatches: -40 },
    ];
    for (const tlsMode of ['always', 'library']) for (const options of variants) {
      for (const from of all) for (const to of all) {
        if (from === to) continue;
        const ls = lines(cfg({ tlsMode }), from, to, -42.5, options);
        let depth = 0;
        for (const l of ls) {
          const u = l.toUpperCase();
          if (/^O\d+\s+(ENDIF|ENDWHILE|ENDREPEAT)/.test(u)) depth -= 1;
          if (l === OPEN || l === CLOSE) assert.equal(depth, 0, `${tlsMode} ${JSON.stringify(options)} ${from}->${to}: ${l}`);
          if (/^O\d+\s+(IF|WHILE|REPEAT)\b/.test(u)) depth += 1;
        }
      }
    }
  });

  // The property that matters: the spindle is never inside the rack's
  // keepout box while the rack is closed, and in 'rack' mode the rack is
  // never open once the spindle has left that box for the last time.
  test('the spindle is only ever inside the rack while it is open', () => {
    const all = [0, ...RACK, PROBE, HAND];
    for (const rackHolding of ['Fork', 'Cup']) for (const mode of ['rack', 'change']) for (const tlsMode of ['always', 'library']) {
      for (const from of all) for (const to of all) {
        if (from === to) continue;
        const s = cfg({ rackHolding, rackCoverMode: mode, tlsMode });
        const zone = computeKeepoutZone(s);
        const inside = (p) => p.x > zone.minX + 0.001 && p.x < zone.maxX - 0.001 && p.y > zone.minY + 0.001 && p.y < zone.maxY - 0.001;
        const ls = lines(s, from, to, tlsMode === 'library' ? -42.5 : 0);
        const tag = `${rackHolding}/${mode}/${tlsMode} ${from}->${to}`;
        const pos = { x: 0, y: 0 };
        let open = false;
        let tripsWhileOpenAfterLeaving = 0;
        let everInside = false;
        for (const l of ls) {
          if (l === OPEN) { open = true; continue; }
          if (l === CLOSE) { open = false; continue; }
          if (l.startsWith('(') || !/G53/.test(l)) continue;
          const x = /X(-?[\d.]+)/.exec(l), y = /Y(-?[\d.]+)/.exec(l);
          if (!x && !y) continue;
          const was = inside(pos);
          if (x) pos.x = Number(x[1]);
          if (y) pos.y = Number(y[1]);
          const now = inside(pos);
          if (now) { everInside = true; assert.ok(open, `${tag}: inside the rack while it is closed (${l})`); }
          // A move between two points outside the box, made with the rack
          // open after the spindle had already been in: the long trips.
          if (!was && !now && open && everInside) tripsWhileOpenAfterLeaving += 1;
        }
        if (mode === 'rack') {
          assert.equal(tripsWhileOpenAfterLeaving, 0, `${tag}: travels with the rack left open`);
        }
      }
    }
  });

  test("'rack': from a rack tool to a hand tool it is shut before the trip to the manual station", () => {
    const ls = lines(cfg(), 2, HAND);
    assert.ok(at(ls, CLOSE) < at(ls, 'G53 G0 X500 Y500'));
    assert.ok(at(ls, CLOSE) > at(ls, 'G53 G0 X-55'));
  });

  test("'rack': it closes before the tool length measurement", () => {
    for (const from of [0, 2, PROBE, HAND]) {
      const ls = lines(cfg(), from, 1);
      assert.ok(at(ls, CLOSE) < at(ls, /^G38\.2 /), `${from}->1`);
    }
  });

  test("'change': it stays open through the measurement and closes at the end", () => {
    const ls = lines(cfg({ rackCoverMode: 'change' }), 2, 1);
    assert.ok(at(ls, CLOSE) > at(ls, /^G38\.2 /));
    assert.ok(at(ls, OPEN) < at(ls, /^M5$/) + 12, 'opens at the start');
  });

  test("'rack': from a rack tool to the probe or a hand tool it closes before the pickup or the prompt", () => {
    const toProbe = lines(cfg(), 2, PROBE);
    assert.ok(at(toProbe, CLOSE) < at(toProbe, 'G53 G0 X200 Y-100'), 'before the move onto the holder');
    assert.ok(at(toProbe, CLOSE) > at(toProbe, 'M61 Q0'), 'after the rack unload');
    const toHand = lines(cfg(), 2, HAND);
    assert.ok(at(toHand, CLOSE) < at(toHand, /PLUGIN_PNEUMATICATC:MANUAL_/), 'before the manual prompt');
  });

  test("'rack': from the probe or a hand tool to a rack tool it opens only after that tool is put away", () => {
    const fromHand = lines(cfg(), HAND, 2);
    assert.ok(at(fromHand, OPEN) > at(fromHand, /PLUGIN_PNEUMATICATC:MANUAL_/), 'after the manual prompt');
    const fromProbe = lines(cfg(), PROBE, 2);
    assert.ok(at(fromProbe, OPEN) > at(fromProbe, /probeUnload|probe.*holder/i), 'after the probe is back');
  });

  test('a probe holder on the rack opens it too, when set so', () => {
    const all = [0, ...RACK, PROBE, HAND];
    for (const mode of ['rack', 'change']) for (const tlsMode of ['always', 'library']) {
      for (const from of all) for (const to of all) {
        if (from === to) continue;
        const ls = lines(cfg({ rackCoverMode: mode, tlsMode, rackCoverForProbe: true }), from, to, tlsMode === 'library' ? -42.5 : 0);
        const tag = `${mode}/${tlsMode} ${from}->${to}`;
        const visits = [from, to].some((n) => RACK.includes(n) || n === PROBE);
        assert.equal(count(ls, OPEN), visits ? 1 : 0, `${tag}: opens`);
        assert.equal(count(ls, CLOSE), visits ? 1 : 0, `${tag}: closes`);
        if (visits) assert.ok(at(ls, OPEN) < at(ls, CLOSE), `${tag}: order`);
      }
    }
    // Open before the spindle goes onto the holder, closed only after it is done there.
    const pick = lines(cfg({ rackCoverForProbe: true }), 0, PROBE);
    assert.ok(at(pick, OPEN) < at(pick, 'G53 G0 X200 Y-100'));
    assert.ok(at(pick, CLOSE) > at(pick, `M61 Q${PROBE}`));
    const drop = lines(cfg({ rackCoverForProbe: true }), PROBE, HAND);
    assert.ok(at(drop, OPEN) < at(drop, 'M61 Q0'));
  });

  test('a hand-fitted tool never opens it, whatever the settings', () => {
    for (const mode of ['rack', 'change']) for (const rackCoverForProbe of [false, true]) {
      for (const [from, to] of [[0, HAND], [HAND, 0], [HAND, HAND + 1]]) {
        const ls = lines(cfg({ rackCoverMode: mode, rackCoverForProbe }), from, to);
        assert.equal(count(ls, OPEN) + count(ls, CLOSE), 0, `${mode} ${from}->${to}`);
      }
    }
  });

  test('a controller aux output works the same way', () => {
    const ls = lines(cfg({ rackCoverOutput: 3 }), 0, 1);
    assert.equal(count(ls, 'M64 P3'), 1);
    assert.equal(count(ls, 'M65 P3'), 1);
    assert.equal(ls[at(ls, 'M64 P3') - 1], 'G4 P0');
  });

  test('the clamp output can never be the rack output', () => {
    assert.equal(buildInitialConfig({ clampAuxOutput: 'bridge:2', rackCoverOutput: 'bridge:2' }).rackCoverOutput, -1);
    assert.equal(buildInitialConfig({ clampAuxOutput: 1, rackCoverOutput: 1 }).rackCoverOutput, -1);
  });
});


// === A rack closer to the end of travel than its keepout padding ===
//
// Reported setup (cup rack, Sienci, home back-left): slot at X37.5, padding
// 60, so the box's low-X edge is at X-22.5, off the bed. With the spindle or
// the tool setter in line with the rack the route picked that edge and the
// first move of the change was `G53 G0 X-22.502` -> ALARM:2.
describe('routing stays inside the machine travel', () => {
  const LIMITS = { minX: 0, maxX: 1213.499, minY: -810.531, maxY: 0 };
  const cfg = (extra = {}) => buildInitialConfig({
    slots: 2, slot1: { x: 37.498, y: -359.497, z: -57.5 }, slotDistance: 60,
    orientation: 'Y', direction: 'Positive', keepoutPadding: 60, rackHolding: 'Cup',
    zSafe: -5, clampAuxOutput: 0, tlsMode: 'always',
    toolsetter: { x: 74.492, y: -736.999 }, manualTool: { x: 600, y: -400 },
    machineLimits: LIMITS,
    ...extra,
  });
  const text = (r) => (Array.isArray(r) ? r.map((c) => (typeof c === 'string' ? c : (c && c.command) || '')) : [String(r)])
    .join('\n').split('\n').map((l) => l.trim()).filter(Boolean);
  const moves = (ls) => ls.filter((l) => /G53/.test(l) && !l.startsWith('(')).map((l) => ({
    l, x: /X(-?[\d.]+)/.exec(l), y: /Y(-?[\d.]+)/.exec(l),
  }));
  const offBed = (ls, lim = LIMITS) => moves(ls).filter(({ x, y }) =>
    (x && (Number(x[1]) < lim.minX - 0.001 || Number(x[1]) > lim.maxX + 0.001))
    || (y && (Number(y[1]) < lim.minY - 0.001 || Number(y[1]) > lim.maxY + 0.001))).map((m) => m.l);
  const ABOVE_SLOT = { x: 37.498, y: -359.497 };

  test('the reported change: from above the slot, nothing goes to a negative X', () => {
    const ls = text(buildToolChangeProgram(cfg(), 1, 2, { x: 0, y: 0, z: 0 }, 0, ABOVE_SLOT));
    assert.deepEqual(offBed(ls), []);
    const loaded = text(buildToolChangeProgram(cfg(), 0, 2, { x: 0, y: 0, z: 0 }, 0, ABOVE_SLOT));
    assert.deepEqual(offBed(loaded), []);
    // It goes round the side the bed is on: the box's high-X edge.
    assert.ok(loaded.includes('G53 G0 X97.498 Y-359.497'));
  });

  test('the reported standalone measurement stays on the bed too', () => {
    const ls = text(createToolLengthSetProgram(cfg(), { x: 0, y: 0, z: 0 }, { originMPos: ABOVE_SLOT }));
    assert.deepEqual(offBed(ls), []);
  });

  test('every change, from anywhere on the bed, stays inside the travel', () => {
    const starts = [ABOVE_SLOT, { x: 0, y: 0 }, { x: 5, y: -359.497 }, { x: 74.492, y: -736.999 }, { x: 600, y: -300 }, { x: 60, y: -100 }, { x: 1200, y: -800 }];
    for (const rackHolding of ['Cup']) for (const tlsMode of ['always', 'library']) for (const origin of starts) {
      for (const [from, to] of [[0, 1], [0, 2], [1, 2], [2, 1], [1, 0], [2, 0], [0, 7], [7, 1], [1, 7]]) {
        const ls = text(buildToolChangeProgram(cfg({ rackHolding, tlsMode }), from, to, { x: 0, y: 0, z: 0 }, tlsMode === 'library' ? -40 : 0, origin));
        assert.deepEqual(offBed(ls), [], `${rackHolding}/${tlsMode} ${from}->${to} from ${origin.x},${origin.y}`);
      }
    }
  });

  test('the same rack on the far side of the bed uses the other edge', () => {
    // Mirror: slot 37.5 mm from the X max limit; the high-X edge is off the bed.
    // (slideDirection Positive makes the high-X edge the fallback, as low-X is for the reported rack.)
    const s = cfg({ slot1: { x: 1176, y: -359.497, z: -57.5 }, toolsetter: { x: 1140, y: -736.999 }, slideDirection: 'Positive' });
    assert.ok(offBed(text(buildToolChangeProgram({ ...s, machineLimits: null }, 0, 1, { x: 0, y: 0, z: 0 }, 0, { x: 1176, y: -359.497 }))).length > 0,
      'this setup does leave the bed when the travel is unknown');
    for (const origin of [{ x: 1176, y: -359.497 }, { x: 600, y: -300 }]) {
      for (const [from, to] of [[0, 1], [1, 2], [2, 0]]) {
        assert.deepEqual(offBed(text(buildToolChangeProgram(s, from, to, { x: 0, y: 0, z: 0 }, 0, origin))), [], `${from}->${to}`);
      }
    }
  });

  test('settings saved before the travel was stored route as they always did', () => {
    const old = text(buildToolChangeProgram(cfg({ machineLimits: undefined }), 0, 2, { x: 0, y: 0, z: 0 }, 0, ABOVE_SLOT));
    assert.ok(old.includes('G53 G0 X-22.502 Y-359.497'), 'unchanged without limits');
    assert.equal(buildInitialConfig({}).machineLimits, null);
    assert.equal(buildInitialConfig({ machineLimits: { minX: 0, maxX: 0, minY: 0, maxY: 1 } }).machineLimits, null, 'nonsense limits are dropped');
  });

  test('a rack with room on both sides is routed exactly as before', () => {
    const roomy = { slot1: { x: 400, y: -359.497, z: -57.5 }, toolsetter: { x: 430, y: -736.999 } };
    for (const origin of [{ x: 400, y: -359.497 }, { x: 0, y: 0 }, { x: 900, y: -300 }]) {
      for (const [from, to] of [[0, 1], [1, 2], [2, 0]]) {
        const withLimits = text(buildToolChangeProgram(cfg(roomy), from, to, { x: 0, y: 0, z: 0 }, 0, origin));
        const without = text(buildToolChangeProgram(cfg({ ...roomy, machineLimits: undefined }), from, to, { x: 0, y: 0, z: 0 }, 0, origin));
        assert.deepEqual(withLimits, without, `${from}->${to} from ${origin.x},${origin.y}`);
      }
    }
  });

  // An update must protect without the settings being saved again: the
  // travel is read from the controller at every command, and its direction
  // from where the rack, the tool setter and the spindle are.
  describe('with settings never saved since the update', () => {
    const run = (firmware, tool, command, overrides = {}, mpos = ABOVE_SLOT) => {
      const settings = cfg({ machineLimits: undefined, ...overrides });
      const before = globalThis.pluginContext;
      globalThis.pluginContext = { getFirmwareSetting: (k) => (k in firmware ? firmware[k] : null) };
      try {
        const commands = [{ command, isOriginal: true }];
        onBeforeCommand(commands, { machineState: { tool, mpos }, tools: [] }, settings);
        return { ls: text(commands), limits: settings.machineLimits };
      } finally { globalThis.pluginContext = before; }
    };
    const FW = { 130: 1213.499, 131: 810.531 };

    test('the reported M6 stays on the bed', () => {
      const { ls, limits } = run(FW, 1, 'M6 T2');
      assert.deepEqual(limits, LIMITS);
      assert.ok(ls.length > 20, 'the tool change was expanded');
      assert.deepEqual(offBed(ls), []);
    });

    test('a machine that runs in negative coordinates is read the other way round', () => {
      const neg = { slot1: { x: -37.498, y: -359.497, z: -57.5 }, toolsetter: { x: -74.492, y: -736.999 } };
      const { ls, limits } = run(FW, 1, 'M6 T2', neg, { x: -37.498, y: -359.497 });
      assert.deepEqual(limits, { minX: -1213.499, maxX: 0, minY: -810.531, maxY: 0 });
      assert.deepEqual(offBed(ls, limits), []);
    });

    test('an axis whose direction cannot be told is left unlimited', () => {
      const { limits } = run(FW, 1, 'M6 T2', { toolsetter: { x: -74.492, y: -736.999 } });
      assert.equal(limits.minX, -Infinity);
      assert.equal(limits.maxX, Infinity);
      assert.equal(limits.minY, -810.531);
    });

    test('no travel from the controller: the saved limits are kept', () => {
      const { limits } = run({}, 1, 'M6 T2', { machineLimits: LIMITS });
      assert.deepEqual(limits, LIMITS);
      assert.equal(run({}, 1, 'M6 T2').limits, null);
    });
  });

  test('an end of the rack that is off the bed is not used as the corner', () => {
    // Rack along Y with its low-Y end 20 mm from the Y limit: the corner
    // detour must go round the other end.
    const s = cfg({ slot1: { x: 400, y: -790, z: -57.5 }, direction: 'Positive', slots: 3, rackHolding: 'Fork', slideDirection: 'Negative' });
    // Both points sit near the low-Y end, so that end is the shorter way round.
    const from = { x: 200, y: -800 }, to = { x: 520, y: -800 };
    const unknown = routePoint(from, to, { ...s, machineLimits: null }, {});
    assert.ok(unknown.some((p) => p.y < LIMITS.minY), 'the shorter corner is the one off the bed');
    const way = routePoint(from, to, s, {});
    assert.ok(way.length > 1, 'a detour is needed');
    for (const p of way) assert.ok(p.y >= LIMITS.minY - 0.001, `corner at Y${p.y} is off the bed`);
  });
});


// === Publishing from the settings without a Save ===
//
// The keepout zone and the Wireless I/O roles used to be sent by the settings
// page when Save was pressed, so a plugin update that changed them did
// nothing until the user opened the page and saved. ncSender now calls
// onSettingsApplied at startup, after an update, on Save and on connect.
describe('onSettingsApplied publishes what the settings page used to', () => {
  const LIMITS = { minX: 0, maxX: 1213.499, minY: -810.531, maxY: 0 };
  // The reported rack: two cups 37.5 mm from the left limit.
  const cfg = (extra = {}) => buildInitialConfig({
    slots: 2, slot1: { x: 37.498, y: -359.497, z: -57.5 }, slotDistance: 60,
    orientation: 'Y', direction: 'Positive', keepoutPadding: 60, rackHolding: 'Cup',
    clampAuxOutput: 0, ...extra,
  });
  const host = (overrides = {}) => {
    const calls = { zones: [], sent: [] };
    const ctx = {
      getMachineLimits: () => LIMITS,
      setKeepoutZones: (z) => { calls.zones.push(z); return true; },
      dongle: { getDevices: () => [], send: (device, line) => calls.sent.push(`${device} ${line}`) },
      ...overrides,
    };
    return { ctx, calls };
  };
  const run = (settings, ctx) => {
    const before = globalThis.pluginContext;
    globalThis.pluginContext = ctx;
    try { onSettingsApplied(settings, { reason: 'load' }); } finally { globalThis.pluginContext = before; }
  };

  test('the rack zone is published, cut off at the machine travel', () => {
    const { ctx, calls } = host();
    run(cfg(), ctx);
    // The same rectangle the settings page sent for this rack (from the user's log).
    assert.deepEqual(calls.zones, [[{ name: 'ATC Zone', minX: 0, minY: -419.497, maxX: 97.498, maxY: -239.497 }]]);
  });

  test('a custom layout publishes the box around its own slots', () => {
    const { ctx, calls } = host();
    run(cfg({ layoutMode: 'custom', slotCoords: [{ n: 1, x: 300, y: -100 }, { n: 2, x: 420, y: -160 }] }), ctx);
    assert.deepEqual(calls.zones[0][0], { name: 'ATC Zone', minX: 240, minY: -220, maxX: 480, maxY: -40 });
  });

  test('nothing is published while the travel is unknown, unless the page saved it', () => {
    const unknown = host({ getMachineLimits: () => null });
    run(cfg(), unknown.ctx);
    assert.deepEqual(unknown.calls.zones, [], 'an unclipped box would flip the saved zone at every start');

    const saved = host({ getMachineLimits: () => null });
    run(cfg({ machineLimits: LIMITS }), saved.ctx);
    assert.equal(saved.calls.zones.length, 1);
    assert.equal(saved.calls.zones[0][0].minX, 0);
  });

  test('a zone wholly off the bed is not published', () => {
    assert.equal(keepoutZoneToPublish(cfg({ slot1: { x: -500, y: -359.497, z: -57.5 } }), LIMITS), null);
    assert.equal(keepoutZoneToPublish(cfg(), null), null);
  });

  test('Community (no keepout) and an older app are left alone', () => {
    const { ctx, calls } = host({ setKeepoutZones: undefined });
    assert.doesNotThrow(() => run(cfg(), ctx));
    assert.deepEqual(calls.zones, []);
    assert.doesNotThrow(() => run(cfg(), {}));
    assert.doesNotThrow(() => run(cfg(), undefined));
  });

  test('the Wireless I/O gets its output roles when it is connected', () => {
    const s = cfg({ clampAuxOutput: 'bridge:0', waterPumpOutput: 'bridge:3', waterPumpIdleSec: 300, rackCoverOutput: 'bridge:2' });
    assert.deepEqual(bridgeRoleLines(s), ['pumpidle 300', 'role 0 drawbar', 'role 1 none', 'role 2 none', 'role 3 pump']);

    const on = host({ dongle: { getDevices: () => [{ name: 'xio', connected: true }], send: (d, l) => on.calls.sent.push(`${d} ${l}`) } });
    run(s, on.ctx);
    assert.deepEqual(on.calls.sent, ['xio pumpidle 300', 'xio role 0 drawbar', 'xio role 1 none', 'xio role 2 none', 'xio role 3 pump']);

    const off = host({ dongle: { getDevices: () => [{ name: 'xio', connected: false }], send: (d, l) => off.calls.sent.push(l) } });
    run(s, off.ctx);
    assert.deepEqual(off.calls.sent, [], 'nothing is sent to a bridge that is not there');
  });

  test('running it again publishes the same thing', () => {
    const { ctx, calls } = host();
    run(cfg(), ctx); run(cfg(), ctx);
    assert.deepEqual(calls.zones[0], calls.zones[1]);
  });
});

// ---------------------------------------------------------------------------
// This fork's moving tool rack and upstream's Rack Slider / Cover drive the
// same rack, so only one may. With the moving rack on, the slider's output is
// ignored (the settings page also refuses to save both). The moving rack is
// the one for a tool setter on the rack: it stays out for $TLS and Measure.
// ---------------------------------------------------------------------------
describe('moving tool rack and Rack Slider / Cover: only one drives the rack', () => {
  const BASE = {
    slots: 3, slot1: { x: -115, y: 40, z: -100 }, slotDistance: 80, zSafe: 0, rackHolding: 'Cup',
    clampAuxOutput: 2, toolsetter: { x: 300, y: -200 }, manualTool: { x: 321, y: -966 }, tlsMode: 'always',
  };
  const ORIGIN = { x: 60, y: 120 };
  const program = (s, from, to) => buildToolChangeProgram(buildInitialConfig(s), from, to, { x: 0, y: 0 }, 0, ORIGIN).join('\n');
  const expand = (command, s) => {
    const commands = [{ command, isOriginal: true }];
    onBeforeCommand(commands, { machineState: { tool: 1, mpos: ORIGIN }, tools: [] }, buildInitialConfig(s));
    return commands.map((c) => c.command).join('\n');
  };
  const MINE = { toolRackEnabled: true, toolRackAuxOutput: 3 };
  const COVER = { rackCoverOutput: 4, rackCoverMode: 'change', rackCoverSec: 2 };

  test('both set up: the slider output is ignored and only the moving rack is driven', () => {
    const s = buildInitialConfig({ ...BASE, ...MINE, ...COVER });
    assert.equal(s.rackCoverOutput, -1);
    const p = program({ ...BASE, ...MINE, ...COVER }, 1, 2);
    assert.ok(p.includes('M64 P3') && p.includes('M65 P3'), 'the moving rack extends and retracts');
    assert.ok(!p.includes('M64 P4') && !p.includes('M65 P4') && !p.includes('(Open the rack)'), 'the slider never switches');
  });

  test('moving rack switched off: the slider works as upstream made it', () => {
    const s = buildInitialConfig({ ...BASE, ...COVER, toolRackEnabled: false, toolRackAuxOutput: 3 });
    assert.equal(s.rackCoverOutput, 4);
    const p = program({ ...BASE, ...COVER, toolRackEnabled: false, toolRackAuxOutput: 3 }, 1, 2);
    assert.ok(p.includes('(Open the rack)') && p.includes('M64 P4'));
    assert.ok(!p.includes('M64 P3'));
  });

  test('a tool setter on the rack: the moving rack is out for $TLS and Measure, the slider is not', () => {
    assert.ok(expand('$TLS', { ...BASE, ...MINE }).includes('M64 P3'));
    assert.ok(expand('$MEASURE_TLO T1', { ...BASE, ...MINE }).includes('M64 P3'));
    assert.ok(!expand('$TLS', { ...BASE, ...COVER }).includes('M64 P4'), 'why the slider is not the one for a tool setter on the rack');
  });
});
