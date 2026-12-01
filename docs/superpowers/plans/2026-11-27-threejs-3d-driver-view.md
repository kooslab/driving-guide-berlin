# Three.js 3D Driver View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a "3D View" toggle to every scene in the auto/bike driving guide that renders the same animation from a perspective driver's-eye camera using Three.js, while keeping the existing SVG view intact as the default.

**Architecture:** A new `ThreeSceneView` class in `engine3d.js` accepts the existing `SceneView` instance as a position oracle — it calls no path geometry itself, just reads `actor.px`, `actor.py`, and `actor.ang` after each `svgView.setTime(t)` call, then maps those SVG coordinates (÷50) to Three.js world space. The `Player` class in `app.js` is extended with an optional `threeView` property; when active, `render(t)` calls both. The SVG element is hidden (not removed) so it continues to supply positions.

**Tech Stack:** Three.js 0.181, Astro 5, existing SVG engine (`engine.js`), no bundler changes needed (Astro handles ESM imports naturally).

## Global Constraints

- Never modify scene data files (`scenes-auto.js`, `scenes-bike.js`)
- Never break existing SVG rendering — it must remain the default
- `three` import via npm (not CDN) — Astro bundles it
- Scale factor: SVG coords ÷ 50 → Three.js world units (e.g. SVG ±320 → Three.js ±6.4)
- Vehicle mesh rotation formula: `mesh.rotation.y = Math.PI - actor.ang * Math.PI / 180`
- Camera lerp factor: 0.08 per frame (smooth follow, not instant snap)
- Renderer pixel ratio: always 1 (no device-pixel-ratio multiplier)

---

### Task 1: Install Three.js and store actor angle in engine.js

**Files:**
- Modify: `package.json`
- Modify: `src/lib/engine.js` (line ~344 — the `a.px=x; a.py=y;` line in `setTime`)

**Interfaces:**
- Produces: `actor.ang` (number, degrees) on every actor after each `setTime(t)` call

- [ ] **Step 1: Install three**

```bash
cd /Users/johnnykoo/repos/koostory/driving-guide
npm install three
```

Expected output: `added 1 package` (three has no runtime deps).

- [ ] **Step 2: Add `a.ang = ang` to engine.js setTime**

Find this exact line in `src/lib/engine.js` (the line stores `px` and `py`):

```js
      a.px=x; a.py=y; a.g.setAttribute('transform',`translate(${x} ${y}) rotate(${ang})`);
```

Replace with:

```js
      a.px=x; a.py=y; a.ang=ang; a.g.setAttribute('transform',`translate(${x} ${y}) rotate(${ang})`);
```

- [ ] **Step 3: Verify the change doesn't break SVG rendering**

```bash
cd /Users/johnnykoo/repos/koostory/driving-guide
npm run dev
```

Open `http://localhost:4321/auto` in a browser. Play scene `rvl-2`. Confirm SVG animation still runs normally. Close dev server.

- [ ] **Step 4: Commit**

```bash
git add package.json package-lock.json src/lib/engine.js
git commit -m "feat: install three.js and expose actor.ang from SceneView.setTime"
```

---

### Task 2: Create ThreeSceneView — road geometry

**Files:**
- Create: `src/lib/engine3d.js`

**Interfaces:**
- Consumes: `import * as THREE from 'three'`, `import { actorColor } from './engine.js'`
- Produces: `export class ThreeSceneView { constructor(canvas, scene, svgView); setTime(t); dispose() }`

- [ ] **Step 1: Create engine3d.js with road geometry only**

Create `src/lib/engine3d.js` with this full content:

