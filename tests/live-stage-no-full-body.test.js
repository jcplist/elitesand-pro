'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const noop = () => {};

function makeSyntheticTrackSource(duration = 120) {
  const bpm = 128;
  const beat = 60 / bpm;
  const beats = [];
  for (let t = 0; t <= duration; t += beat) beats.push(+t.toFixed(3));
  const rate = 20;
  const energy = [];
  // Sculpt energy to trigger intro, verse, pre_chorus, chorus, interlude, ochisabi, bridge, final chorus, outro.
  for (let i = 0; i < duration * rate; i++) {
    const t = i / rate;
    let e = 120;
    if (t < 8) e = 90;
    else if (t < 24) e = 135;
    else if (t < 36) e = 150 + (t - 24) * 5;
    else if (t < 56) e = 225;
    else if (t < 66) e = 210;
    else if (t < 76) e = 115; // quiet ochisabi / drop
    else if (t < 86) e = 130; // bridge
    else if (t < 110) e = 235; // climax chorus
    else e = 100;
    energy.push(e);
  }
  const lyrics = [];
  const phrases = [
    [10, '第一段歌詞開唱'], [14, '慢慢走進旋律裡'], [18, '夜色灑在舞台邊'], [22, '微風吹過眼前'],
    [25, '節奏開始往上推'], [29, '心跳跟著鼓點跳'], [33, '準備迎向副歌前'],
    [37, '副歌全力釋放光芒'], [41, '燈海在前方閃耀'], [45, '聲音傳遍每個角落'], [49, '這刻不需要保留'], [53, '繼續唱到最高處'],
    [68, '靜下來再唱一次副歌'], [72, '只留清澈呼吸與光'],
    [77, '橋段轉折緩緩鋪陳'], [82, '回望一路走來的歌'],
    [87, '副歌全力釋放光芒'], [91, '燈海在前方閃耀'], [95, '聲音傳遍每個角落'], [99, '全場一起大合唱'], [104, '最後高潮不落幕'],
  ];
  for (const [sec, text] of phrases) {
    lyrics.push({ time: sec * 1000, text, duration: 2800 });
  }
  return {
    lyrics,
    beatmap: {
      duration,
      bpm,
      energyRate: rate,
      energy,
      beats,
      sections: [
        { start: 0, end: 8, label: 'intro' },
        { start: 8, end: 24, label: 'verse' },
        { start: 24, end: 36, label: 'pre_chorus' },
        { start: 36, end: 56, label: 'chorus' },
        { start: 56, end: 66, label: 'interlude' },
        { start: 66, end: 76, label: 'ochisabi' },
        { start: 76, end: 86, label: 'bridge' },
        { start: 86, end: 110, label: 'chorus' },
        { start: 110, end: duration, label: 'outro' },
      ],
    },
  };
}

