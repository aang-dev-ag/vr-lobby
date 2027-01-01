#!/usr/bin/env python3
"""
Builds web/public/avatar/realistic-head.glb, the head-and-shoulders bust of the realistic avatar
(web/src/avatar/realisticHeadRenderer.ts), from a full-body MPFB2 (MakeHuman) export with the
`faceunits01` ARKit shape keys.

Source (CC0): https://github.com/met4citizen/TalkingHead/blob/main/avatars/mpfb.glb
  commit 6318ff8c798e4a661fcd70c9373c4ab789c822bb, 36,815,920 bytes. See web/public/avatar/README.md.

  python -I build-realistic-head.py <mpfb.glb> <out.glb> --gltfpack <path to gltfpack> [--work <dir>]

Needs numpy and Pillow, and gltfpack (https://github.com/zeux/meshoptimizer/releases, MIT; v1.3 was used)
for the simplification. What it does:

  1. Cuts everything below the upper chest and outside the shoulders away.
  2. Replaces the 67-bone skeleton by two bones, `body` and `head`, both at the point between the eyes
     moved back into the skull (the place a headset's pose is given for). The neck blends between them.
  3. Keeps only the 52 ARKit shape keys, in the order of web/src/protocol/arkit52.ts, and only their
     position deltas, stored sparsely.
  4. Splits the skin into `face` (every triangle a shape key moves) and `skin` (the rest: scalp, ears,
     neck, shoulders), so that only the face pays for morphing (docs/research/06, section 4.4).
  5. Thins the eyebrows (they are single hairs), leaves the eyelashes out, simplifies each mesh, and
     repacks and shrinks the textures.
"""
import argparse
import io
import os
import re
import subprocess
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbio import Glb, GlbWriter  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))

# Source space: metres, +Y up, the face looks along +Z (the output looks along -Z).
CUT_Y = 1.325  # below this nothing is kept (upper chest)
CUT_X = 0.215  # outside this nothing is kept (the arms)
# The bust's origin relative to the midpoint of the eyes: as in minimalBustRenderer.ts, the eyes are
# 0.032 m above and 0.098 m in front of the point the head pose is given for.
EYES_ABOVE_ORIGIN = 0.032
EYES_AHEAD_OF_ORIGIN = 0.098
MOVES = 2e-5  # metres: a shape key moves a vertex if its delta is larger

# material of the source -> (name in the output, share of triangles kept by the simplifier)
PARTS = {
    'Human.body': ('skin', 0.62),
    'Human.female_casualsuit01': ('clothes', 0.45),
    'Human.high-poly': ('eyes', 0.4),
    'Human.mindfront_eyebrows_02': ('brows', 1.0),
    'Human.ponytail01': ('hair', 0.5),
    'Human.teeth_base': ('teeth', 0.2),
    'Human.tongue01': ('tongue', 0.6),
}
BROW_HAIRS_KEPT = 12  # one hair in this many
BROW_WIDEN = 3.4  # the hairs that stay are made this much thicker, so that the brow is as dark


def arkit_names():
    text = open(os.path.join(HERE, '..', '..', 'src', 'protocol', 'arkit52.ts'), encoding='utf-8').read()
    block = text[text.index('ARKIT52_NAMES = ['):text.index('] as const')]
    names = re.findall(r"'([A-Za-z]+)'", block)
    assert len(names) == 52, len(names)
    return names


class Part:
    """One mesh: positions, normals, uv, head weight (0 body .. 1 head), triangles, shape keys by name."""

    def __init__(self, name, material, pos, nrm, uv, head, tris, targets, color=None):
        self.name, self.material = name, material
        self.pos, self.nrm, self.uv, self.head, self.tris, self.targets = pos, nrm, uv, head, tris, targets
        self.color = color  # linear RGB per vertex, for a part drawn without a texture

    def keep_triangles(self, mask):
        self.tris = self.tris[mask]
        used = np.unique(self.tris)
        remap = np.full(len(self.pos), -1, dtype=np.int64)
        remap[used] = np.arange(len(used))
        self.pos, self.nrm, self.uv, self.head = self.pos[used], self.nrm[used], self.uv[used], self.head[used]
        if self.color is not None:
            self.color = self.color[used]
        self.targets = {k: v[used] for k, v in self.targets.items()}
        self.tris = remap[self.tris]

    def split(self, mask, name):
        """Takes the triangles of `mask` out into a new part."""
        other = Part(name, self.material, self.pos, self.nrm, self.uv, self.head, self.tris, dict(self.targets), self.color)
        other.keep_triangles(mask)
        self.keep_triangles(~mask)
        return other


