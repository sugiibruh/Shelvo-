import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import BOXES from './colliders.js';

// ---------- settings you can tune ----------
const GRAVITY = 9.8;
const HAND_R = 0.055;       // size of the hand for touching things
const REST_HEIGHT = 0.72;   // eye height when your body rests on the floor
const JUMP_UP = 1.45;       // how much a hard push upward is boosted
const JUMP_ALONG = 1.15;    // boost for sideways momentum
const MAX_SPEED = 6.5;

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const Q = () => new THREE.Quaternion();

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

// ---------- sound ----------
const audio = new (window.AudioContext || window.webkitAudioContext)();
const master = audio.createGain();
master.connect(audio.destination);

// warehouse echo
const reverb = audio.createConvolver();
const tail = audio.createBuffer(2, audio.sampleRate * 1.8, audio.sampleRate);
for (let c = 0; c < 2; c++) {
  const d = tail.getChannelData(c);
  let low = 0;
  for (let i = 0; i < d.length; i++) {
    low += 0.35 * (Math.random() * 2 - 1 - low);
    d[i] = low * Math.pow(1 - i / d.length, 3);
  }
}
reverb.buffer = tail;
const wet = audio.createGain();
wet.gain.value = 0.35;
reverb.connect(wet).connect(master);

const SURFACES = ['floor', 'metal', 'card', 'wood', 'barrel'];
const VARIANTS = { floor: 3, metal: 3, card: 3, wood: 3, barrel: 2, step: 3, creak: 2 };
const names = ['jump', 'land', 'ambience', 'bang', 'groan'];
for (const [name, count] of Object.entries(VARIANTS)) for (let i = 1; i <= count; i++) names.push(name + i);
const sounds = {};
const played = {};   // how often each sound has played (for testing)

async function loadSounds() {
  await Promise.all(names.map(async n => {
    try {
      const data = await (await fetch('./snd_' + n + '.wav')).arrayBuffer();
      sounds[n] = await audio.decodeAudioData(data);
    } catch (e) {
      console.warn('missing sound', n);
    }
  }));
}

function play(name, pos, volume = 1) {
  const key = VARIANTS[name] ? name + (1 + Math.floor(Math.random() * VARIANTS[name])) : name;
  if (!sounds[key]) return;
  played[name] = (played[name] || 0) + 1;
  const src = audio.createBufferSource();
  src.buffer = sounds[key];
  src.playbackRate.value = 0.93 + Math.random() * 0.14;
  const gain = audio.createGain();
  gain.gain.value = volume;
  src.connect(gain);
  let out = gain;
  if (pos) {
    out = audio.createPanner();
    out.panningModel = 'HRTF';
    out.refDistance = 1.5;
    out.rolloffFactor = 0.8;
    out.positionX.value = pos.x;
    out.positionY.value = pos.y;
    out.positionZ.value = pos.z;
    gain.connect(out);
  }
  out.connect(master);
  out.connect(reverb);
  src.start();
}

let ambienceOn = false;
function wakeAudio() {
  audio.resume();
  if (ambienceOn || !sounds.ambience) return;
  ambienceOn = true;
  const src = audio.createBufferSource();
  src.buffer = sounds.ambience;
  src.loop = true;
  const gain = audio.createGain();
  gain.gain.value = 0.45;
  src.connect(gain).connect(master);
  src.start();
}
document.addEventListener('click', wakeAudio);

function updateListener() {
  const p = camera.getWorldPosition(V());
  const q = camera.getWorldQuaternion(Q());
  const f = V(0, 0, -1).applyQuaternion(q);
  const u = V(0, 1, 0).applyQuaternion(q);
  const l = audio.listener;
  if (l.positionX) {
    l.positionX.value = p.x; l.positionY.value = p.y; l.positionZ.value = p.z;
    l.forwardX.value = f.x; l.forwardY.value = f.y; l.forwardZ.value = f.z;
    l.upX.value = u.x; l.upY.value = u.y; l.upZ.value = u.z;
  } else {
    l.setPosition(p.x, p.y, p.z);
    l.setOrientation(f.x, f.y, f.z, u.x, u.y, u.z);
  }
}

