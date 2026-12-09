# Background-removal engine (self-hosted, loaded only on demand)

These files are only fetched when someone taps **Remove background**. They are not precached.

| File | What it is | Licence | Source |
|---|---|---|---|
| `ort.wasm.min.js` | ONNX Runtime Web 1.17.3 (JS) | MIT | https://www.npmjs.com/package/onnxruntime-web/v/1.17.3 |
| `ort-wasm-simd.wasm` | ONNX Runtime Web 1.17.3 WebAssembly (SIMD, single thread), 10.5 MB | MIT | same package, `dist/ort-wasm-simd.wasm` |
| `u2netp.onnx` | U²-Net-P salient-object model, 4.6 MB | Apache-2.0 (Qin et al., https://github.com/xuebinqin/U-2-Net) | ONNX export from https://github.com/danielgatis/rembg/releases/tag/v0.0.0 |
| `bgremove.js` | FieldForge glue: pre/post-processing, edge refinement | this repo | |

SHA-256:
```
654435ead2d823e56d5893ec53be49f6ddb7e827096561aae63501071470cf23  ort.wasm.min.js
6783fcd6647ce1b426a527c31412a9c40894552faa609e9c931b3239a3438071  ort-wasm-simd.wasm
309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8  u2netp.onnx
```

Deliberately not used: `@imgly/background-removal` (AGPL-3.0, commercial licence otherwise), and RMBG-1.4 / RMBG-2.0
(non-commercial licences). This repo has no licence file yet, so only permissive (MIT / Apache-2.0) components were added.

If a larger model is wanted later, swap `u2netp.onnx` and bump the cache name `fieldforge-bgremove-v1` in `sw.js`.