def world_matrices(doc):
    nodes = doc['nodes']
    out = [None] * len(nodes)

    def local(node):
        if 'matrix' in node:
            return np.array(node['matrix'], dtype=np.float64).reshape(4, 4).T
        m = np.eye(4)
        x, y, z, w = node.get('rotation', [0, 0, 0, 1])
        m[:3, :3] = [
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ]
        m[:3, :3] *= np.array(node.get('scale', [1, 1, 1]))
        m[:3, 3] = node.get('translation', [0, 0, 0])
        return m

    def walk(index, parent):
        out[index] = parent @ local(nodes[index])
        for child in nodes[index].get('children', []):
            walk(child, out[index])

    for root in doc['scenes'][0]['nodes']:
        walk(root, np.eye(4))
    return out


def head_joints(doc):
    """Which joints of the skin move with the head (1), which half with it (the neck), which not (0)."""
    nodes = doc['nodes']
    by_name = {n.get('name'): i for i, n in enumerate(nodes)}
    share = {}

    def mark(index, value):
        share[index] = value
        for child in nodes[index].get('children', []):
            mark(child, value)

    mark(by_name['Head'], 1.0)
    share[by_name['Neck']] = 0.5
    return np.array([share.get(j, 0.0) for j in doc['skins'][0]['joints']])


def load_parts(src, names):
    doc = src.json
    share = head_joints(doc)
    parts = []
    for mesh in doc['meshes']:
        prim = mesh['primitives'][0]
        material = doc['materials'][prim['material']]['name']
        if material not in PARTS:
            continue
        attrs = prim['attributes']
        joints = src.accessor(attrs['JOINTS_0']).astype(np.int64)
        weights = src.accessor(attrs['WEIGHTS_0']).astype(np.float64)
        weights /= np.maximum(weights.sum(axis=1, keepdims=True), 1e-9)
        head = (share[joints] * weights).sum(axis=1)
        target_names = mesh.get('extras', {}).get('targetNames', [])
        targets = {}
        for name, target in zip(target_names, prim.get('targets', [])):
            if name in names:
                targets[name] = src.accessor(target['POSITION']).astype(np.float32)
        parts.append(
            Part(
                PARTS[material][0],
                material,
                src.accessor(attrs['POSITION']).astype(np.float32),
                src.accessor(attrs['NORMAL']).astype(np.float32),
                src.accessor(attrs['TEXCOORD_0']).astype(np.float32),
                head.astype(np.float32),
                src.accessor(prim['indices']).astype(np.int64).reshape(-1, 3),
                targets,
            )
        )
    return {p.name: p for p in parts}


def components(part):
    """Label of the connected piece each vertex is in (pieces are joined by shared vertices)."""
    parent = np.arange(len(part.pos))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    # Vertices at the same place are one vertex here.
    _, same = np.unique(np.round(part.pos, 6), axis=0, return_inverse=True)
    first = {}
    for i, key in enumerate(same.reshape(-1)):
        if key in first:
            parent[find(i)] = find(first[key])
        else:
            first[key] = i
    for a, b, c in part.tris:
        parent[find(a)] = find(b)
        parent[find(b)] = find(c)
    return np.array([find(i) for i in range(len(parent))])