```js
// src/lib/engine3d.js
import * as THREE from 'three';
import { actorColor } from './engine.js';

const SCALE = 1 / 50; // SVG units → Three.js world units

export class ThreeSceneView {
  constructor(canvas, scene, svgView) {
    this._svgView = svgView;
    this._scene3 = scene;
    this._lastW = 0;
    this._lastH = 0;

    // Renderer — alpha:false for solid sky background
    this._renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
    this._renderer.setPixelRatio(1);

    // Three.js scene
    this._world = new THREE.Scene();
    this._world.background = new THREE.Color(0x9BB8D4);
    this._world.fog = new THREE.FogExp2(0x9BB8D4, 0.045);

    // Camera — perspective, aspect updated on first render
    this._camera = new THREE.PerspectiveCamera(55, 1, 0.1, 60);
    this._camera.position.set(0, 3, 7);
    this._camera.lookAt(0, 0, 0);

    // Smooth camera state
    this._camPos = new THREE.Vector3(0, 3, 7);
    this._camTarget = new THREE.Vector3(0, 0, 0);

    // Lighting
    const ambient = new THREE.AmbientLight(0xffffff, 0.65);
    this._world.add(ambient);
    const sun = new THREE.DirectionalLight(0xFFE8B0, 1.4);
    sun.position.set(5, 12, 7);
    this._world.add(sun);
    const fill = new THREE.DirectionalLight(0xC0D8F0, 0.4);
    fill.position.set(-5, 4, -4);
    this._world.add(fill);

    this._buildRoad();
    this._meshes = [];
  }

  _buildRoad() {
    const road = this._scene3.road || {};
    const type = road.type || 'cross';

    const matAsp    = new THREE.MeshLambertMaterial({ color: 0x45484E });
    const matGround = new THREE.MeshLambertMaterial({ color: 0x68875E });
    const matKerb   = new THREE.MeshLambertMaterial({ color: 0xB2B6AD });
    const matMark   = new THREE.MeshLambertMaterial({ color: 0xDDDAC8 });

    // Ground plane (grass/pavement beyond intersection)
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), matGround);
    ground.rotation.x = -Math.PI / 2;
    this._world.add(ground);

    const arms = type === 'T'
      ? ['N', 'E', 'S', 'W'].filter(d => d !== road.missing)
      : type === 'straight' ? ['N', 'S']
      : ['N', 'E', 'S', 'W'];

    // Each arm: SVG width=120, extends from |y|=100 to |y|=330 (length 230)
    const W = 120 * SCALE; // 2.4 world units
    const L = 230 * SCALE; // 4.6 world units
    const C = 100 * SCALE; // half center box = 2.0 world units (offset from origin to arm start)

    const armOffset = C + L / 2; // center of arm from world origin

    const placeArm = (geo, dir, yOffset) => {
      const m = new THREE.Mesh(geo, matAsp);
      m.rotation.x = -Math.PI / 2;
      m.position.y = yOffset;
      if (dir === 'S') m.position.z =  armOffset;
      if (dir === 'N') m.position.z = -armOffset;
      if (dir === 'E') { m.position.x =  armOffset; m.rotation.z = Math.PI / 2; }
      if (dir === 'W') { m.position.x = -armOffset; m.rotation.z = Math.PI / 2; }
      this._world.add(m);
    };

    arms.forEach(dir => {
      placeArm(new THREE.PlaneGeometry(W, L), dir, 0.01);
    });

    // Intersection center box
    const center = new THREE.Mesh(new THREE.PlaneGeometry(W, W), matAsp);
    center.rotation.x = -Math.PI / 2;
    center.position.y = 0.01;
    this._world.add(center);

    // Dashed center line per arm (3 dashes = 3 segments)
    const dashH = 0.4, dashW = 0.05, dashGap = 0.3;
    const dashCount = 4;
    arms.forEach(dir => {
      for (let i = 0; i < dashCount; i++) {
        const dash = new THREE.Mesh(new THREE.PlaneGeometry(dashW, dashH), matMark);
        dash.rotation.x = -Math.PI / 2;
        dash.position.y = 0.02;
        const along = C + (i + 0.5) * (dashH + dashGap); // distance from origin along arm
        if (dir === 'S') dash.position.z =  along;
        if (dir === 'N') dash.position.z = -along;
        if (dir === 'E') { dash.position.x =  along; dash.rotation.z = Math.PI / 2; }
        if (dir === 'W') { dash.position.x = -along; dash.rotation.z = Math.PI / 2; }
        this._world.add(dash);
      }
    });

    // Corner sidewalk blocks (raised kerb)
    const kS = 220 * SCALE; // 4.4 world units
    const kH = 0.12;
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([sx, sz]) => {
      const block = new THREE.Mesh(new THREE.BoxGeometry(kS, kH, kS), matKerb);
      const off = (100 + 110) * SCALE; // 4.2 from center to block center
      block.position.set(sx * off, kH / 2, sz * off);
      this._world.add(block);
    });

    // Simple buildings on corners (visual depth cue)
    const bldColors = [0x8B9BAA, 0x9B9088, 0x8A9B88, 0xAA9B80];
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([sx, sz], i) => {
      const bH = 1.2 + (i % 3) * 0.4;
      const bld = new THREE.Mesh(
        new THREE.BoxGeometry(1.8, bH, 1.8),
        new THREE.MeshLambertMaterial({ color: bldColors[i] })
      );
      const off = (100 + 220) * SCALE; // building center
      bld.position.set(sx * off, bH / 2 + kH, sz * off);
      this._world.add(bld);
    });
  }

  _buildVehicles() {
    this._meshes = (this._scene3.actors || []).map((def, i) => {
      const color = actorColor(def, i);
      const geo = this._vehicleGeo(def.kind);
      const mat = new THREE.MeshLambertMaterial({ color: new THREE.Color(color) });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData.id = def.id;
      mesh.userData.kind = def.kind;
      mesh.visible = false;
      this._world.add(mesh);

      // Windshield for car-like vehicles
      if (!['ped', 'bike', 'tram', 'bus'].includes(def.kind)) {
        const wMat = new THREE.MeshLambertMaterial({ color: 0x1A1E25 });
        const wGeo = new THREE.BoxGeometry(0.42, 0.14, 0.24);
        const wind = new THREE.Mesh(wGeo, wMat);
        wind.position.set(0, 0.1, -0.2);
        mesh.add(wind);
      }

      return mesh;
    });
  }

  _vehicleGeo(kind) {
    switch (kind) {
      case 'ped':       return new THREE.CylinderGeometry(0.1, 0.1, 0.4, 8);
      case 'bike':      return new THREE.BoxGeometry(0.15, 0.3, 0.5);
      case 'tram':      return new THREE.BoxGeometry(0.52, 0.65, 2.3);
      case 'bus':       return new THREE.BoxGeometry(0.52, 0.65, 1.6);
      case 'ambulance': return new THREE.BoxGeometry(0.52, 0.45, 0.9);
      default:          return new THREE.BoxGeometry(0.52, 0.3, 0.9); // car / you
    }
  }

  _syncResize() {
    const w = this._renderer.domElement.clientWidth;
    const h = this._renderer.domElement.clientHeight;
    if (w !== this._lastW || h !== this._lastH) {
      this._lastW = w; this._lastH = h;
      this._renderer.setSize(w, h, false);
      this._camera.aspect = w / h;
      this._camera.updateProjectionMatrix();
    }
  }

  setTime(t) {
    this._syncResize();

    // Build vehicles lazily on first setTime (needs DOM for actorColor)
    if (this._meshes.length === 0) this._buildVehicles();

    // svgView.setTime(t) was already called by Player before this —
    // actor.px, actor.py, actor.ang are current.
    this._svgView.actors.forEach(actor => {
      const mesh = this._meshes.find(m => m.userData.id === actor.id);
      if (!mesh) return;

      if (actor.static) {
        mesh.position.set(actor.x * SCALE, this._meshHalfH(mesh), actor.y * SCALE);
        mesh.rotation.y = Math.PI - (actor.angle || 0) * Math.PI / 180;
        mesh.visible = true;
        return;
      }

      const svgOpacity = actor.g.getAttribute('opacity');
      mesh.visible = svgOpacity !== '0';
      mesh.position.set(actor.px * SCALE, this._meshHalfH(mesh), actor.py * SCALE);
      // Rotation formula: Three.js Y rotation from SVG clockwise angle
      // SVG ang 0°=north, 180°=south; Three.js +Z=south, so offset by π
      mesh.rotation.y = Math.PI - actor.ang * Math.PI / 180;
    });

    this._updateCamera();
    this._renderer.render(this._world, this._camera);
  }

  _meshHalfH(mesh) {
    const params = mesh.geometry.parameters;
    return (params.height ?? params.radiusTop ?? 0.15) / 2;
  }

  _updateCamera() {
    const you = this._svgView.actors.find(a => a.id === 'you');
    if (!you || you.static) {
      this._camera.position.set(0, 4, 7);
      this._camera.lookAt(0, 0, 0);
      return;
    }

    const youX = you.px * SCALE;
    const youZ = you.py * SCALE;
    const theta = Math.PI - you.ang * Math.PI / 180; // Three.js rotation.y for "you"
    const fwdX = Math.sin(theta);
    const fwdZ = Math.cos(theta);

    const camDist  = 2.6;
    const camH     = 1.1;
    const lookDist = 4.0;

    const wantPos = new THREE.Vector3(
      youX - fwdX * camDist,
      camH,
      youZ - fwdZ * camDist
    );
    const wantLook = new THREE.Vector3(
      youX + fwdX * lookDist,
      0.35,
      youZ + fwdZ * lookDist
    );

    this._camPos.lerp(wantPos, 0.08);
    this._camTarget.lerp(wantLook, 0.08);

    this._camera.position.copy(this._camPos);
    this._camera.lookAt(this._camTarget);
  }

  dispose() {
    this._renderer.dispose();
    this._meshes.forEach(m => {
      m.geometry.dispose();
      if (m.material.dispose) m.material.dispose();
      m.children.forEach(c => { c.geometry?.dispose(); c.material?.dispose(); });
    });
  }
}
```

