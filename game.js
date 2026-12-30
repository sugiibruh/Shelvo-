import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import BOXES from './colliders.js';

const GRAVITY = 9.8, ARM_REACH = 1.5, PLAYER_DROP = 0.35, HAND_R = 0.07;
const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const hud = document.getElementById('hud');

// ---------- scene ----------
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.setSize(innerWidth, innerHeight);
renderer.xr.enabled = true;
renderer.xr.setFramebufferScaleFactor(0.9);
document.body.appendChild(renderer.domElement);
document.body.appendChild(VRButton.createButton(renderer));

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x07030f);
scene.fog = new THREE.FogExp2(0x0d0620, 0.028);
const camera = new THREE.PerspectiveCamera(75, innerWidth / innerHeight, 0.05, 80);
const rig = new THREE.Group();
rig.add(camera);
scene.add(rig);
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

scene.add(new THREE.HemisphereLight(0xcdbcff, 0x2a1240, 1.0));
for (const x of [-3, 3]) for (const z of [-8, 0, 8]) {
  const l = new THREE.PointLight(0x9a48ff, 22, 14, 1.8);
  l.position.set(x, 4.7, z);
  scene.add(l);
}

// ---------- collision: spheres against boxes [x0,y0,z0,x1,y1,z1] ----------
function pushOut(p, r) {
  let normal = null;
  for (const b of BOXES) {
    if (p.x < b[0] - r || p.x > b[3] + r || p.y < b[1] - r || p.y > b[4] + r || p.z < b[2] - r || p.z > b[5] + r) continue;
    const c = V(THREE.MathUtils.clamp(p.x, b[0], b[3]), THREE.MathUtils.clamp(p.y, b[1], b[4]), THREE.MathUtils.clamp(p.z, b[2], b[5]));
    const d = p.clone().sub(c);
    const len = d.length();
    if (len >= r) continue;
    let n;
    if (len > 1e-5) {
      n = d.divideScalar(len);
      p.copy(c).addScaledVector(n, r);
    } else {
      // centre is inside the box: leave through the nearest face
      const faces = [[p.x - b[0], -1, 0, 0], [b[3] - p.x, 1, 0, 0], [p.y - b[1], 0, -1, 0],
        [b[4] - p.y, 0, 1, 0], [p.z - b[2], 0, 0, -1], [b[5] - p.z, 0, 0, 1]];
      faces.sort((a, z) => a[0] - z[0]);
      const f = faces[0];
      n = V(f[1], f[2], f[3]);
      p.addScaledVector(n, f[0] + r);
    }
    normal = n;
  }
  return normal;
}

// safety net so nobody can be squeezed out of the room
function keepInside(p) {
  p.x = THREE.MathUtils.clamp(p.x, -7.7, 7.7);
  p.z = THREE.MathUtils.clamp(p.z, -11.65, 11.7);
  p.y = Math.max(p.y, 0);
  return p;
}

// ---------- assets ----------
const loader = new GLTFLoader();
const [lobby, monkey] = await Promise.all([loader.loadAsync('./lobby.glb'), loader.loadAsync('./monkey.glb')]);

function cheapMaterial(m) {
  // Lambert is much faster than the default material on a headset
  return new THREE.MeshLambertMaterial({
    name: m.name, map: m.map, color: m.color, emissive: m.emissive,
    emissiveIntensity: Math.min(m.emissiveIntensity, 2),
  });
}
lobby.scene.traverse(o => { if (o.isMesh) o.material = cheapMaterial(o.material); });
monkey.scene.traverse(o => { if (o.isMesh) { o.material = cheapMaterial(o.material); o.frustumCulled = false; } });
scene.add(lobby.scene);

function makeMonkey(tint) {
  const root = clone(monkey.scene);
  const bones = {}, mats = [];
  root.traverse(o => {
    if (o.isBone) bones[o.name.replace('.', '')] = o;
    if (o.isMesh) {
      o.material = o.material.clone();
      mats.push(o.material);
      if (o.material.name === 'fur' || o.material.name === 'belly') o.material.color.set(tint);
    }
  });
  scene.add(root);
  root.updateMatrixWorld(true);
  const rest = {};
  for (const k in bones) rest[k] = bones[k].quaternion.clone();
  return { root, bones, rest, mats };
}