def thin_hairs(part, keep_one_in, widen):
    label = components(part)
    ids = np.unique(label)
    # In the order they lie along the brow, so that what stays is spread evenly.
    centre = np.array([part.pos[label == i].mean(axis=0) for i in ids])
    order = ids[np.argsort(centre[:, 0])]
    kept = set(order[::keep_one_in].tolist())
    for i in kept:
        at = label == i
        middle = part.pos[at].mean(axis=0)
        axis = np.linalg.svd(part.pos[at] - middle, full_matrices=False)[2][0]
        along = (part.pos[at] - middle) @ axis
        across = part.pos[at] - middle - np.outer(along, axis)
        part.pos[at] = middle + np.outer(along, axis) + across * widen
    part.keep_triangles(np.array([label[t[0]] in kept for t in part.tris]))


def repack_skin(part, image, size=1024):
    """Moves the two regions of the skin texture that the bust uses into a smaller texture of their own."""
    src = Image.open(io.BytesIO(image)).convert('RGB')
    w, h = src.size
    is_head = part.uv[:, 0] > 0.6
    # (region, x, y, width, height) in the new texture
    slots = [(is_head, 0, 0, int(size * 0.62), size), (~is_head, int(size * 0.62), 0, size - int(size * 0.62), size)]
    out = Image.new('RGB', (size, size), src.getpixel((4, 4)))
    uv = part.uv.copy()
    for region, x0, y0, sw, sh in slots:
        if not region.any():
            continue
        pad = 6
        lo = np.floor(part.uv[region].min(axis=0) * [w, h]).astype(int) - pad
        hi = np.ceil(part.uv[region].max(axis=0) * [w, h]).astype(int) + pad
        lo, hi = np.maximum(lo, 0), np.minimum(hi, [w, h])
        scale = min(sw / (hi[0] - lo[0]), sh / (hi[1] - lo[1]), 1.0)
        tw, th = max(1, int((hi[0] - lo[0]) * scale)), max(1, int((hi[1] - lo[1]) * scale))
        out.paste(src.crop((lo[0], lo[1], hi[0], hi[1])).resize((tw, th), Image.LANCZOS), (x0, y0))
        uv[region] = (part.uv[region] * [w, h] - lo) * [tw / (hi[0] - lo[0]), th / (hi[1] - lo[1])] / size + [x0 / size, y0 / size]
        print(f'  skin texture region: {hi[0] - lo[0]}x{hi[1] - lo[1]} px -> {tw}x{th} px')
    part.uv = uv.astype(np.float32)
    return out


def bake_colors(part, image):
    """
    Gives each vertex the colour its texture has there. The teeth and the tongue are small and seen
    only inside an open mouth; without a texture they can be simplified hard, and are two pictures less.
    """
    src = Image.open(io.BytesIO(image)).convert('RGBA')
    w, h = src.size
    pixels = np.asarray(src).astype(np.float32) / 255
    x = np.clip((part.uv[:, 0] * w).astype(int), 0, w - 1)
    y = np.clip((part.uv[:, 1] * h).astype(int), 0, h - 1)
    rgb = pixels[y, x, :3]
    part.color = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4).astype(np.float32)


def encode(image, kind, quality=86):
    data = io.BytesIO()
    if kind == 'image/jpeg':
        image.convert('RGB').save(data, 'JPEG', quality=quality, optimize=True)
    else:
        image.save(data, 'PNG', optimize=True)
    return data.getvalue()


def write_part(path, part, names):
    """One part as a .glb of its own, for gltfpack: dense shape keys, the head weight as two joints."""
    w = GlbWriter()
    prim = {
        'attributes': {
            'POSITION': w.accessor(part.pos, 34962, bounds=True),
            'NORMAL': w.accessor(part.nrm, 34962),
            'TEXCOORD_0': w.accessor(part.uv, 34962),
            'JOINTS_0': w.accessor(np.tile(np.array([[0, 1, 0, 0]], dtype=np.uint8), (len(part.pos), 1)), 34962),
            'WEIGHTS_0': w.accessor(np.stack([1 - part.head, part.head, 0 * part.head, 0 * part.head], axis=1).astype(np.float32), 34962),
        },
        'indices': w.accessor(part.tris.astype(np.uint32).reshape(-1), 34963),
        'material': 0,
    }
    if part.color is not None:
        prim['attributes']['COLOR_0'] = w.accessor(part.color, 34962)
    kept = [n for n in names if n in part.targets]
    if kept:
        prim['targets'] = [{'POSITION': w.accessor(part.targets[n], 34962, bounds=True)} for n in kept]
    mesh = {'name': part.name, 'primitives': [prim]}
    if kept:
        mesh['extras'] = {'targetNames': kept}
        mesh['weights'] = [0.0] * len(kept)
    return w.write(path, {
        'asset': {'version': '2.0'},
        'scene': 0,
        'scenes': [{'nodes': [0, 1, 2]}],
        'nodes': [{'name': 'body'}, {'name': 'head'}, {'name': part.name, 'mesh': 0, 'skin': 0}],
        'skins': [{'joints': [0, 1]}],
        'materials': [{'name': part.name}],
        'meshes': [mesh],
    })