function createFullDirectorContext() {
  const notices = [];
  const domNodes = new Map();
  const makeNode = (id = '') => ({
    id,
    value: '',
    textContent: '',
    disabled: false,
    hidden: false,
    paused: true,
    currentTime: 0,
    options: [],
    children: [],
    dataset: {},
    style: {},
    classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
    setAttribute: noop,
    getAttribute: () => null,
    addEventListener: noop,
    append(...items) { this.children.push(...items); },
    add(o) { this.options.push(o); },
    close: noop,
  });
  const $ = (id) => {
    if (!domNodes.has(id)) domNodes.set(id, makeNode(id));
    return domNodes.get(id);
  };
  const ctx = {
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    RegExp,
    JSON,
    URLSearchParams,
    Error,
    TypeError,
    performance: { now: () => 1000 },
    console,
    $,
    document: {
      getElementById: $,
      body: makeNode('body'),
      documentElement: makeNode('html'),
      createElement: () => makeNode(),
      addEventListener: noop,
    },
    params: new URLSearchParams(),
    notice: (msg) => notices.push(msg),
    notices,
    spatialLetters: new Set(['kinetic', 'ribbon', 'marquee']),
    LiveLighting: {
      rig: {
        tidal: { truss: [0, 8, -4] },
        celestia: { truss: [0, 9, -4] },
        philharmonic: { truss: [0, 8, -4] },
        studio: {},
      },
      timeline: () => ({
        events: [
          { effect: 'whiteMatrix', start: 40, end: 46 },
          { effect: 'eclipsePillars', start: 90, end: 98 },
          { effect: 'iceLattice', start: 58, end: 64 },
        ],
      }),
      score: () => ({ beams: [] }),
      hasLaserPass: () => true,
    },
    editFor: () => null,
    setMacro: noop,
    takeover: noop,
    syncControls: noop,
    syncWallControls: noop,
    resolveShowWall: noop,
    arrange: noop,
    prepareShow: noop,
    dispatch: {},
    layers: { index: 0, auxPG: '', auxPV: '', me: { src: [0, 1, 2, 3], mode: 'split' }, fx: [{ src: 2, value: 0 }], next: [true, true] },
    session: { play: null },
    frameLook: {},
    stageClearance: { tidal: [12, 14, 18], celestia: [14, 16, 20], philharmonic: [12, 14, 18], studio: [8, 8, 12] },
    venueMargin: 0.4,
    cameraInVenue: (pose) => ({ ...pose }),
    mountedFrame: (rig, u) => ctx.interp(rig, u),
    pulseSetting: () => 'auto',
    makeShow: () => {},
    follow: () => {},
    sin: Math.sin,
    cos: Math.cos,
    PI: Math.PI,
    abs: Math.abs,
    sqrt: Math.sqrt,
    exp: Math.exp,
    pow: Math.pow,
    hypot: Math.hypot,
    tau: Math.PI * 2,
    rad: Math.PI / 180,
    clamp: (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x)),
    mix: (a, b, k) => a + (b - a) * k,
    blend: (a, b, k) => a.map((n, i) => n + (b[i] - n) * k),
    mul: (a, k) => a.map((n) => n * k),
    smooth: (a, b, x) => {
      const u = Math.max(0, Math.min(1, (x - a) / (b - a)));
      return u * u * (3 - 2 * u);
    },
    ArenaLD: { looks: [], accents: [], gobos: [], fans: [], banks: {}, supports: () => true },
    downstagePorts: {},
    typeChoices: [['auto', '自動']],
    wallChoices: [['auto', '自動']],
    lightChoices: [['auto', '依舞台']],
    stageBurstSeconds: () => 1,
    LiveVJ: { current: () => 'off' },
    scenery: null,
    cuesByTime: new Map(),
    saveScore: () => {},
    paintCues: () => {},
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);

  const engineFiles = [
    'live-stage/engine/world.js',
    'live-stage/engine/sets.js',
    'live-stage/engine/meter.js',
    'live-stage/engine/timing.js',
    'live-stage/engine/moves.js',
    'live-stage/engine/optics.js',
    'live-stage/engine/rig.js',
    'live-stage/engine/portraits.js',
    'live-stage/engine/intake.js',
    'live-stage/schema/live-stage-defaults.js',
    'live-stage/concert-lenses.js',
    'live-stage/solo-camera.js',
    'live-stage/shot-planner.js',
    'live-stage/direction.js',
    'live-stage/expression.js',
    'live-stage/curves.js',
    'live-stage/rules.js',
    'live-stage/director.js',
    'live-stage/space.js',
    'live-stage/show.js',
    'live-stage/pro-camera.js',
  ];
  for (const file of engineFiles) {
    vm.runInContext(read(file), ctx, { filename: file });
  }
  Object.assign(ctx, vm.runInContext('({ isFullBodyRig, isFullBodyRoute, isFullBodyPose, isFullBodyRole, effectiveFrameLock })', ctx));
  return ctx;
}

