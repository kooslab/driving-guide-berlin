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

    this._roadObjects = [];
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
    this._roadObjects.push(ground);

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

    // Intersection center box
    const center = new THREE.Mesh(new THREE.PlaneGeometry(W, W), matAsp);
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

    // Corner sidewalk blocks (raised kerb)
    const kS = 220 * SCALE; // 4.4 world units
    const kH = 0.12;
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([sx, sz]) => {
      const block = new THREE.Mesh(new THREE.BoxGeometry(kS, kH, kS), matKerb);
      const off = (100 + 110) * SCALE; // 4.2 from center to block center
      block.position.set(sx * off, kH / 2, sz * off);
      this._world.add(block);
      this._roadObjects.push(block);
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
      this._roadObjects.push(bld);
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
    this._roadObjects.forEach(obj => {
      obj.geometry.dispose();
      if (obj.material.dispose) obj.material.dispose();
    });
  }
}
