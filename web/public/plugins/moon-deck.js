/**
 * Moon Deck: the example plugin of the VR Lobby (docs/PLUGINS.md), and what scripts/check-plugins.mjs tries plugins
 * with. A room on the moon: its own sky, ground and light, a lamp that either player presses and both see change, and
 * a screen whose picture one page paints and both see. One file, and nothing but what `ctx` and `env` give.
 */
const COLORS = ['#fbbf24', '#f472b6', '#34d399', '#60a5fa'];

/** The same stars on both pages, without sending them. */
function seeded(seed) {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

function stars(THREE) {
  const random = seeded(11);
  const at = [];
  for (let i = 0; i < 900; i++) {
    const turn = random() * Math.PI * 2;
    const up = random() ** 1.5;
    const flat = Math.sqrt(1 - up * up);
    at.push(Math.cos(turn) * flat * 60, up * 60 - 1, Math.sin(turn) * flat * 60);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(at, 3));
  return new THREE.Points(geometry, new THREE.PointsMaterial({ color: '#e2e8f0', size: 2, sizeAttenuation: false }));
}

function ground(THREE) {
  const random = seeded(7);
  const craters = Array.from({ length: 40 }, () => ({ x: (random() - 0.5) * 60, y: (random() - 0.5) * 60, r: 1 + random() * 4 }));
  const geometry = new THREE.PlaneGeometry(70, 70, 90, 90);
  const { position } = geometry.attributes;
  for (let i = 0; i < position.count; i++) {
    const [x, y] = [position.getX(i), position.getY(i)];
    let height = 0;
    for (const crater of craters) {
      const d = Math.hypot(x - crater.x, y - crater.y) / crater.r;
      if (d < 1.5) height += crater.r * 0.18 * (d < 1 ? d * d - 1 : 0) + crater.r * 0.12 * Math.exp(-((d - 1) ** 2) * 14);
    }
    // Level where the players stand.
    const near = Math.min(1, Math.max(0, (Math.hypot(x, y) - 4) / 5));
    position.setZ(i, height * near - 0.16);
  }
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ color: '#8a8f98' }));
  mesh.rotation.x = -Math.PI / 2;
  return mesh;
}

export default {
  apiVersion: 1,
  id: 'moon-deck',
  name: 'Moon Deck',
  description: 'A quiet deck on the moon, with the earth above it.',

  activate(ctx) {
    /** What both pages have alike. */
    let color = Number(ctx.storage.get('color') ?? 0) % COLORS.length || 0;
    let lamp = null;
    let earth = null;
    let screen = null;
    let painted = -1;
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;

    const show = () => {
      if (lamp) lamp.material.color.set(COLORS[color]);
      painted = -1;
    };
    const choose = (next) => {
      color = next % COLORS.length;
      ctx.storage.set('color', String(color));
      show();
    };
    ctx.net.onMessage((data) => {
      if (Number.isInteger(data?.color)) choose(data.color);
    });
    // The host's is the one that counts when the two meet.
    ctx.net.onPeer((here) => {
      if (here && ctx.net.self() === 0) ctx.net.send({ color });
    });

    const paint = (second) => {
      const g = canvas.getContext('2d');
      g.fillStyle = '#0b1020';
      g.fillRect(0, 0, 640, 360);
      g.fillStyle = COLORS[color];
      g.textAlign = 'center';
      g.font = '600 110px system-ui, sans-serif';
      g.fillText(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }), 320, 200);
      g.font = '30px system-ui, sans-serif';
      g.fillStyle = '#cbd5e1';
      g.fillText('Moon Deck · press the lamp', 320, 285);
      painted = second;
      screen?.changed();
    };

    const environment = {
      interactable: null,
      mount({ THREE, root }) {
        const sky = new THREE.Mesh(new THREE.SphereGeometry(70, 24, 16), new THREE.MeshBasicMaterial({ color: '#04060d', side: THREE.BackSide }));
        const sun = new THREE.DirectionalLight('#fff7e6', 2.2);
        sun.position.set(6, 5, 4);
        earth = new THREE.Mesh(new THREE.SphereGeometry(5, 40, 28), new THREE.MeshLambertMaterial({ color: '#3b82f6', emissive: '#0b2a52' }));
        earth.position.set(-14, 17, -40);
        const deck = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.5, 0.12, 48), new THREE.MeshLambertMaterial({ color: '#334155' }));
        deck.position.set(0, -0.06, 0.8);
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.05, 1, 16), new THREE.MeshLambertMaterial({ color: '#94a3b8' }));
        post.position.set(0, 0.5, 0);
        lamp = new THREE.Mesh(new THREE.SphereGeometry(0.16, 24, 16), new THREE.MeshBasicMaterial());
        lamp.position.set(0, 1.1, 0);
        root.add(sky, stars(THREE), ground(THREE), new THREE.HemisphereLight('#bcd4ff', '#20242c', 0.6), sun, earth, deck, post, lamp);
        show();

        const around = new THREE.Sphere(lamp.position, 0.2);
        const hit = new THREE.Vector3();
        environment.interactable = {
          aim: (source, origin, direction) => (new THREE.Ray(origin, direction).intersectSphere(around, hit) ? hit.distanceTo(origin) : null),
          press() {
            choose(color + 1);
            ctx.net.send({ color });
            return true;
          },
        };
        screen = null;
      },
      update(dtSec) {
        earth.rotation.y += dtSec * 0.03;
        // Null on the guest's page, which gets the host's as video.
        screen ??= ctx.media.shareCanvas({ key: 'clock', canvas, widthM: 1.8, position: [0, 1.9, -1.9], label: 'Moon Deck clock', fps: 5 });
        const second = Math.floor(Date.now() / 1000);
        if (screen && second !== painted) paint(second);
      },
      unmount() {
        lamp = earth = screen = null;
      },
    };
    ctx.rooms.register({ name: 'Moon Deck', description: 'Press the lamp: it changes for both of you.', color: '#94a3b8', environment });
  },
};