test('Engine LivePV.plan with noFullBody never emits figures/vistas or full-body/foot-scan routes', () => {
  const engine = vm.createContext({});
  for (const name of ['world', 'sets', 'meter', 'timing', 'moves', 'optics', 'rig', 'portraits', 'intake']) {
    vm.runInContext(read(`live-stage/engine/${name}.js`), engine);
  }
  const { compositions, routes } = vm.runInContext('({ compositions, routes })', engine);
  const source = makeSyntheticTrackSource(120);
  const bannedFamilies = new Set(['figures', 'vistas', 'unfold', 'approach']);
  const bannedScans = new Set(['scanFall', 'scanRise', 'scanCrown', 'scanToe', 'scanBreath', 'scanHem']);

  // Control: with noFullBody: false, figures/vistas should appear.
  const baselinePlan = engine.LivePV.plan({ ...source, settings: { frame: 'auto', noFullBody: false } });
  const baselineHasFull = baselinePlan.moves.some((m) => {
    const comp = compositions[m.name];
    const rt = routes[m.name];
    return (comp && (comp.group === 'figures' || comp.group === 'vistas')) ||
      (rt && (bannedFamilies.has(rt.family) || bannedScans.has(m.name)));
  });
  assert.equal(baselineHasFull, true, 'default engine plan should include full-body/wide shots when noFullBody is false');

  for (const frame of ['auto', 'body', 'wide', 'bust', 'face']) {
    const planned = engine.LivePV.plan({ ...source, settings: { frame, noFullBody: true } });
    assert.equal(planned.options.noFullBody, true);
    if (frame === 'body' || frame === 'wide') {
      assert.equal(planned.options.frame, 'auto', `frame=${frame} should normalize to auto under noFullBody`);
    }
    for (const move of planned.moves) {
      const comp = compositions[move.name];
      const rt = routes[move.name];
      if (comp) {
        assert.ok(comp.group === 'faces' || comp.group === 'halves',
          `frame=${frame}: unexpected portrait group ${comp.group} (${move.name})`);
      }
      if (rt) {
        assert.ok(!bannedFamilies.has(rt.family) && !bannedScans.has(move.name),
          `frame=${frame}: unexpected full-body route ${move.name} (${rt.family})`);
      }
    }
  }
});