// creaks and groans from somewhere far off in the shelves
let nextScare = 7;
function updateScares(dt) {
  nextScare -= dt;
  if (nextScare > 0) return;
  nextScare = 8 + Math.random() * 12;
  const kind = ['creak', 'creak', 'bang', 'groan'][Math.floor(Math.random() * 4)];
  play(kind, V(Math.random() < 0.5 ? -7 : 7, 1 + Math.random() * 3, -11 + Math.random() * 22), 0.8);
}

// ---------- collision: spheres against boxes [x0,y0,z0,x1,y1,z1,surface] ----------
let surface = 0;
function pushOut(p, r) {
  let normal = null;
  for (const b of BOXES) {
    if (p.x < b[0] - r || p.x > b[3] + r || p.y < b[1] - r || p.y > b[4] + r || p.z < b[2] - r || p.z > b[5] + r) continue;
    const c = V(THREE.MathUtils.clamp(p.x, b[0], b[3]), THREE.MathUtils.clamp(p.y, b[1], b[4]), THREE.MathUtils.clamp(p.z, b[2], b[5]));
    const d = p.clone().sub(c);
    const len = d.length();
    if (len >= r - 1e-4) continue;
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
    surface = b[6];
  }
  return normal;
}

// ---------- assets ----------
const loader = new GLTFLoader();
const [lobby, monkey] = await Promise.all([loader.loadAsync('./lobby.glb'), loader.loadAsync('./monkey.glb'), loadSounds()]);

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

// ---------- the rigged player model ----------
const body = monkey.scene;
body.visible = false;
scene.add(body);
body.updateMatrixWorld(true);
const bones = {};
body.traverse(o => { if (o.isBone) bones[o.name.replace('.', '')] = o; });
const rest = {};
for (const [name, b] of Object.entries(bones)) {
  rest[name] = { q: b.quaternion.clone(), p: b.position.clone(), model: b.getWorldQuaternion(Q()) };
}
bones.Head.scale.setScalar(0.001);   // hide your own head so it doesn't block your view

const PALM_DOWN = V(0, -1, 0);
const fingers = {};
for (const side of ['L', 'R']) {
  fingers[side] = ['Thumb', 'Index', 'Middle'].map(digit => [1, 2].map(k => {
    const name = digit + k + side;
    const along = V(0, 1, 0).applyQuaternion(rest[name].model);
    const axis = along.cross(PALM_DOWN).normalize().applyQuaternion(rest[name].model.clone().invert());
    return { name, axis };
  }));
}

function curl(side, amounts) {
  fingers[side].forEach((chain, i) => chain.forEach((joint, k) => {
    const angle = 0.08 + amounts[i] * (i === 0 ? 0.6 : 1.15 + k * 0.15);
    bones[joint.name].quaternion.copy(rest[joint.name].q).multiply(Q().setFromAxisAngle(joint.axis, angle));
  }));
}

function aim(bone, child, target) {
  bone.updateWorldMatrix(true, true);
  const from = bone.getWorldPosition(V());
  const now = child.getWorldPosition(V()).sub(from).normalize();
  const want = target.clone().sub(from).normalize();
  const world = bone.getWorldQuaternion(Q()).premultiply(Q().setFromUnitVectors(now, want));
  bone.quaternion.copy(bone.parent.getWorldQuaternion(Q()).invert().multiply(world));
  bone.updateWorldMatrix(false, true);
}

