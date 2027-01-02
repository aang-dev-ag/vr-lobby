# Box3D for the page

`box3d.wasm` is [Box3D](https://github.com/erincatto/box3d) (MIT, [LICENSE](LICENSE)) with [`shim.c`](shim.c), the few
functions the page calls. [`native.ts`](native.ts) loads it and gives them types; the engine behind it is
[`box3dBackend.ts`](../box3dBackend.ts).

Built here and not taken from npm because the published packages hold v0.1.0 of June 2026, and the work on finding
contacts since then makes a pile about a third cheaper. It also lets a step write all poses to memory at once, where
the package needs several calls for each body.

To build it again, for a newer Box3D or a change in `shim.c`: set `BOX3D_COMMIT` in [`build.sh`](build.sh), install
Emscripten in the version named there ([emsdk](https://github.com/emscripten-core/emsdk)), run `./build.sh`, then the
tests in `web/src/world/`. Commit the new `box3d.wasm`.