test('3D stage auto director bans all full-body shots across styles, venues, and fx levels', () => {
  const ctx = createFullDirectorContext();
  const source = makeSyntheticTrackSource(120);
  const bannedSpecials = new Set([
    'coldOpen', 'coldReveal', 'eyePush', 'crashPush', 'mirrorFloor',
    'chorusRelease', 'venueWide', 'beamWide', 'formationRail', 'stageCrane', 'stageDolly',
  ]);

  function runSchedule({ style, place, fx, noFullBody, frame = 'auto', roam = 'auto', editAllFull = false }) {
    vm.runInContext(`
      opts = { ...baseline, style: ${JSON.stringify(style)}, place: ${JSON.stringify(place)}, fx: ${fx}, noFullBody: ${noFullBody}, frame: ${JSON.stringify(frame)}, roam: ${JSON.stringify(roam)} };
      rigs = defaultRigs();
      if (${editAllFull}) {
        for (const r of rigs) {
          r.edited = true;
          r.choice = 'figuresFront';
          r.keys = [{ at: 0, v: [3.2, 1.0, 0, 4, 5.4, 0, 0] }, { at: 1000, v: [3.5, 1.05, 8, 5, 5.8, 0, 0] }];
        }
      }
      showSeed = 3;
      editedStarts = null;
      cueEdits = new Map();
      quickTweaks.steady = false;
      quickTweaks.moreSinger = false;
      quickTweaks.lessFx = false;
    `, ctx);
    ctx.track = ctx.LivePV.plan({ ...source, settings: { ...vm.runInContext('opts', ctx), place } });
    ctx.track.world.scene = place;
    ctx.world = ctx.track.world;
    ctx.cues = ctx.track.cues;
    vm.runInContext('prepareShow(); plan = schedule();', ctx);
    return vm.runInContext('plan', ctx);
  }

  // Control: with noFullBody = false on concert/tidal/fx=2, full-body/wide shots MUST be produced.
  const controlPlan = runSchedule({ style: 'concert', place: 'tidal', fx: 2, noFullBody: false });
  assert.ok(controlPlan.length > 10);
  const controlFullCount = controlPlan.filter((s) => !s.emptyStage && (s.role === 'figures' || s.role === 'vistas' || ctx.isFullBodyRig(s.rig))).length;
  assert.ok(controlFullCount > 0, 'control schedule with noFullBody=false should include full-body/wide shots');

  const combinations = [
    { style: 'concert', place: 'tidal', fx: 2 },
    { style: 'rock', place: 'celestia', fx: 2 },
    { style: 'ballad', place: 'philharmonic', fx: 1 },
    { style: 'cinema', place: 'tidal', fx: 1 },
    { style: 'studio', place: 'studio', fx: 1 },
    { style: 'lyricpv', place: 'celestia', fx: 2 },
    { style: 'minimal', place: 'tidal', fx: 0 },
    // Explicit frame='body'/'wide' must be overridden when noFullBody=true.
    { style: 'concert', place: 'tidal', fx: 2, frame: 'body' },
    { style: 'rock', place: 'celestia', fx: 2, frame: 'wide' },
    // Fixed roam mode with default rigs (which include full-body CAM 1/4/5/6).
    { style: 'concert', place: 'tidal', fx: 2, roam: 'fixed' },
    // Degenerate case: user edited EVERY camera to full body.
    { style: 'concert', place: 'tidal', fx: 1, editAllFull: true },
  ];

  for (const cfg of combinations) {
    const label = JSON.stringify(cfg);
    const list = runSchedule({ ...cfg, noFullBody: true });
    assert.ok(list.length > 5, `${label}: expected scheduled shots`);
    for (const [idx, shot] of list.entries()) {
      if (shot.emptyStage) continue;
      assert.ok(shot.role === 'halves' || shot.role === 'faces',
        `${label} shot #${idx}: unexpected role=${shot.role} choice=${shot.rig?.choice} special=${shot.specialMove}`);
      assert.equal(ctx.isFullBodyRig(shot.rig), false,
        `${label} shot #${idx}: rig ${shot.rig?.choice} failed isFullBodyRig keys=${JSON.stringify(shot.rig?.keys)}`);
      assert.equal(Boolean(shot.split1x3), false, `${label} shot #${idx}: split1x3 must be banned`);
      assert.equal(Boolean(shot.linkedMotion), false, `${label} shot #${idx}: linkedMotion must be banned`);
      assert.equal(Boolean(shot.key), false, `${label} shot #${idx}: full+half double-exposure must not fire`);
      assert.ok(!bannedSpecials.has(shot.specialMove),
        `${label} shot #${idx}: banned specialMove=${shot.specialMove}`);
      assert.ok(!/^arena/.test(shot.rig?.choice || ''),
        `${label} shot #${idx}: arena motion ${shot.rig?.choice} must be banned`);
      assert.equal(ctx.isFullBodyRoute(shot.rig?.choice), false,
        `${label} shot #${idx}: banned route ${shot.rig?.choice}`);
      // Sample interpolated poses across the shot to guarantee no full-body framing leaks mid-motion.
      for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
        const t = shot.start + (shot.end - shot.start) * frac;
        const pose = ctx.snapshot(shot.rig, t);
        assert.ok(pose.h < 2.53 && pose.y - pose.h * 0.5 > 0.05,
          `${label} shot #${idx} @${frac}: pose h=${pose.h.toFixed(3)}, bot=${(pose.y - pose.h * 0.5).toFixed(3)} choice=${shot.rig?.choice}`);
      }
    }
  }
});