- [ ] **Step 2: Verify engine3d.js imports cleanly**

```bash
cd /Users/johnnykoo/repos/koostory/driving-guide
npm run build 2>&1 | head -40
```

Expected: build completes without errors (engine3d.js is not yet imported anywhere, so Astro won't bundle it yet — that's fine, no errors expected).

- [ ] **Step 3: Commit**

```bash
git add src/lib/engine3d.js
git commit -m "feat: add ThreeSceneView with road geometry and vehicle meshes"
```

---

### Task 3: Wire ThreeSceneView into app.js

**Files:**
- Modify: `src/lib/app.js`

**Interfaces:**
- Consumes: `import { ThreeSceneView } from './engine3d.js'`
- Consumes: `actor.px`, `actor.py`, `actor.ang` from `svgView.actors` (set by Task 1)
- Produces: `Player.threeView` (ThreeSceneView | null), `Player.toggle3d()` method

- [ ] **Step 1: Add ThreeSceneView import to app.js**

At the top of `src/lib/app.js`, after the existing import line:

Old:
```js
import { SceneView, NS, COL, T_ARRIVE } from './engine.js';
```

New:
```js
import { SceneView, NS, COL, T_ARRIVE } from './engine.js';
import { ThreeSceneView } from './engine3d.js';
```