// Point an arm so its hand reaches a world position
function aimArm(m, side, target) {
  const upper = m.bones['UpperArm' + side];
  if (!upper) return;
  upper.quaternion.copy(m.rest['UpperArm' + side]);
  upper.scale.set(1, 1, 1);
  upper.updateWorldMatrix(true, true);
  const from = upper.getWorldPosition(V());
  const now = m.bones['Hand' + side].getWorldPosition(V()).sub(from);
  const want = target.clone().sub(from);
  const turn = new THREE.Quaternion().setFromUnitVectors(now.clone().normalize(), want.clone().normalize());
  const world = upper.getWorldQuaternion(new THREE.Quaternion()).premultiply(turn);
  const parent = upper.parent.getWorldQuaternion(new THREE.Quaternion());
  upper.quaternion.copy(parent.invert().multiply(world));
  upper.scale.y = THREE.MathUtils.clamp(want.length() / now.length(), 0.25, 1.2);
}

// ---------- tag bots ----------
const bots = [0xff7a5c, 0x72b8ff, 0x8dff8a].map((tint, i) => {
  const m = makeMonkey(tint);
  return { ...m, pos: V((i - 1) * 3, 0, -6), vel: V(), turn: 1, stuck: 0, phase: i * 2 };
});
const player = { pos: V() };
let it = bots[1], cooldown = 6, started = false;

function updateBots(dt, time) {
  cooldown -= dt;
  const everyone = [player, ...bots];
  for (const b of bots) {
    let target;
    if (b === it) {
      target = everyone.filter(e => e !== b).sort((a, c) => a.pos.distanceTo(b.pos) - c.pos.distanceTo(b.pos))[0];
    }
    const dir = b === it ? target.pos.clone().sub(b.pos) : b.pos.clone().sub(it.pos);
    dir.y = 0;
    const far = b !== it && dir.length() > 7;
    dir.normalize();
    if (b.stuck > 0.35) { dir.applyAxisAngle(V(0, 1, 0), b.turn * 1.6); }
    const speed = far ? 0.6 : b === it ? (cooldown > 0 ? 0 : 2.6) : 2.3;
    b.vel.x = dir.x * speed;
    b.vel.z = dir.z * speed;
    b.vel.y -= GRAVITY * dt;
    const before = b.pos.clone();
    b.pos.addScaledVector(b.vel, dt);
    const centre = b.pos.clone().add(V(0, 0.3, 0));
    const n = pushOut(centre, 0.3);
    b.pos.copy(centre).y -= 0.3;
    keepInside(b.pos);
    const moved = Math.hypot(b.pos.x - before.x, b.pos.z - before.z);
    b.stuck = moved < speed * dt * 0.4 ? b.stuck + dt : Math.max(0, b.stuck - dt * 0.5);
    if (b.stuck > 1.2) { b.turn *= -1; b.stuck = 0.4; }
    if (n && n.y > 0.5) b.vel.y = b.stuck > 0.3 ? 4.5 : 0;

    b.root.position.copy(b.pos);
    if (speed > 0) b.root.rotation.y = Math.atan2(dir.x, dir.z);
    b.root.updateMatrixWorld(true);
    const swing = Math.sin(time * 9 + b.phase) * (speed > 1 ? 0.45 : 0.1);
    for (const [side, s] of [['L', 1], ['R', -1]]) {
      const hand = V(s * 0.55, 0.06, 0.1 + swing * s).applyQuaternion(b.root.quaternion).add(b.pos);
      aimArm(b, side, hand);
    }
    for (const mat of b.mats) {
      if (mat.name === 'eye') mat.emissive.set(b === it ? 0xff0000 : 0x000000);
    }
  }
  // tagging
  if (cooldown > 0) return;
  for (const other of everyone) {
    if (other === it) continue;
    const dx = other.pos.x - it.pos.x, dz = other.pos.z - it.pos.z;
    if (Math.hypot(dx, dz) < 0.75 && Math.abs(other.pos.y - it.pos.y) < 1.1) {
      it = other;
      cooldown = 3;
      break;
    }
  }
}

// ---------- messages ----------
const signCanvas = document.createElement('canvas');
signCanvas.width = 512;
signCanvas.height = 96;
const signTex = new THREE.CanvasTexture(signCanvas);
const sign = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.094),
  new THREE.MeshBasicMaterial({ map: signTex, transparent: true, depthTest: false, fog: false }));
sign.position.set(0, 0.22, -0.9);
sign.renderOrder = 10;
sign.visible = false;
camera.add(sign);
let message = '';
function say(text) {
  if (text === message) return;
  message = text;
  hud.textContent = text;
  const g = signCanvas.getContext('2d');
  g.clearRect(0, 0, 512, 96);
  g.font = 'bold 52px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = text.startsWith('YOU') ? '#ff5a5a' : '#eadcff';
  g.fillText(text, 256, 48, 496);
  signTex.needsUpdate = true;
}