test('ProCamera, ProShow, ShowConsole, keyMacro, applyTimelinePatch, and LiveStageAPI enforce noFullBody', () => {
  const ctx = createFullDirectorContext();
  const source = makeSyntheticTrackSource(60);
  ctx.track = ctx.LivePV.plan({ ...source, settings: { place: 'tidal' } });
  ctx.track.world.scene = 'tidal';
  ctx.world = ctx.track.world;
  ctx.cues = ctx.track.cues;
  vm.runInContext('prepareShow(); plan = schedule();', ctx);

  // Load ProShow into the same context
  vm.runInContext(read('live-stage/pro-show.js'), ctx);
  ctx.ProShow = ctx.window.ProShow;

  const rg = vm.runInContext('routeGroups', ctx);
  const bannedMotions = [
    'stageDolly', 'stageDollyWide', 'stageCrane', 'stageCraneWide', 'formationRail', 'formationOut', 'standsRail',
    'arenaRise', 'arenaRiseR', 'arenaBalcony', 'arenaBalconyR', 'arenaApron', 'arenaApronR', 'arenaStands', 'arenaStandsR',
    'snap', 'dive', 'boom', 'skim', 'swing', 'pendulum', 'rail', 'reveal',
    'coldReveal', 'chorusRelease', 'eyePush', 'crashPush', 'venueWide', 'beamWide', 'mirrorFloor',
    'split1x3', 'linkedMotion', 'studioBody', 'studioWide',
    ...rg.figures, ...rg.vistas, ...rg.unfold, ...rg.approach,
    'scanFall', 'scanRise', 'scanCrown', 'scanToe', 'scanBreath', 'scanHem',
  ];
  const allowedMotions = [
    ...rg.halves, ...rg.faces, ...rg.settle, 'scanTurn', 'scanBow',
    'ochisabiLock', 'prePush', 'bridgePush', 'eyeHold',
    'studioFace', 'studioBust', 'studioRack', 'studioHalfRack', 'studioWipe', 'beamOnly', 'bokehRack',
  ];

  for (const id of bannedMotions) {
    assert.equal(ctx.ProCamera.isFullBody(id), true, `ProCamera.isFullBody(${id}) should be true`);
  }
  for (const id of allowedMotions) {
    assert.equal(ctx.ProCamera.isFullBody(id), false, `ProCamera.isFullBody(${id}) should be false`);
  }

  // LiveStageAPI toggles and state reporting
  let lastPref = null;
  ctx.pref = (k, v) => {
    lastPref = [k, v];
    vm.runInContext(`opts[${JSON.stringify(k)}] = ${JSON.stringify(v)};`, ctx);
  };
  assert.equal(ctx.LiveStageAPI.getNoFullBody(), false);
  assert.equal(ctx.LiveStageAPI.getState().noFullBody, false);
  assert.equal(ctx.LiveStageAPI.setNoFullBody(true), true);
  assert.deepEqual(lastPref, ['noFullBody', true]);
  assert.equal(ctx.LiveStageAPI.getNoFullBody(), true);
  assert.equal(ctx.LiveStageAPI.getState().noFullBody, true);

  // ProShow.supported & ProCamera.resolve under noFullBody = true
  const shot = vm.runInContext('plan[0]', ctx);
  assert.equal(ctx.ProShow.supported('motion', 'figuresFront'), false);
  assert.equal(ctx.ProShow.supported('motion', 'chorusRelease'), false);
  assert.equal(ctx.ProShow.supported('motion', 'split1x3'), false);
  assert.equal(ctx.ProShow.supported('motion', 'halvesShoulder'), true);
  assert.equal(ctx.ProShow.supported('motion', 'facesTight'), true);
  assert.equal(ctx.ProShow.supported('motion', 'ochisabiLock'), true);

  // Force a full-body cue edit motion: ProCamera.begin must suppress it when noFullBody=true.
  const shotWithFull = { ...shot, cueEdit: { show: { motion: 'chorusRelease' } } };
  const shotWithHalf = { ...shot, cueEdit: { show: { motion: 'halvesShoulder' } } };
  assert.equal(ctx.ProCamera.begin(shotWithFull, shot.start, false, false), null);
  assert.ok(ctx.ProCamera.begin(shotWithHalf, shot.start, false, false));

  // keyMacro rejects full-body overlay when noFullBody = true.
  ctx.notices.length = 0;
  ctx.keyMacro();
  assert.equal(ctx.notices.at(-1), '已啟用「禁用全身鏡頭」，無法使用全身疊影');

  // applyTimelinePatch rejects full-body cam and split1x3: true, accepts half-body cam.
  const fullCamIdx = vm.runInContext('rigs.findIndex(r => isFullBodyRig(r))', ctx);
  const halfCamIdx = vm.runInContext('rigs.findIndex(r => !isFullBodyRig(r))', ctx);
  assert.ok(fullCamIdx >= 0 && halfCamIdx >= 0);

  const rejectCam = ctx.applyTimelinePatch({
    operations: [{ scope: 'cue', targetId: 'cue-001', fields: { cam: fullCamIdx } }],
  });
  assert.equal(rejectCam.appliedCount, 0);
  assert.ok(rejectCam.rejectedTargets.includes('cue-001:full_body_banned'), JSON.stringify(rejectCam));

  const rejectSplit = ctx.applyTimelinePatch({
    operations: [{ scope: 'cue', targetId: 'cue-001', fields: { split1x3: true } }],
  });
  assert.equal(rejectSplit.appliedCount, 0);
  assert.ok(rejectSplit.rejectedTargets.includes('cue-001:full_body_banned'), JSON.stringify(rejectSplit));

  assert.equal(ctx.ProCamera.isFullBody('skyJib'), true);
  assert.equal(ctx.ProCamera.isFullBody('floorRush'), true);
  assert.equal(ctx.ProCamera.isFullBody('shoeInsert'), true);
  assert.equal(ctx.ProCamera.isFullBody('shoeRise'), true);
  assert.equal(ctx.ProCamera.isFullBody('vaultDrop'), true);
  assert.equal(ctx.ProCamera.isFullBody('pulseTrio'), true);
  assert.equal(ctx.ProCamera.isFullBody('surgeOut'), true);
  assert.equal(ctx.ProCamera.isFullBody('lowSweep'), true);
  assert.equal(ctx.ProCamera.isFullBody('longHand'), false);
  assert.equal(ctx.ProCamera.isFullBody('pullFocus'), false);
  assert.equal(ctx.ProCamera.isFullBody('handInsert'), false);
  assert.equal(ctx.ProCamera.isFullBody('tightBreathe'), false);

  const acceptHalf = ctx.applyTimelinePatch({
    operations: [{ scope: 'cue', targetId: 'cue-001', fields: { cam: halfCamIdx } }],
  });
  assert.equal(acceptHalf.appliedCount, 1);
  assert.deepEqual(Array.from(acceptHalf.rejectedTargets), []);
});

