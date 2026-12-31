"""Minimal reader and writer for binary glTF 2.0 (.glb), for build-realistic-head.py. Needs numpy only."""
import json
import struct

import numpy as np

COMPONENT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
COMPONENT_OF = {np.dtype(v): k for k, v in COMPONENT.items()}
WIDTH = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}
TYPE_OF = {v: k for k, v in WIDTH.items() if k != 'MAT4'}


class Glb:
    """A parsed .glb: `json` is the glTF document, `bin` its one binary buffer."""

    def __init__(self, path):
        data = open(path, 'rb').read()
        magic, version, _length = struct.unpack('<III', data[:12])
        if magic != 0x46546C67 or version != 2:
            raise ValueError(f'{path} is not a glTF 2.0 .glb')
        json_len = struct.unpack('<I', data[12:16])[0]
        self.json = json.loads(data[20:20 + json_len])
        start = 20 + json_len + 8
        self.bin = data[start:start + struct.unpack('<I', data[start - 8:start - 4])[0]]

    def _view(self, index, offset, dtype, count, width):
        view = self.json['bufferViews'][index]
        base = view.get('byteOffset', 0) + offset
        item = np.dtype(dtype).itemsize * width
        stride = view.get('byteStride', item)
        if stride == item:
            return np.frombuffer(self.bin, dtype=dtype, count=count * width, offset=base).reshape(count, width)
        rows = [np.frombuffer(self.bin, dtype=dtype, count=width, offset=base + i * stride) for i in range(count)]
        return np.stack(rows)

    def accessor(self, index):
        """The accessor's values as a (count, width) array, with a sparse accessor filled in."""
        acc = self.json['accessors'][index]
        dtype, width, count = COMPONENT[acc['componentType']], WIDTH[acc['type']], acc['count']
        if 'bufferView' in acc:
            out = self._view(acc['bufferView'], acc.get('byteOffset', 0), dtype, count, width).copy()
        else:
            out = np.zeros((count, width), dtype=dtype)
        sparse = acc.get('sparse')
        if sparse:
            ind, val = sparse['indices'], sparse['values']
            where = self._view(ind['bufferView'], ind.get('byteOffset', 0), COMPONENT[ind['componentType']], sparse['count'], 1)[:, 0]
            out[where.astype(np.int64)] = self._view(val['bufferView'], val.get('byteOffset', 0), dtype, sparse['count'], width)
        return out

    def image(self, index):
        view = self.json['bufferViews'][self.json['images'][index]['bufferView']]
        start = view.get('byteOffset', 0)
        return self.bin[start:start + view['byteLength']]


class GlbWriter:
    """Collects buffer views and accessors, then writes one .glb."""

    def __init__(self):
        self.chunks = []
        self.size = 0
        self.views = []
        self.accessors = []

    def view(self, raw, target=None):
        while self.size % 4:
            self.chunks.append(b'\0')
            self.size += 1
        entry = {'buffer': 0, 'byteOffset': self.size, 'byteLength': len(raw)}
        if target:
            entry['target'] = target
        self.chunks.append(raw)
        self.size += len(raw)
        self.views.append(entry)
        return len(self.views) - 1

    def accessor(self, array, target=None, bounds=False, normalized=False):
        array = np.ascontiguousarray(array)
        if array.ndim == 1:
            array = array.reshape(-1, 1)
        entry = {
            'bufferView': self.view(array.tobytes(), target),
            'componentType': COMPONENT_OF[array.dtype],
            'count': int(array.shape[0]),
            'type': TYPE_OF[array.shape[1]],
        }
        if normalized:
            entry['normalized'] = True
        if bounds:
            entry['min'] = [float(v) for v in array.min(axis=0)]
            entry['max'] = [float(v) for v in array.max(axis=0)]
        self.accessors.append(entry)
        return len(self.accessors) - 1

    def sparse_vec3(self, deltas, epsilon):
        """A morph target's deltas, storing only the vertices that move."""
        moved = np.flatnonzero(np.abs(deltas).max(axis=1) > epsilon)
        entry = {'componentType': 5126, 'count': int(deltas.shape[0]), 'type': 'VEC3'}
        kept = deltas[moved].astype(np.float32)
        full = np.zeros_like(deltas, dtype=np.float32)
        full[moved] = kept
        entry['min'] = [float(v) for v in full.min(axis=0)]
        entry['max'] = [float(v) for v in full.max(axis=0)]
        if len(moved):
            index_type = np.uint16 if deltas.shape[0] <= 65535 else np.uint32
            entry['sparse'] = {
                'count': int(len(moved)),
                'indices': {'bufferView': self.view(moved.astype(index_type).tobytes()), 'componentType': COMPONENT_OF[np.dtype(index_type)]},
                'values': {'bufferView': self.view(kept.tobytes())},
            }
        self.accessors.append(entry)
        return len(self.accessors) - 1

    def write(self, path, document):
        document = dict(document)
        document['bufferViews'] = self.views
        document['accessors'] = self.accessors
        while self.size % 4:
            self.chunks.append(b'\0')
            self.size += 1
        document['buffers'] = [{'byteLength': self.size}]
        text = json.dumps(document, separators=(',', ':')).encode('utf-8')
        text += b' ' * (-len(text) % 4)
        body = b''.join(self.chunks)
        with open(path, 'wb') as out:
            out.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(text) + 8 + len(body)))
            out.write(struct.pack('<II', len(text), 0x4E4F534A))
            out.write(text)
            out.write(struct.pack('<II', len(body), 0x004E4942))
            out.write(body)
        return 12 + 8 + len(text) + 8 + len(body)