// ---------- player: VR (push yourself with your hands) ----------
const self = makeMonkey(0xffffff);
self.root.visible = false;
if (self.bones.Head) self.bones.Head.scale.setScalar(0.001);
const hands = [0, 1].map(i => {
  const grip = renderer.xr.getControllerGrip(i);
  const ctl = renderer.xr.getController(i);
  rig.add(grip, ctl);
  const h = { grip, side: null, pos: V(), contact: null, ready: false };
  ctl.addEventListener('connected', e => { h.side = e.data.handedness === 'left' ? 'L' : 'R'; h.pad = e.data.gamepad; h.ready = false; });
  ctl.addEventListener('disconnected', () => { h.side = null; });
  return h;
});
const velocity = V();
const history = [];
let wasTouching = false, turned = false;

function headPosition() {
  camera.updateWorldMatrix(true, false);
  return camera.getWorldPosition(V());
}

function moveHand(h, target) {
  if (h.contact) {
    const away = target.clone().sub(h.contact.point).dot(h.contact.normal);
    if (away < 0.015 && target.distanceTo(h.contact.point) < 1.0) {
      h.pos.copy(h.contact.point);
      return h.contact.point.clone().sub(target);
    }
    h.contact = null;
  }
  const start = h.pos.clone();
  const steps = Math.min(40, Math.ceil(start.distanceTo(target) / 0.04) || 1);
  for (let s = 1; s <= steps; s++) {
    const p = start.clone().lerp(target, s / steps);
    const n = pushOut(p, HAND_R);
    if (n) {
      h.contact = { point: p.clone(), normal: n };
      h.pos.copy(p);
      return p.clone().sub(target);
    }
  }
  h.pos.copy(target);
  return null;
}

function updateVR(dt) {
  // snap turn with the right stick
  for (const h of hands) {
    if (h.side !== 'R' || !h.pad) continue;
    const x = h.pad.axes[2] || 0;
    if (Math.abs(x) > 0.7 && !turned) {
      const before = headPosition();
      rig.rotation.y -= Math.sign(x) * Math.PI / 6;
      rig.updateMatrixWorld(true);
      rig.position.add(before.sub(headPosition()));
      for (const o of hands) { o.ready = false; o.contact = null; }
    }
    turned = Math.abs(x) > 0.4;
  }

  velocity.y -= GRAVITY * dt;
  const start = rig.position.clone();
  rig.position.addScaledVector(velocity, dt);
  rig.updateMatrixWorld(true);

  const head = headPosition();
  const move = V();
  let touching = 0;
  for (const h of hands) {
    if (!h.side) continue;
    const real = h.grip.getWorldPosition(V());
    const target = head.clone().addScaledVector(real.sub(head), ARM_REACH);
    if (!h.ready) { h.pos.copy(target); h.ready = true; }
    const push = moveHand(h, target);
    if (push) { move.add(push); touching++; }
  }
  if (touching) {
    rig.position.add(move.divideScalar(touching));
    velocity.set(0, 0, 0);
  }

  // keep head and body out of walls and shelves
  rig.updateMatrixWorld(true);
  for (const [drop, r] of [[0, 0.18], [0.65, 0.22]]) {
    const p = headPosition();
    p.y -= drop;
    const q = p.clone();
    const n = pushOut(q, r);
    if (n) {
      rig.position.add(q.sub(p));
      rig.updateMatrixWorld(true);
      if (!touching && velocity.dot(n) < 0) velocity.addScaledVector(n, -velocity.dot(n));
      if (n.y > 0.5) velocity.multiplyScalar(0.85);
    }
  }

  const h0 = headPosition();
  rig.position.x += THREE.MathUtils.clamp(h0.x, -7.7, 7.7) - h0.x;
  rig.position.z += THREE.MathUtils.clamp(h0.z, -11.65, 11.7) - h0.z;
  rig.updateMatrixWorld(true);

  // letting go keeps your momentum
  if (touching) {
    history.push(rig.position.clone().sub(start).divideScalar(dt));
    if (history.length > 6) history.shift();
  } else if (wasTouching && history.length) {
    velocity.copy(history.reduce((a, b) => a.add(b), V()).divideScalar(history.length));
    velocity.multiplyScalar(1.15).clampLength(0, 6.5);
    history.length = 0;
  }
  wasTouching = touching > 0;

  // your own body
  const now = headPosition();
  const look = camera.getWorldDirection(V());
  self.root.position.copy(now);
  self.root.position.y -= 0.72;
  self.root.rotation.y = Math.atan2(look.x, look.z);
  self.root.position.x -= Math.sin(self.root.rotation.y) * 0.12;
  self.root.position.z -= Math.cos(self.root.rotation.y) * 0.12;
  self.root.updateMatrixWorld(true);
  for (const h of hands) if (h.side) aimArm(self, h.side, h.pos);

  player.pos.set(now.x, Math.max(0, now.y - 0.9), now.z);
}