def read_part(path, name, names):
    src = Glb(path)
    prims = [p for m in src.json['meshes'] for p in m['primitives']]
    assert len(prims) == 1, f'{name}: gltfpack made {len(prims)} primitives'
    mesh = src.json['meshes'][0]
    prim = prims[0]
    attrs = prim['attributes']
    joints = src.accessor(attrs['JOINTS_0']).astype(np.int64)
    weights = src.accessor(attrs['WEIGHTS_0']).astype(np.float64)
    if src.json['accessors'][attrs['WEIGHTS_0']].get('normalized'):
        weights /= np.iinfo(src.accessor(attrs['WEIGHTS_0']).dtype).max
    order = [src.json['nodes'][j].get('name') for j in src.json['skins'][0]['joints']]
    head = (weights * (joints == order.index('head'))).sum(axis=1) / np.maximum(weights.sum(axis=1), 1e-9)
    target_names = mesh.get('extras', {}).get('targetNames', [])
    assert len(target_names) == len(prim.get('targets', [])), f'{name}: the shape key names were lost'
    targets = {n: src.accessor(t['POSITION']).astype(np.float32) for n, t in zip(target_names, prim.get('targets', []))}
    nrm = src.accessor(attrs['NORMAL']).astype(np.float32)
    nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-9)
    color = None
    if 'COLOR_0' in attrs:
        color = src.accessor(attrs['COLOR_0']).astype(np.float32)[:, :3]
        if src.json['accessors'][attrs['COLOR_0']].get('normalized'):
            color /= np.iinfo(src.accessor(attrs['COLOR_0']).dtype).max
    return Part(
        name,
        name,
        src.accessor(attrs['POSITION']).astype(np.float32),
        nrm,
        src.accessor(attrs['TEXCOORD_0']).astype(np.float32),
        np.clip(head, 0, 1).astype(np.float32),
        src.accessor(prim['indices']).astype(np.int64).reshape(-1, 3),
        {n: targets[n] for n in names if n in targets},
        color,
    )