// Two-bone arm: the hand goes to the controller and the elbow bends to fit
function poseArm(side, palm, turn) {
  const upper = bones['UpperArm' + side], lower = bones['LowerArm' + side], hand = bones['Hand' + side];
  for (const [b, name] of [[upper, 'UpperArm'], [lower, 'LowerArm'], [hand, 'Hand']]) {
    b.quaternion.copy(rest[name + side].q);
    b.position.copy(rest[name + side].p);
  }
  upper.updateWorldMatrix(true, true);

  const forward = V(0, 0, -1).applyQuaternion(turn);
  const up = V(0, 1, 0).applyQuaternion(turn);
  const inward = V(side === 'L' ? 1 : -1, 0, 0).applyQuaternion(turn);
  const wrist = palm.clone().addScaledVector(forward, -0.055);

  const shoulder = upper.getWorldPosition(V());
  let a = shoulder.distanceTo(lower.getWorldPosition(V()));
  let b = lower.getWorldPosition(V()).distanceTo(hand.getWorldPosition(V()));
  const dir = wrist.clone().sub(shoulder);
  const reach = dir.length();
  dir.normalize();
  const stretch = THREE.MathUtils.clamp(reach / ((a + b) * 0.998), 1, 1.4);
  lower.position.multiplyScalar(stretch);
  hand.position.multiplyScalar(stretch);
  a *= stretch;
  b *= stretch;
  const d = THREE.MathUtils.clamp(reach, Math.abs(a - b) + 0.01, a + b - 0.0005);
  const along = (a * a - b * b + d * d) / (2 * d);
  const out = Math.sqrt(Math.max(0, a * a - along * along));
  const pole = V(side === 'L' ? 0.7 : -0.7, -1, -0.6).applyQuaternion(body.quaternion);
  pole.addScaledVector(dir, -pole.dot(dir)).normalize();
  const elbow = shoulder.clone().addScaledVector(dir, along).addScaledVector(pole, out);
  aim(upper, lower, elbow);
  aim(lower, hand, shoulder.clone().addScaledVector(dir, d));

  // turn the hand exactly the way the controller is turned
  const restBasis = new THREE.Matrix4().makeBasis(V(side === 'L' ? 1 : -1, 0, 0), V(0, 0, 1), PALM_DOWN);
  const nowBasis = new THREE.Matrix4().makeBasis(forward, up, inward);
  const world = Q().setFromRotationMatrix(nowBasis.multiply(restBasis.transpose())).multiply(rest['Hand' + side].model);
  hand.quaternion.copy(lower.getWorldQuaternion(Q()).invert().multiply(world));
  hand.updateWorldMatrix(false, true);
}

// ---------- VR: push yourself with your hands ----------
const hands = [0, 1].map(i => {
  const grip = renderer.xr.getControllerGrip(i);
  const ctl = renderer.xr.getController(i);
  rig.add(grip, ctl);
  const h = { grip, ctl, side: null, pos: V(), local: V(), contact: null, lift: 0, noGrab: 0, quiet: 0, ready: false, curl: [0, 0, 0] };
  ctl.addEventListener('connected', e => {
    h.side = e.data.handedness === 'left' ? 'L' : 'R';
    h.pad = e.data.gamepad;
    h.ready = false;
  });
  ctl.addEventListener('disconnected', () => { h.side = null; h.contact = null; });
  return h;
});
const velocity = V();
let history = [];
let wasTouching = false, turned = false, placed = false, clockTime = 0;

function headPosition() {
  camera.updateWorldMatrix(true, false);
  return camera.getWorldPosition(V());
}

function impact(h, speed, point) {
  if (h.quiet > 0 || speed < 0.25) return;
  h.quiet = 0.14;
  const volume = THREE.MathUtils.clamp(speed / 2.5, 0.15, 1);
  play(SURFACES[surface], point, volume);
  h.pad?.hapticActuators?.[0]?.pulse(Math.min(1, volume), 25 + volume * 40);
}

// Returns how far your body must move so the hand stays put, or null if it is free
function moveHand(h, target, moved, fall, dt) {
  h.noGrab -= dt;
  h.quiet -= dt;
  if (h.contact) {
    const n = h.contact.normal;
    h.lift = Math.max(0, h.lift + moved.dot(n));   // how far you have pulled back out
    const limit = n.y > 0.5 ? 0.008 : 0.03;
    h.pos.copy(h.contact.point);
    if (h.lift < limit && target.distanceTo(h.contact.point) < 0.6) return h.contact.point.clone().sub(target);
    h.contact = null;
  }
  const start = h.pos.clone();
  const steps = Math.min(40, Math.ceil(start.distanceTo(target) / 0.035) || 1);
  for (let s = 1; s <= steps; s++) {
    const p = start.clone().lerp(target, s / steps);
    const n = pushOut(p, HAND_R);
    if (n && !(h.noGrab > 0 && n.y > 0.5)) {
      h.contact = { point: p.clone(), normal: n };
      h.lift = 0;
      h.pos.copy(p);
      impact(h, Math.max(-moved.dot(n) / dt, -fall.dot(n)), p);
      return p.clone().sub(target);
    }
  }
  h.pos.copy(target);
  return null;
}