// ---------- player: computer and phone ----------
const keys = {};
let yaw = 0, pitch = 0, jumpPressed = false;
const flat = { pos: V(0, 0, 7), vy: 0, ground: false };
const touchMove = { x: 0, y: 0 };
const touches = new Map();
addEventListener('keydown', e => { keys[e.code] = true; });
addEventListener('keyup', e => { keys[e.code] = false; });
addEventListener('mousemove', e => {
  if (document.pointerLockElement) { yaw -= e.movementX * 0.0025; pitch -= e.movementY * 0.0025; }
});
renderer.domElement.addEventListener('click', () => {
  if (started) renderer.domElement.requestPointerLock?.();
});
renderer.domElement.addEventListener('pointerdown', e => {
  if (e.pointerType === 'touch') {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY, move: e.clientX < innerWidth / 2 });
    document.getElementById('jump').style.display = 'block';
  }
});
addEventListener('pointermove', e => {
  const t = touches.get(e.pointerId);
  if (!t) return;
  if (t.move) {
    touchMove.x = THREE.MathUtils.clamp((e.clientX - t.x) / 60, -1, 1);
    touchMove.y = THREE.MathUtils.clamp((e.clientY - t.y) / 60, -1, 1);
  } else {
    yaw -= (e.clientX - t.x) * 0.006;
    pitch -= (e.clientY - t.y) * 0.006;
    t.x = e.clientX;
    t.y = e.clientY;
  }
});
for (const type of ['pointerup', 'pointercancel']) addEventListener(type, e => {
  if (touches.get(e.pointerId)?.move) touchMove.x = touchMove.y = 0;
  touches.delete(e.pointerId);
});
document.getElementById('jump').addEventListener('pointerdown', () => { jumpPressed = true; });

function updateFlat(dt) {
  pitch = THREE.MathUtils.clamp(pitch, -1.4, 1.4);
  const f = (keys.KeyW ? 1 : 0) - (keys.KeyS ? 1 : 0) - touchMove.y;
  const s = (keys.KeyD ? 1 : 0) - (keys.KeyA ? 1 : 0) + touchMove.x;
  const dir = V(s, 0, -f).clampLength(0, 1).applyAxisAngle(V(0, 1, 0), yaw);
  flat.pos.addScaledVector(dir, (keys.ShiftLeft ? 4 : 2.6) * dt);
  if ((keys.Space || jumpPressed) && flat.ground) flat.vy = 4.6;
  jumpPressed = false;
  flat.vy -= GRAVITY * dt;
  flat.pos.y += flat.vy * dt;
  flat.ground = false;
  for (const h of [0.3, 0.8]) {
    const c = flat.pos.clone().add(V(0, h, 0));
    const before = c.clone();
    const n = pushOut(c, 0.3);
    if (!n) continue;
    flat.pos.add(c.sub(before));
    if (n.y > 0.5) { flat.vy = 0; flat.ground = true; }
    if (n.y < -0.5) flat.vy = Math.min(flat.vy, 0);
  }
  rig.position.set(0, 0, 0);
  rig.rotation.set(0, 0, 0);
  keepInside(flat.pos);
  camera.position.copy(flat.pos).y += 1.0;
  camera.rotation.set(pitch, yaw, 0, 'YXZ');
  player.pos.copy(flat.pos);
}

// ---------- start ----------
const play = document.getElementById('play');
const menu = document.getElementById('menu');
play.disabled = false;
play.textContent = 'Play';
function start() {
  started = true;
  cooldown = 5;
  menu.style.display = 'none';
}
play.addEventListener('click', () => { start(); renderer.domElement.requestPointerLock?.(); });
renderer.xr.addEventListener('sessionstart', () => {
  start();
  rig.position.set(0, -PLAYER_DROP, 7);
  rig.rotation.set(0, 0, 0);
  velocity.set(0, 0, 0);
  self.root.visible = sign.visible = true;
  for (const h of hands) { h.ready = false; h.contact = null; }
});
renderer.xr.addEventListener('sessionend', () => {
  self.root.visible = sign.visible = false;
});

const clock = new THREE.Clock();
let time = 0;
renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 1 / 30);
  time += dt;
  if (renderer.xr.isPresenting) updateVR(dt);
  else if (started) updateFlat(dt);
  else {
    camera.position.set(2, 2.2, 10);
    camera.lookAt(-0.5, 1.6, -6);
  }
  if (started) {
    updateBots(dt, time);
    say(cooldown > 3 ? 'GET READY...' : it === player ? "YOU'RE IT! Tag someone" : 'RUN! Red eyes is it');
  } else {
    for (const b of bots) b.root.position.copy(b.pos);
  }
  renderer.render(scene, camera);
});

// handy for testing in the browser console
window.shelvos = { rig, camera, hands, flat, bots, player };