def main():
    args = argparse.ArgumentParser()
    args.add_argument('source')
    args.add_argument('out')
    args.add_argument('--gltfpack', required=True)
    args.add_argument('--work', default=None)
    opt = args.parse_args()
    work = opt.work or os.path.join(os.path.dirname(os.path.abspath(opt.out)), '.realistic-head-work')
    os.makedirs(work, exist_ok=True)
    names = arkit_names()

    src = Glb(opt.source)
    doc = src.json
    parts = load_parts(src, names)
    missing = [n for n in names if n not in parts['skin'].targets]
    assert not missing, f'the source has no shape key for {missing}'

    eyes = parts['eyes'].pos
    eye_mid = np.array([0.0, (eyes[:, 1].min() + eyes[:, 1].max()) / 2, (eyes[:, 2].min() + eyes[:, 2].max()) / 2])
    origin = eye_mid - [0, EYES_ABOVE_ORIGIN, EYES_AHEAD_OF_ORIGIN]
    print(f'eyes at {np.round(eye_mid, 4)}, origin at {np.round(origin, 4)}')

    images = {}
    for material in doc['materials']:
        texture = material.get('pbrMetallicRoughness', {}).get('baseColorTexture')
        if texture and material['name'] in PARTS:
            images[PARTS[material['name']][0]] = src.image(doc['textures'][texture['index']]['source'])

    # 1. Cut to a bust.
    for part in parts.values():
        p = part.pos[part.tris]
        part.keep_triangles((p[:, :, 1].min(axis=1) >= CUT_Y) & (np.abs(p[:, :, 0]).max(axis=1) <= CUT_X))
        part.pos = (part.pos - origin).astype(np.float32)
    thin_hairs(parts['brows'], BROW_HAIRS_KEPT, BROW_WIDEN)
    skin_image = repack_skin(parts['skin'], images['skin'])
    for name in ('teeth', 'tongue'):
        bake_colors(parts[name], images[name])

    # 2. Simplify each part.
    for name, part in parts.items():
        ratio = next(r for n, r in PARTS.values() if n == name)
        before = len(part.tris)
        raw, packed = os.path.join(work, f'{name}.raw.glb'), os.path.join(work, f'{name}.packed.glb')
        write_part(raw, part, names)
        if ratio < 1:
            # `-sa`: the teeth are many small closed pieces, which the careful simplifier leaves alone.
            how = ['-si', str(ratio)] + (['-sa'] if name == 'teeth' else [])
            subprocess.run([os.path.abspath(opt.gltfpack), '-i', raw, '-o', packed, '-noq', '-kn', '-km', '-ke', '-kv', *how], check=True, stdout=subprocess.DEVNULL)
            parts[name] = read_part(packed, name, names)
        print(f'  {name}: {before} -> {len(parts[name].tris)} triangles, {len(parts[name].pos)} vertices, {len(parts[name].targets)} shape keys')

    # The room's avatars look along -Z: turn the bust half round (a rotation, so left stays left).
    turn = np.array([-1, 1, -1], dtype=np.float32)
    for part in parts.values():
        part.pos, part.nrm = part.pos * turn, part.nrm * turn
        part.targets = {k: v * turn for k, v in part.targets.items()}
    teeth = parts['teeth'].pos
    mouth = [0.0, float((teeth[:, 1].min() + teeth[:, 1].max()) / 2), float(teeth[:, 2].min()) - 0.01]

    # 3. The face is what a shape key moves; a triangle with one moved corner goes with it.
    skin = parts['skin']
    moved = np.zeros(len(skin.pos), dtype=bool)
    for delta in skin.targets.values():
        moved |= np.abs(delta).max(axis=1) > MOVES
    face = skin.split(moved[skin.tris].any(axis=1), 'face')
    skin.targets = {}
    parts = {'face': face, **parts}
    for name in ('face', 'skin'):
        print(f'  {name}: {len(parts[name].tris)} triangles, {len(parts[name].pos)} vertices, head weight {parts[name].head.min():.2f}..{parts[name].head.max():.2f}')

    # 4. Write.
    w = GlbWriter()
    out_images, textures, materials = [], [], []

    def texture(image, kind):
        out_images.append({'bufferView': w.view(encode(image, kind)), 'mimeType': kind})
        textures.append({'sampler': 0, 'source': len(out_images) - 1})
        return {'index': len(textures) - 1}

    def shrunk(name, size):
        return Image.open(io.BytesIO(images[name])).resize((size, size), Image.LANCZOS)

    skin_texture = texture(skin_image, 'image/jpeg')
    looks = {
        'face': {'pbrMetallicRoughness': {'baseColorTexture': skin_texture, 'metallicFactor': 0, 'roughnessFactor': 0.6}},
        'skin': {'pbrMetallicRoughness': {'baseColorTexture': skin_texture, 'metallicFactor': 0, 'roughnessFactor': 0.6}},
        'clothes': {'pbrMetallicRoughness': {'baseColorTexture': texture(shrunk('clothes', 512), 'image/jpeg'), 'metallicFactor': 0, 'roughnessFactor': 0.8}},
        'eyes': {'pbrMetallicRoughness': {'baseColorTexture': texture(shrunk('eyes', 256).convert('RGBA'), 'image/png'), 'metallicFactor': 0, 'roughnessFactor': 0.35}, 'alphaMode': 'MASK'},
        'brows': {'pbrMetallicRoughness': {'baseColorFactor': [0.09, 0.06, 0.045, 1], 'metallicFactor': 0, 'roughnessFactor': 0.7}},
        'hair': {'pbrMetallicRoughness': {'baseColorTexture': texture(shrunk('hair', 512).convert('RGBA'), 'image/png'), 'metallicFactor': 0, 'roughnessFactor': 0.7}, 'alphaMode': 'MASK', 'alphaCutoff': 0.3},
        'teeth': {'pbrMetallicRoughness': {'metallicFactor': 0, 'roughnessFactor': 0.35}},
        'tongue': {'pbrMetallicRoughness': {'metallicFactor': 0, 'roughnessFactor': 0.8}},
    }
    # `mouth`: where the voice comes from (the spatial sound is put there).
    nodes = [{'name': 'bust', 'children': [1, 2]}, {'name': 'body'}, {'name': 'head', 'children': [3]}, {'name': 'mouth', 'translation': mouth}]
    meshes = []
    total = 0
    for name, part in parts.items():
        materials.append({'name': name, 'doubleSided': name in ('hair', 'brows', 'eyes', 'clothes'), **looks[name]})
        rigid = part.head.min() > 0.995  # moves with the head only: no skinning needed
        attributes = {
            'POSITION': w.accessor(part.pos, 34962, bounds=True),
            'NORMAL': w.accessor(part.nrm, 34962),
            'TEXCOORD_0': w.accessor(part.uv, 34962),
        }
        if part.color is not None:
            attributes['COLOR_0'] = w.accessor(np.round(np.clip(part.color, 0, 1) * 255).astype(np.uint8), 34962, normalized=True)
        if name == 'brows' or part.color is not None:
            del attributes['TEXCOORD_0']
        if not rigid:
            attributes['JOINTS_0'] = w.accessor(np.tile(np.array([[0, 1, 0, 0]], dtype=np.uint8), (len(part.pos), 1)), 34962)
            weight = np.round(part.head * 255).astype(np.uint8)
            attributes['WEIGHTS_0'] = w.accessor(np.stack([255 - weight, weight, 0 * weight, 0 * weight], axis=1), 34962, normalized=True)
        index_type = np.uint16 if len(part.pos) <= 65535 else np.uint32
        prim = {'attributes': attributes, 'indices': w.accessor(part.tris.astype(index_type).reshape(-1), 34963), 'material': len(materials) - 1}
        kept = [n for n in names if n in part.targets and np.abs(part.targets[n]).max() > MOVES]
        mesh = {'name': name, 'primitives': [prim]}
        if kept:
            prim['targets'] = [{'POSITION': w.sparse_vec3(part.targets[n], MOVES)} for n in kept]
            mesh['extras'] = {'targetNames': kept}
            mesh['weights'] = [0.0] * len(kept)
        meshes.append(mesh)
        node = {'name': name, 'mesh': len(meshes) - 1}
        if not rigid:
            node['skin'] = 0
            nodes[0]['children'].append(len(nodes))
        else:
            nodes[2]['children'].append(len(nodes))
        nodes.append(node)
        total += len(part.tris)
        print(f'  wrote {name}: {len(part.tris)} triangles, {len(kept)} shape keys, {"rigid on the head" if rigid else "skinned"}')

    size = w.write(opt.out, {
        'asset': {'version': '2.0', 'generator': 'vr-lobby build-realistic-head.py', 'copyright': 'CC0 1.0: made with MPFB2 (MakeHuman) assets, from met4citizen/TalkingHead avatars/mpfb.glb'},
        'scene': 0,
        'scenes': [{'nodes': [0]}],
        'nodes': nodes,
        'skins': [{'joints': [1, 2]}],
        'samplers': [{'magFilter': 9729, 'minFilter': 9987}],
        'images': out_images,
        'textures': textures,
        'materials': materials,
        'meshes': meshes,
    })
    print(f'{opt.out}: {size} bytes, {total} triangles')


if __name__ == '__main__':
    main()