- [ ] **Step 2: Add `threeView` property and `toggle3d` method to the Player class**

In the `Player` constructor, after `this.loop=false;` add `this.threeView=null;`:

Old (first line of Player constructor body):
```js
    constructor(view, ui){ this.view=view; this.ui=ui; this.speed=1; this.playing=false; this.loop=false; this.quiz=false; this.quizAsked=false; this.t=0; this.last=null; this._capIdx=-1; this.render(0);
```

New:
```js
    constructor(view, ui){ this.view=view; this.ui=ui; this.speed=1; this.playing=false; this.loop=false; this.quiz=false; this.quizAsked=false; this.t=0; this.last=null; this._capIdx=-1; this.threeView=null; this.render(0);
```

- [ ] **Step 3: Call threeView.setTime in Player.render**

Find in Player:
```js
    render(t){ const v=this.view; v.setTime(t);
```

Replace with:
```js
    render(t){ const v=this.view; v.setTime(t); if(this.threeView) this.threeView.setTime(t);
```

- [ ] **Step 4: Add `toggle3d` method to Player class**

Add this method to the Player class, after the `askQuiz` method (before the closing `}`):

```js
    toggle3d(canvas){ if(this.threeView){ this.threeView.dispose(); this.threeView=null; if(this.ui){ this.ui.svg.classList.remove('hidden'); this.ui.btn3d.classList.remove('on'); } } else { if(this.ui){ this.ui.svg.classList.add('hidden'); this.ui.btn3d.classList.add('on'); } this.threeView=new ThreeSceneView(canvas, this.view.scene, this.view); this.threeView.setTime(this.t); } }
```

- [ ] **Step 5: Add canvas and 3D button to renderScene HTML template**

In `renderScene`, find the stage HTML section:

```js
          <div class="stage"><svg id="stage"></svg>
            <div class="timeline" id="tl"><i></i></div>
            <div class="caption" id="cap"></div>
            <div class="quiz hidden" id="quiz"></div>
            <div class="controls">
              <button class="primary" id="btnPlay">${ICON.play} Play</button>
              <button id="btnStep" title="Jump to the next moment">${ICON.step} Step</button>
              <button id="btnReplay">${ICON.replay} Replay</button>
              <button id="btnSpeed" title="Slow motion">1/2x</button>
              <span class="spacer"></span>
              <button id="btnQuiz" title="Hide the answer and guess first">Quiz mode</button>
            </div>
```

Replace with:

```js
          <div class="stage"><svg id="stage"></svg><canvas id="stage3d" class="hidden"></canvas>
            <div class="timeline" id="tl"><i></i></div>
            <div class="caption" id="cap"></div>
            <div class="quiz hidden" id="quiz"></div>
            <div class="controls">
              <button class="primary" id="btnPlay">${ICON.play} Play</button>
              <button id="btnStep" title="Jump to the next moment">${ICON.step} Step</button>
              <button id="btnReplay">${ICON.replay} Replay</button>
              <button id="btnSpeed" title="Slow motion">1/2x</button>
              <span class="spacer"></span>
              <button id="btn3d" title="Switch to 3D driver view">3D view</button>
              <button id="btnQuiz" title="Hide the answer and guess first">Quiz mode</button>
            </div>
```

- [ ] **Step 6: Wire btn3d and pass svg/btn3d refs to Player**

In `renderScene`, find the Player construction line:

```js
    const view = new SceneView($('#stage'), s, {youIsBike});
    player = new Player(view, { tl:$('#tl'), cap:$('#cap'), quiz:$('#quiz'), play:$('#btnPlay'), step:$('#btnStep'), replay:$('#btnReplay'), speed:$('#btnSpeed'), quizBtn:$('#btnQuiz') });
```

Replace with:

```js
    const view = new SceneView($('#stage'), s, {youIsBike});
    player = new Player(view, { tl:$('#tl'), cap:$('#cap'), quiz:$('#quiz'), play:$('#btnPlay'), step:$('#btnStep'), replay:$('#btnReplay'), speed:$('#btnSpeed'), quizBtn:$('#btnQuiz'), svg:$('#stage'), btn3d:$('#btn3d') });
    $('#btn3d').onclick = () => player.toggle3d($('#stage3d'));
```

- [ ] **Step 7: Add canvas CSS to GuideLayout.astro**

In `src/layouts/GuideLayout.astro`, find this CSS line:

```css
.stage > svg{display:block;width:100%;height:auto;background:var(--ground)}
```

Replace with:

```css
.stage > svg{display:block;width:100%;height:auto;background:var(--ground)}
.stage > canvas{display:block;width:100%;aspect-ratio:1/1;background:#9BB8D4}
```

- [ ] **Step 8: Run dev server and test**

```bash
npm run dev
```

1. Open `http://localhost:4321/auto` and navigate to any scene (e.g. `#s/rvl-2`)
2. Click "3D view" button — canvas should appear, SVG should hide
3. Press Play — vehicles should move in 3D from a camera behind the blue car
4. Click "3D view" again — should toggle back to SVG
5. Navigate to another scene — should not carry over 3D state (each `renderScene` call resets `player`)

Expected visual: a perspective view of the intersection with colored car boxes moving along the road. Camera follows behind the blue "you" car.

- [ ] **Step 9: Commit**

```bash
git add src/lib/app.js src/layouts/GuideLayout.astro
git commit -m "feat: wire 3D view toggle into scene player"
```

---

### Task 4: Visual calibration pass

**Files:**
- Modify: `src/lib/engine3d.js` — adjust constants based on visual observation

**This task has no automated tests — all verification is visual.**

- [ ] **Step 1: Check vehicle rotation direction**

Run dev server and open scene `rvl-2` in 3D mode. The blue car should approach from the bottom of the screen (from the south, moving north). If the car appears to drive backwards, change in `engine3d.js`:

Current formula:
```js
mesh.rotation.y = Math.PI - actor.ang * Math.PI / 180;
```

If reversed, change to:
```js
mesh.rotation.y = -actor.ang * Math.PI / 180;
```

Decide based on observation.

- [ ] **Step 2: Check camera position relative to "you" car**

The camera should be behind and slightly above the blue car. If the camera appears in front of the car, negate the `fwdX`/`fwdZ` offset in `_updateCamera`:

Current:
```js
const wantPos = new THREE.Vector3(
  youX - fwdX * camDist,
  camH,
  youZ - fwdZ * camDist
);
```

If camera is in front, change subtraction to addition:
```js
const wantPos = new THREE.Vector3(
  youX + fwdX * camDist,
  camH,
  youZ + fwdZ * camDist
);
```

- [ ] **Step 3: Tune camera smoothness if needed**

If camera is too laggy (vehicles move off-screen before camera catches up), increase the lerp factor in `_updateCamera` from `0.08` to `0.12`. If too jittery, decrease to `0.05`.

- [ ] **Step 4: Check scene rvl-off-driveway (non-cross road)**

Navigate to `#s/rvl-off-driveway` in 3D mode. This scene uses `road.type='straight'` — only N and S arms should be visible (no E/W arms). Verify the road geometry matches.

- [ ] **Step 5: Commit calibrations**

```bash
git add src/lib/engine3d.js
git commit -m "fix: calibrate Three.js vehicle rotation and camera follow direction"
```

---

### Task 5: Polish — handle edge cases and mobile

**Files:**
- Modify: `src/lib/engine3d.js`
- Modify: `src/layouts/GuideLayout.astro` (mobile CSS)

- [ ] **Step 1: Handle scenes with no "you" actor**

Some scenes have only `car` actors (no `id: 'you'`). In `_updateCamera`, the fallback already handles this (`if (!you || you.static)`). Verify by navigating to a non-you scene in 3D mode — camera should show the intersection from a fixed overhead-ish angle. No code change needed if fallback looks acceptable.

- [ ] **Step 2: Hide 3D button on home/chapter pages**

The `btn3d` only exists inside `renderScene`. The `toggle3d` button is only added in `renderScene`'s HTML template, so it's absent on home/chapter pages. No code change needed — confirm by navigating to a chapter view, then back to a scene.

- [ ] **Step 3: Add mobile CSS for canvas**

In `src/layouts/GuideLayout.astro`, inside the `@media (max-width:760px)` block, find:

```css
  /* canvas: full width, taller */
  .stage > svg{max-height:none !important;width:100%;aspect-ratio:4/3}
```

Add after it:

```css
  .stage > canvas{aspect-ratio:4/3}
```

- [ ] **Step 4: Dispose on route change**

When the user navigates to a different scene, `renderScene` is called, which sets `player = null` after `player.stop()`. But `threeView` on the old player still holds a WebGL renderer. Add disposal in the `route` function.

Find in `app.js`:
```js
  function route(){ const h = location.hash.replace('#','') || 'home'; const [k, v] = h.split('/');
    if(player){ player.stop(); player=null; }
```

Replace with:
```js
  function route(){ const h = location.hash.replace('#','') || 'home'; const [k, v] = h.split('/');
    if(player){ player.stop(); if(player.threeView){ player.threeView.dispose(); player.threeView=null; } player=null; }
```

- [ ] **Step 5: Final build check**

```bash
npm run build 2>&1 | tail -20
```

Expected: clean build, no errors or warnings about Three.js imports.

- [ ] **Step 6: Commit**

```bash
git add src/lib/engine3d.js src/lib/app.js src/layouts/GuideLayout.astro
git commit -m "feat: polish 3D view — mobile layout, disposal on navigation, edge cases"
```

---

## Self-Review

**Spec coverage:**
- ✅ Three.js perspective driver view — Tasks 2–4
- ✅ Toggle between 2D/3D — Task 3
- ✅ Same scene data drives both views — oracle pattern in ThreeSceneView
- ✅ SVG view preserved as default — canvas added alongside, not replacing
- ✅ Camera follows "you" actor — `_updateCamera` with lerp
- ✅ Works on mobile — Task 5 Step 3
- ✅ No memory leaks on navigation — Task 5 Step 4

**Placeholder scan:** No TBDs or TODOs in task steps. All code blocks are complete.

**Type consistency:**
- `actor.ang` added in Task 1, consumed in Tasks 2 and 3 — name consistent
- `ThreeSceneView` class name consistent across Tasks 2 and 3
- `player.threeView` property name consistent across Tasks 3 and 5
- `player.toggle3d(canvas)` signature consistent across Tasks 3 usage
