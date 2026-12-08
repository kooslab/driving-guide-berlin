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
    this._world.background = new THREE.Color(0xC8D8E8);
    // No fog — orthographic cameras have no vanishing point, fog looks wrong

    // Isometric orthographic camera — classic SimCity-style oblique top view.
    // Frustum is in world units; _syncResize adjusts left/right for canvas aspect.
    this._frustumSize = 14; // world units visible vertically
    this._camera = new THREE.OrthographicCamera(
      -7, 7,   // left / right (overridden on first resize)
      7, -7,   // top / bottom
      0.1, 100
    );
    // Isometric direction: (1,1,1) normalized × distance.
    // Camera sits SW of scene, looks toward NE (intersection center).
    const ISO = new THREE.Vector3(1, 1.2, 1).normalize().multiplyScalar(20);
    this._camera.position.copy(ISO);
    this._camera.lookAt(0, 0, 0);

    // Smooth camera follow state (target point in world space)
    this._camTarget = new THREE.Vector3(0, 0, 0);
    this._camPos = ISO.clone(); // kept in sync as target + ISO_OFFSET

    // Lighting — sun from upper-left (classic isometric shadow direction)
    const ambient = new THREE.AmbientLight(0xffffff, 0.85);
    this._world.add(ambient);
    const sun = new THREE.DirectionalLight(0xFFE8B0, 1.2);
    sun.position.set(-8, 14, 8);  // upper-left in iso view → long shadows to the right
    this._world.add(sun);
    const fill = new THREE.DirectionalLight(0xC0D8F0, 0.3);
    fill.position.set(5, 4, -4);
    this._world.add(fill);

    this._roadObjects = [];
    this._buildRoad();
    this._buildSigns();
    this._lightHeads3d = {};
    this._pedLightHeads3d = {};
    this._buildLights();
    this._buildPedLights();
    this._hudSvg = null;
    this._hudHead = null;
    this._hudPedHead = null;
    this._hudPedDir = null;
    this._buildSignalHUD();
    this._meshes = [];
    this._meshMap = new Map(); // id → mesh, built lazily
    this._vehiclesBuilt = false;
  }

  _buildRoad() {
    const road = this._scene3.road || {};
    const type = road.type || 'cross';

    const matAsp    = new THREE.MeshLambertMaterial({ color: 0x45484E });
    const matGround = new THREE.MeshLambertMaterial({ color: 0xBFC2B8 }); // urban pavement, not grass
    const matKerb   = new THREE.MeshLambertMaterial({ color: 0xB2B6AD });
    const matMark   = new THREE.MeshLambertMaterial({ color: 0xDDDAC8 });

    // Ground plane (grass/pavement beyond intersection)
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), matGround);
    ground.rotation.x = -Math.PI / 2;
    this._world.add(ground);
    this._roadObjects.push(ground);

    // Roundabout — ring road + central island
    if (type === 'round') {
      const outerR = 158 * SCALE; // 3.16
      const islandR = (road.mini ? 34 : 58) * SCALE;
      const islandMat = new THREE.MeshLambertMaterial({ color: road.mini ? 0xB7B4A8 : 0x68875E });
      const ringGeo = new THREE.RingGeometry(islandR, outerR, 48);
      const ring = new THREE.Mesh(ringGeo, matAsp);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.01;
      this._world.add(ring);
      this._roadObjects.push(ring);
      const island = new THREE.Mesh(new THREE.CylinderGeometry(islandR, islandR, 0.08, 32), islandMat);
      island.position.y = 0.04;
      this._world.add(island);
      this._roadObjects.push(island);
      // Arms connect to ring
      const arms = ['N', 'E', 'S', 'W'];
      const W = 120 * SCALE, armL = (330 - 158) * SCALE;
      const armOff = outerR + armL / 2;
      arms.forEach(dir => {
        const m = new THREE.Mesh(new THREE.PlaneGeometry(W, armL), matAsp);
        m.rotation.x = -Math.PI / 2;
        m.position.y = 0.01;
        if (dir === 'S') m.position.z =  armOff;
        if (dir === 'N') m.position.z = -armOff;
        if (dir === 'E') { m.position.x =  armOff; m.rotation.z = Math.PI / 2; }
        if (dir === 'W') { m.position.x = -armOff; m.rotation.z = Math.PI / 2; }
        this._world.add(m);
        this._roadObjects.push(m);
      });
      // Kerb ring
      const kerbRing = new THREE.Mesh(new THREE.RingGeometry(outerR, outerR + 0.5, 48), matKerb);
      kerbRing.rotation.x = -Math.PI / 2;
      kerbRing.position.y = 0.01;
      this._world.add(kerbRing);
      this._roadObjects.push(kerbRing);
      return;
    }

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
      this._roadObjects.push(m);
    };

    arms.forEach(dir => {
      placeArm(new THREE.PlaneGeometry(W, L), dir, 0.01);
    });

    // Intersection center box — must span C*2 (not W) so arms connect flush
    const center = new THREE.Mesh(new THREE.PlaneGeometry(C * 2, C * 2), matAsp);
    center.rotation.x = -Math.PI / 2;
    center.position.y = 0.01;
    this._world.add(center);
    this._roadObjects.push(center);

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
        this._roadObjects.push(dash);
      }
    });

    // Simple buildings on corners (visual depth cue)
    const bldColors = [0x8B9BAA, 0x9B9088, 0x8A9B88, 0xAA9B80];
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([sx, sz], i) => {
      const bH = 1.2 + (i % 3) * 0.4;
      const bld = new THREE.Mesh(
        new THREE.BoxGeometry(1.8, bH, 1.8),
        new THREE.MeshLambertMaterial({ color: bldColors[i] })
      );
      const bOff = 280 * SCALE; // 5.6 — keep buildings inside kerb coverage (< 6.4)
      bld.position.set(sx * bOff, bH / 2, sz * bOff);
      this._world.add(bld);
      this._roadObjects.push(bld);
    });
  }

  _buildVehicles() {
    this._vehiclesBuilt = true;
    this._meshes = (this._scene3.actors || []).map((def, i) => {
      const color = actorColor(def, i);
      const isBike = def.kind === 'bike' || (def.kind === 'you' && this._svgView.opts?.youIsBike);
      // Bike base is a near-invisible thin frame; visible parts are child meshes below.
      const geo = isBike ? new THREE.BoxGeometry(0.04, 0.02, 0.44) : this._vehicleGeo(def.kind);
      const mat = new THREE.MeshLambertMaterial({ color: new THREE.Color(color) });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData.id = def.id;
      mesh.userData.kind = def.kind;
      mesh.visible = false;
      this._world.add(mesh);

      // ── Bike: two wheels + rider ──────────────────────────────────────────
      // CylinderGeometry rotated PI/2 on Z → axle along X, wheel stands vertical.
      // Wheel radius 0.18 so bottom touches ground (meshHalfH ≈ 0.01 for bike base).
      if (isBike) {
        const wheelMat = new THREE.MeshLambertMaterial({ color: 0x222222 });
        const wheelGeo = new THREE.CylinderGeometry(0.18, 0.18, 0.05, 14);
        const rimMat  = new THREE.MeshLambertMaterial({ color: 0x888888 });
        const rimGeo  = new THREE.CylinderGeometry(0.07, 0.07, 0.06, 10);

        [[-0.18, 'rear'], [0.18, 'front']].forEach(([wz]) => {
          const wheel = new THREE.Mesh(wheelGeo, wheelMat);
          wheel.rotation.z = Math.PI / 2;
          wheel.position.set(0, 0.18, wz);
          mesh.add(wheel);
          const rim = new THREE.Mesh(rimGeo, rimMat); // hub/rim highlight
          rim.rotation.z = Math.PI / 2;
          rim.position.set(0, 0.18, wz);
          mesh.add(rim);
        });

        // Frame tube connecting rear wheel to rider (thin box)
        const frameMat = new THREE.MeshLambertMaterial({ color: 0x444444 });
        const frame = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.03, 0.36), frameMat);
        frame.position.set(0, 0.28, 0);
        mesh.add(frame);

        // Rider torso — colored with actor color
        const torsoMat = new THREE.MeshLambertMaterial({ color: new THREE.Color(color) });
        const torso = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.24, 0.13), torsoMat);
        torso.position.set(0, 0.50, 0.02);
        mesh.add(torso);

        // Head / helmet
        const head = new THREE.Mesh(
          new THREE.BoxGeometry(0.12, 0.12, 0.12),
          new THREE.MeshLambertMaterial({ color: new THREE.Color(color) })
        );
        head.position.set(0, 0.68, 0.02);
        mesh.add(head);

        // Handlebars — wide bar at front, visible from head-on and side
        const hb = new THREE.Mesh(
          new THREE.BoxGeometry(0.28, 0.03, 0.05),
          frameMat
        );
        hb.position.set(0, 0.46, 0.17);
        mesh.add(hb);
      }

      // ── Pedestrian: body cylinder + head sphere ───────────────────────────
      // Use a vivid orange in 3D — the 2D ped color (#F3EBD3 beige) is near-white
      // and invisible against the sky-blue 3D background.
      if (def.kind === 'ped') {
        const pedColor3d = new THREE.Color('#E8702A');
        mesh.material.color.copy(pedColor3d);
        const headMat = new THREE.MeshLambertMaterial({ color: pedColor3d });
        const head = new THREE.Mesh(new THREE.SphereGeometry(0.14, 8, 6), headMat);
        head.position.set(0, 0.39, 0);
        mesh.add(head);
      }

      // Detail children for car-like vehicles.
      // Local +Z = front (direction of travel), local -Z = rear (camera-visible face).
      if (!['ped', 'bike', 'tram', 'bus'].includes(def.kind) && !isBike) {
        const glassMat = new THREE.MeshLambertMaterial({ color: 0x1A2E3A });

        // ── Cabin / greenhouse block ──────────────────────────────────────────
        // Narrower and taller than the body, biased toward the front (+Z) so
        // the trunk is longer and clearly visible from behind — classic sedan profile.
        // Body: 0.52W × 0.3H × 0.9L   Cabin: 0.44W × 0.18H × 0.44L
        // Cabin rear face lands at z = 0.06 − 0.22 = −0.16 (trunk exposed behind it)
        const cabin = new THREE.Mesh(
          new THREE.BoxGeometry(0.44, 0.18, 0.44),
          new THREE.MeshLambertMaterial({ color: new THREE.Color(color) })
        );
        cabin.position.set(0, 0.24, 0.06); // y = body half-height + cabin half-height
        mesh.add(cabin);

        // Rear window — on the cabin rear face (-Z), so it reads as greenhouse glass
        const rw = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.11, 0.04), glassMat);
        rw.position.set(0, 0.24, -0.185); // cabin rear face = 0.06 − 0.22 = −0.16, slightly inset
        mesh.add(rw);

        // Tail lights — on the body rear face (trunk), red corners
        const tlMat = new THREE.MeshLambertMaterial({ color: 0xCC2200, emissive: 0x330000 });
        const tlGeo = new THREE.BoxGeometry(0.13, 0.07, 0.04);
        [-0.16, 0.16].forEach(tx => {
          const tl = new THREE.Mesh(tlGeo, tlMat);
          tl.position.set(tx, 0.04, -0.46);
          mesh.add(tl);
        });

        // Windshield — cabin front face (+Z), visible head-on
        const wind = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.11, 0.04), glassMat);
        wind.position.set(0, 0.24, 0.285);
        mesh.add(wind);

        // Headlights — body front face (+Z), bright yellow
        const hlMat = new THREE.MeshLambertMaterial({ color: 0xFFEE88, emissive: 0x443300 });
        const hlGeo = new THREE.BoxGeometry(0.13, 0.07, 0.04);
        [-0.16, 0.16].forEach(hx => {
          const hl = new THREE.Mesh(hlGeo, hlMat);
          hl.position.set(hx, 0.04, 0.46);
          mesh.add(hl);
        });
      }

      // ── Tram: BVG-style articulated tram ─────────────────────────────────
      // Body: 0.52W × 0.65H × 2.3L  (halfW=0.26, halfH=0.325, halfL=1.15)
      // Local -Z = rear (camera-visible face), local +Z = front (direction of travel)
      if (def.kind === 'tram') {
        const glassMat  = new THREE.MeshLambertMaterial({ color: 0x1A2E3A });
        const skirtMat  = new THREE.MeshLambertMaterial({ color: 0x1A1A1A });
        const stripeMat = new THREE.MeshLambertMaterial({ color: 0xCC1111 }); // BVG red
        const roofMat   = new THREE.MeshLambertMaterial({ color: 0x303030 });

        // Dark undercarriage skirt (bottom band)
        const skirt = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.12, 2.36), skirtMat);
        skirt.position.set(0, -0.265, 0); // bottom of body at y=-0.325, skirt center at -0.325+0.06=-0.265
        mesh.add(skirt);

        // Red BVG accent stripe just above skirt
        const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.545, 0.06, 2.34), stripeMat);
        stripe.position.set(0, -0.145, 0);
        mesh.add(stripe);

        // Window strips — two rows per side, with door gap in the middle.
        // Each strip is a flat pane pressed against the tram side face (x = ±0.265).
        // Windows sit in the upper half of the body (y = 0.08 to 0.28)
        const winH = 0.17; // window height
        const winY = 0.10; // center of window band
        const winDepth = 0.03;
        [[-0.265, 'left'], [0.265, 'right']].forEach(([wx]) => {
          // Rear window section (z = -0.55 to -1.1 → center z = -0.825, length 0.55)
          const wr = new THREE.Mesh(new THREE.BoxGeometry(winDepth, winH, 0.52), glassMat);
          wr.position.set(wx, winY, -0.72);
          mesh.add(wr);
          // Front window section (z = 0.1 to 1.05 → center z = 0.575, length 0.9)
          const wf = new THREE.Mesh(new THREE.BoxGeometry(winDepth, winH, 0.82), glassMat);
          wf.position.set(wx, winY, 0.50);
          mesh.add(wf);
        });

        // Rear face features: destination board (dark top) + window panel
        const destBoard = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.10, winDepth), glassMat);
        destBoard.position.set(0, 0.24, -1.165); // top rear face
        mesh.add(destBoard);
        const rearWin = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.17, winDepth), glassMat);
        rearWin.position.set(0, 0.06, -1.165);
        mesh.add(rearWin);
        // Rear tail lights — two small red squares at bottom corners
        const tramTlMat = new THREE.MeshLambertMaterial({ color: 0xFF2200, emissive: 0x440000 });
        [-0.18, 0.18].forEach(tx => {
          const tl = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.06, winDepth), tramTlMat);
          tl.position.set(tx, -0.17, -1.165);
          mesh.add(tl);
        });

        // Pantograph on roof: base pad + upright post + contact arm
        const panto = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.04, 0.44), roofMat);
        panto.position.set(0, 0.345, 0.2); // just above roof (0.325 + 0.02)
        mesh.add(panto);
        const pantoPost = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.14, 0.04), roofMat);
        pantoPost.position.set(0, 0.415, 0.2);
        mesh.add(pantoPost);
        const pantoArm = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.03, 0.03), roofMat);
        pantoArm.position.set(0, 0.49, 0.2);
        mesh.add(pantoArm);
      }

      this._meshMap.set(def.id, mesh);
      return mesh;
    });
  }

  _buildSigns() {
    const signs = this._scene3.signs || [];
    if (!signs.length) return;

    // Positions mirror the 2D SIGN_POS: { S:[86,112], N:[-86,-112], E:[112,-86], W:[-112,86] }
    const SX = { S:86*SCALE, N:-86*SCALE, E:112*SCALE, W:-112*SCALE };
    const SZ = { S:112*SCALE, N:-112*SCALE, E:-86*SCALE, W:86*SCALE };
    // Face toward approaching traffic (BoxGeometry default +Z face, rotated to face the driver)
    const ROTY = { S:0, N:Math.PI, E:-Math.PI/2, W:Math.PI/2 };
    // Sign face colors by StVO code
    const COLORS = {
      '205':0xFF4444, '206':0xCC2222, '209':0x2244CC, '220':0x2244CC,
      '301':0xFFFFFF, '306':0xFFCC00, '314':0x336633, '274':0xFFFFFF,
      '283':0x4466CC, '625':0xEEEEEE, '720':0x33AA33,
    };
    const poleMat = new THREE.MeshLambertMaterial({ color: 0x888888 });
    const poleH = 1.0;
    const counts = {};

    signs.forEach(s => {
      const at = s.at || 'S';
      if (!SX[at]) return;
      const n = counts[at] || 0; counts[at] = n + 1;
      const sx = SX[at], sz = SZ[at];
      const ry = ROTY[at];
      const sy = poleH - n * 0.15; // stack multiple signs slightly lower

      // Pole
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, sy, 6), poleMat);
      pole.position.set(sx, sy / 2, sz);
      this._world.add(pole); this._roadObjects.push(pole);

      // Sign board — colored box facing approaching traffic
      const color = COLORS[s.code] || 0xDDDDDD;
      const board = new THREE.Mesh(
        new THREE.BoxGeometry(0.28, 0.28, 0.04),
        new THREE.MeshLambertMaterial({ color })
      );
      board.position.set(sx, sy, sz);
      board.rotation.y = ry;
      this._world.add(board); this._roadObjects.push(board);

      // Red border for yield sign (205) — larger box behind the white face
      if (s.code === '205') {
        const inner = new THREE.Mesh(
          new THREE.BoxGeometry(0.22, 0.22, 0.045),
          new THREE.MeshLambertMaterial({ color: 0xFFFFFF })
        );
        inner.position.set(sx, sy, sz);
        inner.rotation.y = ry;
        this._world.add(inner); this._roadObjects.push(inner);
      }
    });
  }

  _buildLights() {
    const road = this._scene3.road || {};
    if (!road.lights || !road.lights.length) return;

    // Mirror the 2D LIGHT_POS: { S:[62,90], N:[-62,-90], E:[90,-40], W:[-90,40] }
    const LX = { S:62*SCALE, N:-62*SCALE, E:90*SCALE,  W:-90*SCALE };
    const LZ = { S:90*SCALE, N:-90*SCALE, E:-40*SCALE, W:40*SCALE  };
    const ROTY = { S:0, N:Math.PI, E:-Math.PI/2, W:Math.PI/2 };

    const poleH    = 1.6;
    const boxHalfH = 0.22;
    const poleMat    = new THREE.MeshLambertMaterial({ color: 0x666666 });
    const housingMat = new THREE.MeshLambertMaterial({ color: 0x111111 });

    // Only build 3D car signals for directions that have car actors — matches 2D filter logic.
    const carDirs = new Set();
    (this._scene3.actors || []).forEach(a => {
      if (a.kind !== 'ped' && a.kind !== 'bike' && a.from && road.lights.includes(a.from)) carDirs.add(a.from);
    });

    road.lights.filter(d => carDirs.has(d)).forEach(d => {
      const lx = LX[d], lz = LZ[d];
      if (lx === undefined) return;
      const ry = ROTY[d];

      // Pole
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, poleH, 6), poleMat);
      pole.position.set(lx, poleH / 2, lz);
      this._world.add(pole); this._roadObjects.push(pole);

      // Housing + lamps in a group so rotation is local
      const grp = new THREE.Group();
      grp.position.set(lx, poleH + boxHalfH, lz);
      grp.rotation.y = ry;
      this._world.add(grp);

      const housing = new THREE.Mesh(new THREE.BoxGeometry(0.14, boxHalfH * 2, 0.10), housingMat);
      grp.add(housing); this._roadObjects.push(housing);

      // Three lamp spheres on the front face (local +Z). Stored for animation.
      const makeLamp = (baseColor, yOff) => {
        const mat = new THREE.MeshLambertMaterial({ color: baseColor });
        const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.038, 8, 6), mat);
        mesh.position.set(0, yOff, 0.058);
        grp.add(mesh); this._roadObjects.push(mesh);
        return mat;
      };

      this._lightHeads3d[d] = {
        red:    makeLamp(0x3a1a1a,  0.13),
        yellow: makeLamp(0x3a3418,  0.00),
        green:  makeLamp(0x173a22, -0.13),
      };
    });
  }

  _buildPedLights() {
    const road = this._scene3.road || {};
    if (!road.lights || !road.lights.length) return;

    const pedDirs = new Set();
    (this._scene3.actors || []).forEach(a => {
      if (a.kind === 'ped' && a.from && road.lights.includes(a.from)) pedDirs.add(a.from);
    });
    if (pedDirs.size === 0) return;

    // Mirror 2D PED_LIGHT_POS: { S:[108,-90], N:[-108,90], E:[114,-108], W:[-114,108] }
    const PLX = { S: 108*SCALE, N: -108*SCALE, E:  114*SCALE, W: -114*SCALE };
    const PLZ = { S: -90*SCALE, N:  90*SCALE,  E: -108*SCALE, W:  108*SCALE };
    const ROTY = { S: 0, N: Math.PI, E: -Math.PI/2, W: Math.PI/2 };

    const poleH    = 1.6;
    const boxHalfH = 0.22; // same as car signal — same size housing
    const poleMat    = new THREE.MeshLambertMaterial({ color: 0x666666 });
    const housingMat = new THREE.MeshLambertMaterial({ color: 0x111111 });

    pedDirs.forEach(d => {
      const lx = PLX[d], lz = PLZ[d];
      if (lx === undefined) return;

      // Pole
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, poleH, 6), poleMat);
      pole.position.set(lx, poleH / 2, lz);
      this._world.add(pole); this._roadObjects.push(pole);

      // Housing group — same size as car signal (2 lamps: red top, green bottom)
      const grp = new THREE.Group();
      grp.position.set(lx, poleH + boxHalfH, lz);
      grp.rotation.y = ROTY[d];
      this._world.add(grp);

      const housing = new THREE.Mesh(new THREE.BoxGeometry(0.14, boxHalfH * 2, 0.10), housingMat);
      grp.add(housing); this._roadObjects.push(housing);

      const makeLamp = (baseColor, yOff) => {
        const mat = new THREE.MeshLambertMaterial({ color: baseColor });
        const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.038, 8, 6), mat);
        mesh.position.set(0, yOff, 0.058);
        grp.add(mesh); this._roadObjects.push(mesh);
        return mat;
      };

      this._pedLightHeads3d[d] = {
        kind: 'ped',
        red:   makeLamp(0x3a1a1a,  0.13),  // top — same y as car red
        green: makeLamp(0x173a22, -0.13),  // bottom — same y as car green
      };
    });
  }

  _setLight3dPed(head, state, t) {
    const C = {
      red:   { off: 0x3a1a1a, on: 0xFF3B30, em: 0x661100 },
      green: { off: 0x173a22, on: 0x34D058, em: 0x114422 },
    };
    head.red.color.setHex(C.red.off);   head.red.emissive.setHex(0x000000);
    head.green.color.setHex(C.green.off); head.green.emissive.setHex(0x000000);
    const showGreen = state === 'green' || (state === 'flash' && Math.floor(t * 2) % 2 === 0);
    if (showGreen) {
      head.green.color.setHex(C.green.on); head.green.emissive.setHex(C.green.em);
    } else if (state === 'red' || state === 'redyellow') {
      head.red.color.setHex(C.red.on); head.red.emissive.setHex(C.red.em);
    }
  }

  _setLight3d(head, state, t) {
    const C = {
      red:    { off: 0x3a1a1a, on: 0xFF3B30, em: 0x661100 },
      yellow: { off: 0x3a3418, on: 0xFFC300, em: 0x665500 },
      green:  { off: 0x173a22, on: 0x34D058, em: 0x114422 },
    };
    // Reset all off
    for (const k of ['red','yellow','green']){
      head[k].color.setHex(C[k].off);
      head[k].emissive.setHex(0x000000);
    }
    const on = k => { head[k].color.setHex(C[k].on); head[k].emissive.setHex(C[k].em); };
    if (state === 'red')      { on('red'); }
    else if (state === 'yellow')   { on('yellow'); }
    else if (state === 'green' || state === 'arrow' || state === 'arrow-left') { on('green'); }
    else if (state === 'redyellow'){ on('red'); on('yellow'); }
    else if (state === 'flash' && Math.floor(t * 2) % 2 === 0) { on('yellow'); }
  }

  // 2D signal HUD — compact SVG panel pinned to top-right of the 3D canvas.
  // If ped actors are present, shows two columns: car signal (left) + Ampelmännchen (right).
  _buildSignalHUD() {
    const road = this._scene3.road || {};
    if (!road.lights || !road.lights.length) return;
    const you = (this._scene3.actors || []).find(a => a.id === 'you');
    const dir = you?.from;
    if (!dir || !road.lights.includes(dir)) return;

    const pedActors = (this._scene3.actors || []).filter(
      a => a.kind === 'ped' && a.from && road.lights.includes(a.from)
    );
    const pedDir = pedActors.length > 0 ? pedActors[0].from : null;
    const hasPed = !!pedDir;

    const NS = 'http://www.w3.org/2000/svg';
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:absolute;top:10px;right:10px;pointer-events:none;z-index:5;';
    const stageEl = this._renderer.domElement.parentElement;
    stageEl.style.position = 'relative';
    stageEl.appendChild(wrap);
    this._hudSvg = wrap;

    const totalW = hasPed ? 84 : 38;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', String(totalW));
    svg.setAttribute('height', '106');
    svg.setAttribute('viewBox', `-${totalW / 2} -53 ${totalW} 106`);
    wrap.appendChild(svg);

    const defs = document.createElementNS(NS, 'defs');
    svg.appendChild(defs);

    // Create element in NS, set attrs, append to parent
    const mkIn = (parent, tag, attrs) => {
      const e = document.createElementNS(NS, tag);
      for (const k in attrs) e.setAttribute(k, attrs[k]);
      parent.appendChild(e);
      return e;
    };

    // Build a housing column group with clip path; returns helpers
    const buildColumn = (xOffset) => {
      const clipId = `hud-${Math.random().toString(36).slice(2)}`;
      const clip = document.createElementNS(NS, 'clipPath');
      clip.setAttribute('id', clipId);
      mkIn(clip, 'rect', { x:-12, y:-50, width:24, height:100, rx:5 });
      defs.appendChild(clip);
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('transform', `translate(${xOffset} 0)`);
      svg.appendChild(g);
      mkIn(g, 'rect', { x:-12, y:-50, width:24, height:100, rx:5, fill:'rgba(0,0,0,.85)' });
      mkIn(g, 'rect', { x:-12, y:-50, width:24, height:100, rx:5, fill:'none', stroke:'#555', 'stroke-width':1 });
      return {
        g,
        mk: (tag, attrs) => mkIn(g, tag, attrs),
        mkClipped: (tag, attrs) => {
          const e = mkIn(g, tag, attrs);
          e.setAttribute('clip-path', `url(#${clipId})`);
          return e;
        },
      };
    };

    // === CAR SIGNAL COLUMN ===
    const { mk: mkCar, mkClipped: mkCarClipped } = buildColumn(hasPed ? -21 : 0);
    const labels = { S:'↑ YOU', N:'↓ YOU', E:'← YOU', W:'→ YOU' };
    mkCar('text', { x:0, y:-38, 'text-anchor':'middle', 'font-size':5.5, 'font-family':'sans-serif', fill:'#777', 'letter-spacing':0.8 }).textContent = labels[dir] || '';
    const rGlow   = mkCarClipped('circle', { cx:0, cy:-20, r:10, fill:'#FF3B30', opacity:0 });
    const yGlow   = mkCarClipped('circle', { cx:0, cy:  4, r:10, fill:'#FFC300', opacity:0 });
    const gGlow   = mkCarClipped('circle', { cx:0, cy: 28, r:10, fill:'#34D058', opacity:0 });
    const red2    = mkCar('circle', { cx:0, cy:-20, r:8, fill:'#3a1a1a' });
    const yellow2 = mkCar('circle', { cx:0, cy:  4, r:8, fill:'#3a3418' });
    const green2  = mkCar('circle', { cx:0, cy: 28, r:8, fill:'#173a22' });
    const arrow   = mkCar('path', { d:'M-5 28 H4 M2 24 L5 28 L2 32', stroke:'#0b2a14', 'stroke-width':2.5, fill:'none', opacity:0 });
    this._hudHead = { lamps: { red: red2, yellow: yellow2, green: green2 }, glows: { red: rGlow, yellow: yGlow, green: gGlow }, arrow };
    this._hudDir = dir;

    // === PED AMPELMÄNNCHEN COLUMN ===
    if (hasPed) {
      const { mk: mkPed, mkClipped: mkPedClipped } = buildColumn(21);
      mkPed('text', { x:0, y:-38, 'text-anchor':'middle', 'font-size':5.5, 'font-family':'sans-serif', fill:'#777', 'letter-spacing':0.8 }).textContent = 'PED';
      // 2 lamps: red at y=-18, green at y=+18 (symmetric since no yellow)
      const pRGlow  = mkPedClipped('circle', { cx:0, cy:-18, r:10, fill:'#FF3B30', opacity:0 });
      const pGGlow  = mkPedClipped('circle', { cx:0, cy: 18, r:10, fill:'#34D058', opacity:0 });
      const pRedLamp   = mkPed('circle', { cx:0, cy:-18, r:8, fill:'#3a1a1a' });
      const pGreenLamp = mkPed('circle', { cx:0, cy: 18, r:8, fill:'#173a22' });
      // Standing Ampelmännchen figure (red lamp), scale 0.5 to fit r=8
      const rF = mkPed('g', { transform:'translate(0 -18) scale(0.5)', fill:'#3a1a1a', stroke:'#3a1a1a', 'stroke-linecap':'round', 'stroke-linejoin':'round' });
      mkIn(rF, 'rect',   { x:-3.5, y:-11, width:7,   height:2.3, rx:0.6 });
      mkIn(rF, 'rect',   { x:-9,   y:-8.7,width:18,  height:2,   rx:0.6 });
      mkIn(rF, 'circle', { cx:0,   cy:-5.8,r:2.6 });
      mkIn(rF, 'rect',   { x:-2.8, y:-3,  width:5.6, height:5.5, rx:0.9 });
      mkIn(rF, 'path',   { d:'M-2.8 -1.5 L-10 0.5 M2.8 -1.5 L10 0.5', 'stroke-width':2.3, fill:'none' });
      mkIn(rF, 'path',   { d:'M-2 2.5 L-2 9 M2 2.5 L2 9',              'stroke-width':2.6, fill:'none' });
      mkIn(rF, 'path',   { d:'M-2 9 L-5 9.5 M2 9 L5 9.5',              'stroke-width':2.1, fill:'none' });
      // Walking Ampelmännchen figure (green lamp), scale 0.5
      const gF = mkPed('g', { transform:'translate(0 18) scale(0.5)', fill:'#173a22', stroke:'#173a22', 'stroke-linecap':'round', 'stroke-linejoin':'round' });
      mkIn(gF, 'rect',   { x:-2,   y:-11, width:7.5, height:2.3, rx:0.6 });
      mkIn(gF, 'rect',   { x:-8.5, y:-8.7,width:18,  height:2,   rx:0.6 });
      mkIn(gF, 'circle', { cx:0.5, cy:-5.8,r:2.6 });
      mkIn(gF, 'rect',   { x:-2,   y:-3,  width:5,   height:5.3, rx:0.9, transform:'rotate(-9 1.5 0)' });
      mkIn(gF, 'path',   { d:'M-2 -1.5 L-9 -5.5',   'stroke-width':2.3, fill:'none' });
      mkIn(gF, 'path',   { d:'M3 -0.5 L8.5 2',       'stroke-width':2.3, fill:'none' });
      mkIn(gF, 'path',   { d:'M-0.5 2.3 L-6 9',      'stroke-width':2.6, fill:'none' });
      mkIn(gF, 'path',   { d:'M2 2.3 L6.5 8.5',      'stroke-width':2.6, fill:'none' });
      mkIn(gF, 'path',   { d:'M-6 9 L-9 9',          'stroke-width':2.1, fill:'none' });
      mkIn(gF, 'path',   { d:'M6.5 8.5 L9 9',        'stroke-width':2.1, fill:'none' });
      this._hudPedHead = { pRGlow, pGGlow, pRedLamp, pGreenLamp, rF, gF };
      this._hudPedDir = pedDir;
    }
  }

  _updateHUD(state, pedState, t) {
    const h = this._hudHead;
    if (!h) return;
    const L = h.lamps, G = h.glows;
    const off = { red:'#3a1a1a', yellow:'#3a3418', green:'#173a22' };
    const on  = { red:'#FF3B30', yellow:'#FFC300', green:'#34D058' };
    for (const k of ['red','yellow','green']){
      L[k].setAttribute('fill', off[k]);
      G[k].setAttribute('opacity', 0);
    }
    h.arrow.setAttribute('opacity', 0);
    const lit = k => { L[k].setAttribute('fill', on[k]); G[k].setAttribute('opacity', 0.18); };
    if      (state==='red')      { lit('red'); }
    else if (state==='yellow')   { lit('yellow'); }
    else if (state==='green')    { lit('green'); }
    else if (state==='redyellow'){ lit('red'); lit('yellow'); }
    else if (state==='flash' && Math.floor(t*2)%2===0) { lit('yellow'); }
    else if (state==='arrow' || state==='arrow-left'){
      lit('green'); h.arrow.setAttribute('opacity', 1);
      if (state==='arrow-left') h.arrow.setAttribute('transform', 'scale(-1 1)');
    }

    // Ped Ampelmännchen column
    const ph = this._hudPedHead;
    if (ph) {
      const rOff = '#3a1a1a', gOff = '#173a22', rOn = '#FF3B30', gOn = '#34D058';
      const figOnRed = '#1a0505', figOnGreen = '#052205';
      const showGreen = pedState === 'green' || (pedState === 'flash' && Math.floor(t * 2) % 2 === 0);
      ph.pRedLamp.setAttribute('fill',  showGreen ? rOff : rOn);
      ph.pRGlow.setAttribute('opacity', showGreen ? 0 : 0.18);
      ph.rF.setAttribute('fill',   showGreen ? rOff : figOnRed);
      ph.rF.setAttribute('stroke', showGreen ? rOff : figOnRed);
      ph.pGreenLamp.setAttribute('fill',  showGreen ? gOn : gOff);
      ph.pGGlow.setAttribute('opacity', showGreen ? 0.18 : 0);
      ph.gF.setAttribute('fill',   showGreen ? figOnGreen : gOff);
      ph.gF.setAttribute('stroke', showGreen ? figOnGreen : gOff);
    }
  }

  _vehicleGeo(kind) {
    switch (kind) {
      case 'ped':       return new THREE.CylinderGeometry(0.14, 0.14, 0.44, 8);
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
      // Orthographic: adjust left/right for aspect ratio, keep top/bottom fixed.
      const half = this._frustumSize / 2;
      const aspect = w / h;
      this._camera.left   = -half * aspect;
      this._camera.right  =  half * aspect;
      this._camera.top    =  half;
      this._camera.bottom = -half;
      this._camera.updateProjectionMatrix();
    }
  }

  setTime(t) {
    this._syncResize();

    // Build vehicles lazily on first setTime (needs DOM for actorColor)
    if (!this._vehiclesBuilt) this._buildVehicles();

    // svgView.setTime(t) was already called by Player before this —
    // actor.px, actor.py, actor.ang are current.
    this._svgView.actors.forEach(actor => {
      const mesh = this._meshMap.get(actor.id);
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

    // Animate traffic light colors — same keyframe lookup as 2D engine
    if (Object.keys(this._lightHeads3d).length || Object.keys(this._pedLightHeads3d).length || this._hudHead) {
      const kf = (this._svgView && this._svgView.lights) || this._scene3.lights || [];
      let cur = {}; kf.forEach(k => { if (k.at <= t) cur = Object.assign({}, cur, k); });
      for (const d in this._lightHeads3d) this._setLight3d(this._lightHeads3d[d], cur[d] || 'off', t);
      for (const d in this._pedLightHeads3d) this._setLight3dPed(this._pedLightHeads3d[d], cur[d] || 'off', t);
      if (this._hudHead) this._updateHUD(cur[this._hudDir] || 'off', cur[this._hudPedDir] || 'off', t);
    }

    this._updateCamera();
    this._renderer.render(this._world, this._camera);
  }

  _meshHalfH(mesh) {
    const params = mesh.geometry.parameters;
    return (params.height ?? params.radiusTop ?? 0.15) / 2;
  }

  _updateCamera() {
    // Isometric: camera direction is fixed (ISO_OFFSET from target).
    // We only translate the target to follow "you", keeping the oblique angle constant.
    const ISO_OFFSET = new THREE.Vector3(1, 1.2, 1).normalize().multiplyScalar(20);

    const you = this._svgView.actors.find(a => a.id === 'you');
    const wantTarget = (you && !you.static)
      ? new THREE.Vector3(you.px * SCALE, 0, you.py * SCALE)
      : new THREE.Vector3(0, 0, 0);

    this._camTarget.lerp(wantTarget, 0.06);
    this._camera.position.copy(this._camTarget).add(ISO_OFFSET);
    this._camera.lookAt(this._camTarget);
  }

  dispose() {
    if (this._hudSvg) this._hudSvg.remove();
    this._renderer.dispose();
    this._meshes.forEach(m => {
      m.geometry.dispose();
      if (m.material.dispose) m.material.dispose();
      m.children.forEach(c => { c.geometry?.dispose(); c.material?.dispose(); });
    });
    this._roadObjects.forEach(obj => {
      obj.geometry.dispose();
      if (obj.material.dispose) obj.material.dispose();
    });
  }
}