test('Desk UI, BasicUI, validatePack, localStorage persistence, and obs-sync handle noFullBody cleanly', () => {
  const desk = read('live-stage/desk.js');
  const director = read('live-stage/director.js');
  const editor = read('live-stage/editor.js');
  const rules = read('live-stage/rules.js');
  const basicUi = read('live-stage/basic-ui.js');
  const obsSync = read('live-stage/obs-sync.js');
  const part = (s, a, b) => {
    const i = s.indexOf(a);
    const j = s.indexOf(b, i + 1);
    assert.ok(i >= 0 && j > i, `missing slice ${a}..${b}`);
    return s.slice(i, j);
  };
  const plain = (x) => JSON.parse(JSON.stringify(x));
  const data = new Map();
  const rig = (i) => ({
    name: 'CAM' + (i + 1),
    choice: i === 0 ? 'figuresFront' : 'halvesShoulder',
    seconds: 12,
    curve: 'smooth',
    after: 'ping',
    keys: i === 0
      ? [{ at: 0, v: [3.2, 1.0, 0, 4, 5.4, 0, 0] }, { at: 1000, v: [3.3, 1.0, 5, 4, 5.5, 0, 0] }]
      : [{ at: 0, v: [1.3, 1.48, -6, 3, 3.2, -0.2, 0] }, { at: 1000, v: [1.25, 1.5, 6, 3, 3.1, -0.2, 0] }],
    edited: false,
    mount: 'free',
    trigger: 'song',
    park: false,
    preRoll: 0.5,
  });

  function openDesk() {
    const nodes = new Map();
    const all = [];
    let releasedMotion = 0;
    let liveMotion = 'chorusRelease';
    let makeShowCalls = 0;
    let followCalls = 0;

    function el(tag, text) {
      const attrs = new Map();
      const n = {
        tag,
        textContent: text || '',
        children: [],
        options: [],
        value: '',
        disabled: false,
        hidden: false,
        style: {},
        dataset: {},
        classList: { toggle: noop, add: noop, remove: noop, contains: () => false },
        after: noop,
        setAttribute(k, v) { attrs.set(k, String(v)); },
        getAttribute(k) { return attrs.get(k) ?? null; },
        addEventListener(ev, fn) { if (ev === 'click') this.onclick = fn; },
        replaceChild(x, o) { this.children[this.children.indexOf(o)] = x; x.parentElement = this; },
        add(x) { this.options.push(x); },
        append(...v) {
          v.forEach((x) => {
            if (x && typeof x === 'object') x.parentElement = this;
            this.children.push(x);
          });
        },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        close: noop,
      };
      all.push(n);
      return n;
    }
    const $ = (id) => all.find((n) => n.id === id) || (nodes.has(id) ? nodes.get(id) : (nodes.set(id, el('div')), nodes.get(id).id = id, nodes.get(id)));

    const env = {
      window: {},
      track: { audio: { bpm: 120 }, world: { scene: 'tidal' }, options: {}, meta: { duration: 90 } },
      audio: { currentTime: 5, paused: false },
      places: { tidal: 'tidal' },
      typeChoices: [['auto']],
      wallChoices: [['auto']],
      lightChoices: [['auto']],
      blendChoices: [['auto']],
      ProShow: {
        catalog: { palette: [] },
        snapshot: () => ({ motion: liveMotion }),
        drop(k) { if (k === 'motion') { releasedMotion++; liveMotion = null; } },
        releaseMotion() { releasedMotion++; liveMotion = null; },
      },
      ProCamera: { isFullBody: (id) => id === 'chorusRelease' },
      editedStarts: false,
      liveLook: null,
      bus: { mode: 'auto', pg: 0, pv: 1 },
      makeShow: () => { makeShowCalls++; },
      follow: () => { followCalls++; },
      schedule: () => [],
      rebuildSources: noop,
      layers: { index: 0, fx: [{}] },
      wallFocus: { active: false },
      syncWallControls: noop,
      resolveShowWall: noop,
      paintCues: noop,
      LiveLighting: { setOptions: noop },
      setMacro: noop,
      shotTemplate: rig,
      BASE_CAMS: 6,
      copy: plain,
      rig,
      clamp: (n, a, b) => Math.min(b, Math.max(a, n)),
      motionNames: { figuresFront: '全身主機', halvesShoulder: '半身側移' },
      mounts: { free: 1 },
      cameraCurves: { smooth: true },
      localStorage: { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) },
      notice: noop,
      reindexCameras: noop,
      remapShowCams: noop,
      release: noop,
      $,
      el,
      print: (id, s) => { $(id).textContent = s; },
      press: (id, v) => { $(id).setAttribute('aria-pressed', v ? 'true' : 'false'); },
      fill: (n, list) => {
        n.options = list.map(([v, label]) => ({ value: String(v), textContent: label, disabled: false }));
      },
      on: (id, fn) => { $(id).onclick = fn; },
      invalidate: noop,
      session: { play: null },
      params: new URLSearchParams(),
      dirty: false,
      confirm: () => false,
    };
    env.window = env;

    const src = read('live-stage/schema/live-stage-defaults.js') +
      part(director, 'const styles={', 'function shotTemplate(') +
      part(director, 'const baseline=', 'let opts=') +
      'let opts={...baseline},rigs=Array.from({length:6},(_,i)=>rig(i)),plan=[],initDone=false;' +
      part(rules, 'const DEFAULT_DIRECTOR_RULES', 'const quickTweaks') +
      part(rules, 'function directorProfileFor', 'function hardCutMinFor') +
      part(desk, 'const liveFieldKeys=', 'function changeView(') +
      part(editor, 'const storePrefix=', 'function initPacks(') +
      part(desk, " on('reset',()=>{", " on('resume',") +
      'restoreConfig();initFields();syncControls();initDone=true;({config,validatePack,persist,applyPack,pref,syncControls,getOpts:()=>opts})';

    const api = vm.runInNewContext(src, env);
    return {
      api,
      $,
      env,
      metrics: () => ({ releasedMotion, liveMotion, makeShowCalls, followCalls }),
    };
  }

  const first = openDesk();
  // Select 'body' frame first, then toggle noFullBody = true.
  first.api.pref('frame', 'body');
  assert.equal(first.api.getOpts().frame, 'body');

  first.api.pref('noFullBody', true);
  assert.equal(first.api.getOpts().noFullBody, true);
  assert.equal(first.api.getOpts().frame, 'auto', 'enabling noFullBody normalizes body frame to auto');
  assert.equal(first.metrics().releasedMotion, 1, 'enabling noFullBody drops live full-body ProShow motion');
  assert.ok(first.metrics().makeShowCalls >= 1);
  assert.ok(first.metrics().followCalls >= 1);

  // Check #pref-frame disables body & wide options while keeping auto/face/bust enabled.
  const frameSelect = first.$('pref-frame');
  const byValue = (sel) => Object.fromEntries(sel.options.map((o) => [o.value, o.disabled]));
  assert.deepEqual(byValue(frameSelect), { auto: false, face: false, bust: false, body: true, wide: true });

  // Reopen desk: noFullBody=true persists from localStorage.
  const reopened = openDesk();
  assert.equal(reopened.api.getOpts().noFullBody, true);
  assert.deepEqual(byValue(reopened.$('pref-frame')), { auto: false, face: false, bust: false, body: true, wide: true });

  // validatePack backward compatibility for v1 and v2 packs without noFullBody.
  const currentPack = plain(reopened.api.config());
  assert.equal(currentPack.opts.noFullBody, true);
  const legacyV2 = plain(currentPack);
  delete legacyV2.opts.noFullBody;
  assert.equal(reopened.api.validatePack(legacyV2).opts.noFullBody, false);
  const legacyV1 = { ...plain(legacyV2), version: 1 };
  assert.equal(reopened.api.validatePack(legacyV1).opts.noFullBody, false);

  // validatePack normalizes conflicting noFullBody=true + frame='wide' to 'auto'.
  const conflictPack = plain(currentPack);
  conflictPack.opts.noFullBody = true;
  conflictPack.opts.frame = 'wide';
  assert.equal(reopened.api.validatePack(conflictPack).opts.frame, 'auto');

  // validatePack rejects non-boolean noFullBody.
  const badPack = plain(currentPack);
  badPack.opts.noFullBody = 'yes';
  assert.throws(() => reopened.api.validatePack(badPack), /風格檔格式或機位數值有誤/);

  // Verify BasicUI wiring & obs-sync wiring via static checks.
  assert.ok(basicUi.includes("noFullBodyBtn.id = 'noFullBodyBtn'"), 'basic-ui creates #noFullBodyBtn');
  assert.ok(basicUi.includes('api.setNoFullBody(next)') && basicUi.includes("pref('noFullBody', next)"),
    'basic-ui toggles opts.noFullBody via LiveStageAPI / pref()');
  assert.ok(obsSync.includes('noFullBody: Boolean(opts?.noFullBody)'), 'obs-sync broadcasts noFullBody');
  assert.ok(obsSync.includes("pref('noFullBody', msg.noFullBody)"), 'obs-sync applies incoming noFullBody');
});