function launch() {
  // the fastest short stretch of the last push
  const best = V();
  for (let i = 0; i + 2 < history.length; i++) {
    const v = history[i].v.clone().add(history[i + 1].v).add(history[i + 2].v).divideScalar(3);
    if (v.length() > best.length()) best.copy(v);
  }
  history = [];
  if (best.length() < 0.4) return;
  velocity.set(best.x * JUMP_ALONG, best.y > 0 ? best.y * JUMP_UP : best.y, best.z * JUMP_ALONG).clampLength(0, MAX_SPEED);
  for (const h of hands) { h.contact = null; h.noGrab = 0.22; }
  wasTouching = false;
  if (velocity.y > 1.6) play('jump', null, Math.min(1, velocity.y / 4));
}

function updateVR(dt) {
  if (!placed) {
    if (camera.position.y < 0.3) return;   // wait for the headset to report where you are
    rig.position.y = REST_HEIGHT - camera.position.y;
    placed = true;
  }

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

  // holding on to something stops you falling
  const holding = hands.some(h => h.side && h.contact);
  const fall = velocity.clone();
  if (holding) {
    velocity.set(0, 0, 0);
  } else {
    velocity.y -= GRAVITY * dt;
    rig.position.addScaledVector(velocity, dt);
  }
  rig.updateMatrixWorld(true);

  const start = rig.position.clone();
  const move = V();
  let touching = 0;
  for (const h of hands) {
    if (!h.side) continue;
    const target = h.grip.getWorldPosition(V());
    const local = target.clone().sub(rig.position);
    const moved = h.ready ? local.clone().sub(h.local) : V();
    h.local.copy(local);
    if (!h.ready) { h.pos.copy(target); h.ready = true; }
    const push = moveHand(h, target, moved, fall, dt);
    if (push) { move.add(push); touching++; }
  }
  if (touching) {
    rig.position.add(move.divideScalar(touching));
    velocity.set(0, 0, 0);
  }

  // jumping: take off when a hard push slows down, or when you let go
  clockTime += dt;
  if (touching) {
    history.push({ v: rig.position.clone().sub(start).divideScalar(dt), t: clockTime });
    history = history.filter(e => clockTime - e.t < 0.16);
    wasTouching = true;
    const peak = Math.max(...history.map(e => e.v.y));
    if (history.length > 3 && peak > 1.1 && history.at(-1).v.y < peak * 0.55) launch();
  } else if (wasTouching) {
    wasTouching = false;
    launch();
  }

  // keep head and body out of walls, floor and shelves
  rig.updateMatrixWorld(true);
  for (const [drop, r] of [[0, 0.16], [REST_HEIGHT - 0.2, 0.2]]) {
    const p = headPosition();
    p.y -= drop;
    const q = p.clone();
    const n = pushOut(q, r);
    if (!n) continue;
    rig.position.add(q.sub(p));
    rig.updateMatrixWorld(true);
    const into = velocity.dot(n);
    if (into < 0) {
      if (n.y > 0.5 && into < -2.2) play('land', null, Math.min(1, -into / 5));
      velocity.addScaledVector(n, -into);
      if (n.y > 0.5) { velocity.x *= 0.85; velocity.z *= 0.85; }
    }
  }
  const h0 = headPosition();
  rig.position.x += THREE.MathUtils.clamp(h0.x, -7.7, 7.7) - h0.x;
  rig.position.z += THREE.MathUtils.clamp(h0.z, -11.65, 11.7) - h0.z;
  rig.updateMatrixWorld(true);

  // your own body
  const head = headPosition();
  const yaw = new THREE.Euler().setFromQuaternion(camera.getWorldQuaternion(Q()), 'YXZ').y;
  body.position.set(head.x + Math.sin(yaw) * 0.09, head.y - 0.6, head.z + Math.cos(yaw) * 0.09);
  body.rotation.y = yaw + Math.PI;
  body.updateMatrixWorld(true);
  for (const h of hands) {
    if (!h.side) continue;
    // free hands sit exactly on your controller; touching hands stay on the surface
    const palm = h.contact ? h.contact.point : h.grip.getWorldPosition(V());
    poseArm(h.side, palm, h.ctl.getWorldQuaternion(Q()));
    const b = h.pad?.buttons || [];
    const wanted = [b[3]?.touched || b[4]?.touched || b[5]?.touched ? 1 : 0, b[0]?.value || 0, b[1]?.value || 0];
    wanted.forEach((w, i) => { h.curl[i] += (w - h.curl[i]) * Math.min(1, dt * 18); });
    curl(h.side, h.curl);
  }
}

// ---------- computer and phone ----------
const keys = {};
let yaw = 0, pitch = 0, jumpPressed = false, started = false, stride = 0;
const flat = { pos: V(0, 0, 7), vy: 0, ground: true };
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
  const speed = keys.ShiftLeft ? 4 : 2.6;
  flat.pos.addScaledVector(dir, speed * dt);
  if ((keys.Space || jumpPressed) && flat.ground) { flat.vy = 4.6; play('jump', null, 0.7); }
  jumpPressed = false;
  const wasGround = flat.ground, fallSpeed = flat.vy;
  flat.vy -= GRAVITY * dt;
  flat.pos.y += flat.vy * dt;
  flat.ground = false;
  let under = 0;
  for (const h of [0.3, 0.8]) {
    const c = flat.pos.clone().add(V(0, h, 0));
    const before = c.clone();
    const n = pushOut(c, 0.3);
    if (!n) continue;
    flat.pos.add(c.sub(before));
    if (n.y > 0.5) { flat.vy = 0; flat.ground = true; under = surface; }
    if (n.y < -0.5) flat.vy = Math.min(flat.vy, 0);
  }
  flat.pos.x = THREE.MathUtils.clamp(flat.pos.x, -7.7, 7.7);
  flat.pos.z = THREE.MathUtils.clamp(flat.pos.z, -11.65, 11.7);

  if (flat.ground && !wasGround && fallSpeed < -2.5) play('land', null, Math.min(1, -fallSpeed / 6));
  if (flat.ground && dir.lengthSq() > 0.1) {
    stride += speed * dt;
    if (stride > 1.1) {
      stride = 0;
      play(under === 0 ? 'step' : SURFACES[under], null, 0.35);
    }
  }

  rig.position.set(0, 0, 0);
  rig.rotation.set(0, 0, 0);
  camera.position.copy(flat.pos).y += 1.0;
  camera.rotation.set(pitch, yaw, 0, 'YXZ');
}

// ---------- start ----------
const playButton = document.getElementById('play');
const menu = document.getElementById('menu');
playButton.disabled = false;
playButton.textContent = 'Play';
playButton.addEventListener('click', () => {
  started = true;
  menu.style.display = 'none';
  wakeAudio();
  renderer.domElement.requestPointerLock?.();
});
renderer.xr.addEventListener('sessionstart', () => {
  started = true;
  menu.style.display = 'none';
  wakeAudio();
  camera.position.set(0, 0, 0);   // forget the menu camera before the headset takes over
  camera.quaternion.identity();
  rig.position.set(0, 0, 7);
  rig.rotation.set(0, 0, 0);
  velocity.set(0, 0, 0);
  history = [];
  placed = false;
  body.visible = true;
  for (const h of hands) { h.ready = false; h.contact = null; }
});
renderer.xr.addEventListener('sessionend', () => { body.visible = false; });

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 1 / 30);
  if (renderer.xr.isPresenting) updateVR(dt);
  else if (started) updateFlat(dt);
  else {
    camera.position.set(2, 2.2, 10);
    camera.lookAt(-0.5, 1.6, -6);
  }
  if (started) {
    updateListener();
    updateScares(dt);
  }
  renderer.render(scene, camera);
});

// handy for testing in the browser console
window.shelvos = { rig, camera, hands, flat, bones, velocity, played, sounds, audio };
