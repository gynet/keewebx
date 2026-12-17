// ==UserScript==
// @name         KeeWebX Connect (experimental)
// @namespace    https://keewebx.app/
// @version      0.6.39
// @description  Authorize KeeWebX once and fill accounts on all websites using the existing encrypted Connect protocol. Experimental iOS Safari support.
// @icon         data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAEMklEQVR4nMxXXWwUVRT+7uxsd2bZLtst25Y25UeLgH+0JBAhrTHGGGPiT1blQQ2iZEFjpSovhEAlEtL4oAWbGBcMioka/2qMCWogRKU2aQi1GhF8AJH+rRS7ZVl2Zrszcz0zg822wnS3soXvZebeuXPOd8/9zrn3ipiIbVyU47FnGWd11JrDGa8GZ1WMwYc8wDmSYLyf7PRS8wz1dKeCFVFsY1r2OJbdkF4428AEfQ8DW4gCgIP/zg1XRG0rOzyewDru9kqxrRxsM83UhQKCIqMzxnekBipexadMF8xOSRp6HIxtLbRzE7YP1izNjq222niJy1491k9fSjCt4MMphVeLknH2kel3boIFJVkI0xLwelwluMjabZUiKvxCjn/welEAXzYhGaaEkE/AwaYgakK2jNp7VGz4JIF4il/xH8axhKiyKifDnGTr/jUKb/vdYMm+y44RiP8X60vGnJsI10r4pjEIn+fKkyNBzhfIQQAOcA0fh+fYOxAyFyAdfhnQlP+MWXOHjLpqEQmVo+GNvxH54LzVfystx8NLJDhMLiAwxjxwgFF6M0ZvesImk/gDns5NVlSyUTfHbT07T42i+4yGD4+oOPGXbvXN8jlFgHlyUku6dgO02bZW3YOdFJE9477/0p+xnvcs8mDVUglrV8pYVO6CQTwPHB91tJ0TAcYEKCtboM+ssdpFRMA18OPYd8MAlAwHKRrvrp6JN1f5rf7mr5I4Nqj9fwIWCVGC0rATuqfUaku0FFCHce/iIux6zA/ZzdDTp6E3buC3mIYn3xtB66GLk9oVkQ9mlCN9Vxukg2uRuSWChXND2PdUwFQzRmnJn/voPC2HlpfJ/AgQjMACpB79AQGZoX1dCfySLbI174/k7XxKBEyYef8ZOZ9Xauf99v1JfPlzGlNBzhrIhimyFfPt1Pv4qIqWb5MQYl2YCvImEKmX8fQK2XrvOp1BZF+MCtSL8H7fCNfpr5Ev8iLQUOPG62E7xf4c1hGOxqFrOoQLdomWjmyHMNSDfJAzgRtovfc/H7R2vLTG8cBbcYwoVGmKfFAoMwy3H8zIUDQ2AhcHcjWbG4EZRaR42myES1XVIzJsud9Hz38HVEK5s5XOriLtGQnI3zVSXiZzMQ1zM5pUvjseLMaCMlvxJ8/ZNd4suS0PFY+N4bNuh7r8FevdleyF1LER3NAd7Zq+zc1oBJMgVGwHauehFJa/dg4HTtj1PZYwxo3T592H9OJn7JklToEpQ452Td/M2zR4lF6XOg00Q71srhsdJzOXfgRqq0T81Kddbla0V+yGdmMYXA7BGbybSU2xt2l+63ENQPGLmieiDlwzsA5BVfR284iMaQYlcL8qlH0uYHdliiSzGdMMbqAZrUyx5J3aVR6l08sWbi1LgR3DPCjxTWpbxV6zfZ1cTrNRsOs5ulLB8r0Tr+f/AAAA//8qmFvWAAAABklEQVQDAOX9hz3GdXh6AAAAAElFTkSuQmCC
// @match        https://*/*
// @noframes
// @run-at       document-idle
// @inject-into  content
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @grant        GM.listValues
// @grant        GM.getTab
// @grant        GM.saveTab
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// ==/UserScript==

// Source and build instructions: https://github.com/gynet/KeeWebX/tree/master/extensions/connect/client/userscript
// Start at src/simple-connect.ts for website actions and src/app-authorization.ts for App permissions.
// src/native-connect.ts handles signed requests. src/form-targets.ts checks the target before filling.
/*! KeeWebX license:
MIT License

Copyright (c) 2026 gynet
Copyright (c) 2021 Antelle https://antelle.net

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Preact license:
The MIT License (MIT)

Copyright (c) 2015-present Jason Miller

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

*/

(() => {
  var __create = Object.create;
  var __getProtoOf = Object.getPrototypeOf;
  var __defProp = Object.defineProperty;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  function __accessProp(key) {
    return this[key];
  }
  var __toESMCache_node;
  var __toESMCache_esm;
  var __toESM = (mod, isNodeMode, target) => {
    var canCache = mod != null && typeof mod === "object";
    if (canCache) {
      var cache = isNodeMode ? __toESMCache_node ??= new WeakMap : __toESMCache_esm ??= new WeakMap;
      var cached = cache.get(mod);
      if (cached)
        return cached;
    }
    target = mod != null ? __create(__getProtoOf(mod)) : {};
    const to = isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target;
    for (let key of __getOwnPropNames(mod))
      if (!__hasOwnProp.call(to, key))
        __defProp(to, key, {
          get: __accessProp.bind(mod, key),
          enumerable: true
        });
    if (canCache)
      cache.set(mod, to);
    return to;
  };
  var __toCommonJS = (from) => {
    var entry = (__moduleCache ??= new WeakMap).get(from), desc;
    if (entry)
      return entry;
    entry = __defProp({}, "__esModule", { value: true });
    if (from && typeof from === "object" || typeof from === "function") {
      for (var key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(entry, key))
          __defProp(entry, key, {
            get: __accessProp.bind(from, key),
            enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
          });
    }
    __moduleCache.set(from, entry);
    return entry;
  };
  var __moduleCache;
  var __commonJS = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);
  var __returnValue = (v) => v;
  function __exportSetter(name, newValue) {
    this[name] = __returnValue.bind(null, newValue);
  }
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, {
        get: all[name],
        enumerable: true,
        configurable: true,
        set: __exportSetter.bind(all, name)
      });
  };
  var __esm = (fn, res) => () => (fn && (res = fn(fn = 0)), res);

  // browser-only:crypto
  var exports_crypto = {};
  __export(exports_crypto, {
    default: () => crypto_default
  });
  var crypto_default;
  var init_crypto = __esm(() => {
    crypto_default = {};
  });

  // node_modules/.bun/tweetnacl@1.0.3/node_modules/tweetnacl/nacl-fast.js
  var require_nacl_fast = __commonJS((exports, module) => {
    (function(nacl) {
      var gf = function(init) {
        var i, r = new Float64Array(16);
        if (init)
          for (i = 0;i < init.length; i++)
            r[i] = init[i];
        return r;
      };
      var randombytes = function() {
        throw new Error("no PRNG");
      };
      var _0 = new Uint8Array(16);
      var _9 = new Uint8Array(32);
      _9[0] = 9;
      var gf0 = gf(), gf1 = gf([1]), _121665 = gf([56129, 1]), D = gf([30883, 4953, 19914, 30187, 55467, 16705, 2637, 112, 59544, 30585, 16505, 36039, 65139, 11119, 27886, 20995]), D2 = gf([61785, 9906, 39828, 60374, 45398, 33411, 5274, 224, 53552, 61171, 33010, 6542, 64743, 22239, 55772, 9222]), X = gf([54554, 36645, 11616, 51542, 42930, 38181, 51040, 26924, 56412, 64982, 57905, 49316, 21502, 52590, 14035, 8553]), Y = gf([26200, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214, 26214]), I = gf([41136, 18958, 6951, 50414, 58488, 44335, 6150, 12099, 55207, 15867, 153, 11085, 57099, 20417, 9344, 11139]);
      function ts64(x, i, h, l) {
        x[i] = h >> 24 & 255;
        x[i + 1] = h >> 16 & 255;
        x[i + 2] = h >> 8 & 255;
        x[i + 3] = h & 255;
        x[i + 4] = l >> 24 & 255;
        x[i + 5] = l >> 16 & 255;
        x[i + 6] = l >> 8 & 255;
        x[i + 7] = l & 255;
      }
      function vn(x, xi, y, yi, n) {
        var i, d = 0;
        for (i = 0;i < n; i++)
          d |= x[xi + i] ^ y[yi + i];
        return (1 & d - 1 >>> 8) - 1;
      }
      function crypto_verify_16(x, xi, y, yi) {
        return vn(x, xi, y, yi, 16);
      }
      function crypto_verify_32(x, xi, y, yi) {
        return vn(x, xi, y, yi, 32);
      }
      function core_salsa20(o, p, k, c) {
        var j0 = c[0] & 255 | (c[1] & 255) << 8 | (c[2] & 255) << 16 | (c[3] & 255) << 24, j1 = k[0] & 255 | (k[1] & 255) << 8 | (k[2] & 255) << 16 | (k[3] & 255) << 24, j2 = k[4] & 255 | (k[5] & 255) << 8 | (k[6] & 255) << 16 | (k[7] & 255) << 24, j3 = k[8] & 255 | (k[9] & 255) << 8 | (k[10] & 255) << 16 | (k[11] & 255) << 24, j4 = k[12] & 255 | (k[13] & 255) << 8 | (k[14] & 255) << 16 | (k[15] & 255) << 24, j5 = c[4] & 255 | (c[5] & 255) << 8 | (c[6] & 255) << 16 | (c[7] & 255) << 24, j6 = p[0] & 255 | (p[1] & 255) << 8 | (p[2] & 255) << 16 | (p[3] & 255) << 24, j7 = p[4] & 255 | (p[5] & 255) << 8 | (p[6] & 255) << 16 | (p[7] & 255) << 24, j8 = p[8] & 255 | (p[9] & 255) << 8 | (p[10] & 255) << 16 | (p[11] & 255) << 24, j9 = p[12] & 255 | (p[13] & 255) << 8 | (p[14] & 255) << 16 | (p[15] & 255) << 24, j10 = c[8] & 255 | (c[9] & 255) << 8 | (c[10] & 255) << 16 | (c[11] & 255) << 24, j11 = k[16] & 255 | (k[17] & 255) << 8 | (k[18] & 255) << 16 | (k[19] & 255) << 24, j12 = k[20] & 255 | (k[21] & 255) << 8 | (k[22] & 255) << 16 | (k[23] & 255) << 24, j13 = k[24] & 255 | (k[25] & 255) << 8 | (k[26] & 255) << 16 | (k[27] & 255) << 24, j14 = k[28] & 255 | (k[29] & 255) << 8 | (k[30] & 255) << 16 | (k[31] & 255) << 24, j15 = c[12] & 255 | (c[13] & 255) << 8 | (c[14] & 255) << 16 | (c[15] & 255) << 24;
        var x0 = j0, x1 = j1, x2 = j2, x3 = j3, x4 = j4, x5 = j5, x6 = j6, x7 = j7, x8 = j8, x9 = j9, x10 = j10, x11 = j11, x12 = j12, x13 = j13, x14 = j14, x15 = j15, u;
        for (var i = 0;i < 20; i += 2) {
          u = x0 + x12 | 0;
          x4 ^= u << 7 | u >>> 32 - 7;
          u = x4 + x0 | 0;
          x8 ^= u << 9 | u >>> 32 - 9;
          u = x8 + x4 | 0;
          x12 ^= u << 13 | u >>> 32 - 13;
          u = x12 + x8 | 0;
          x0 ^= u << 18 | u >>> 32 - 18;
          u = x5 + x1 | 0;
          x9 ^= u << 7 | u >>> 32 - 7;
          u = x9 + x5 | 0;
          x13 ^= u << 9 | u >>> 32 - 9;
          u = x13 + x9 | 0;
          x1 ^= u << 13 | u >>> 32 - 13;
          u = x1 + x13 | 0;
          x5 ^= u << 18 | u >>> 32 - 18;
          u = x10 + x6 | 0;
          x14 ^= u << 7 | u >>> 32 - 7;
          u = x14 + x10 | 0;
          x2 ^= u << 9 | u >>> 32 - 9;
          u = x2 + x14 | 0;
          x6 ^= u << 13 | u >>> 32 - 13;
          u = x6 + x2 | 0;
          x10 ^= u << 18 | u >>> 32 - 18;
          u = x15 + x11 | 0;
          x3 ^= u << 7 | u >>> 32 - 7;
          u = x3 + x15 | 0;
          x7 ^= u << 9 | u >>> 32 - 9;
          u = x7 + x3 | 0;
          x11 ^= u << 13 | u >>> 32 - 13;
          u = x11 + x7 | 0;
          x15 ^= u << 18 | u >>> 32 - 18;
          u = x0 + x3 | 0;
          x1 ^= u << 7 | u >>> 32 - 7;
          u = x1 + x0 | 0;
          x2 ^= u << 9 | u >>> 32 - 9;
          u = x2 + x1 | 0;
          x3 ^= u << 13 | u >>> 32 - 13;
          u = x3 + x2 | 0;
          x0 ^= u << 18 | u >>> 32 - 18;
          u = x5 + x4 | 0;
          x6 ^= u << 7 | u >>> 32 - 7;
          u = x6 + x5 | 0;
          x7 ^= u << 9 | u >>> 32 - 9;
          u = x7 + x6 | 0;
          x4 ^= u << 13 | u >>> 32 - 13;
          u = x4 + x7 | 0;
          x5 ^= u << 18 | u >>> 32 - 18;
          u = x10 + x9 | 0;
          x11 ^= u << 7 | u >>> 32 - 7;
          u = x11 + x10 | 0;
          x8 ^= u << 9 | u >>> 32 - 9;
          u = x8 + x11 | 0;
          x9 ^= u << 13 | u >>> 32 - 13;
          u = x9 + x8 | 0;
          x10 ^= u << 18 | u >>> 32 - 18;
          u = x15 + x14 | 0;
          x12 ^= u << 7 | u >>> 32 - 7;
          u = x12 + x15 | 0;
          x13 ^= u << 9 | u >>> 32 - 9;
          u = x13 + x12 | 0;
          x14 ^= u << 13 | u >>> 32 - 13;
          u = x14 + x13 | 0;
          x15 ^= u << 18 | u >>> 32 - 18;
        }
        x0 = x0 + j0 | 0;
        x1 = x1 + j1 | 0;
        x2 = x2 + j2 | 0;
        x3 = x3 + j3 | 0;
        x4 = x4 + j4 | 0;
        x5 = x5 + j5 | 0;
        x6 = x6 + j6 | 0;
        x7 = x7 + j7 | 0;
        x8 = x8 + j8 | 0;
        x9 = x9 + j9 | 0;
        x10 = x10 + j10 | 0;
        x11 = x11 + j11 | 0;
        x12 = x12 + j12 | 0;
        x13 = x13 + j13 | 0;
        x14 = x14 + j14 | 0;
        x15 = x15 + j15 | 0;
        o[0] = x0 >>> 0 & 255;
        o[1] = x0 >>> 8 & 255;
        o[2] = x0 >>> 16 & 255;
        o[3] = x0 >>> 24 & 255;
        o[4] = x1 >>> 0 & 255;
        o[5] = x1 >>> 8 & 255;
        o[6] = x1 >>> 16 & 255;
        o[7] = x1 >>> 24 & 255;
        o[8] = x2 >>> 0 & 255;
        o[9] = x2 >>> 8 & 255;
        o[10] = x2 >>> 16 & 255;
        o[11] = x2 >>> 24 & 255;
        o[12] = x3 >>> 0 & 255;
        o[13] = x3 >>> 8 & 255;
        o[14] = x3 >>> 16 & 255;
        o[15] = x3 >>> 24 & 255;
        o[16] = x4 >>> 0 & 255;
        o[17] = x4 >>> 8 & 255;
        o[18] = x4 >>> 16 & 255;
        o[19] = x4 >>> 24 & 255;
        o[20] = x5 >>> 0 & 255;
        o[21] = x5 >>> 8 & 255;
        o[22] = x5 >>> 16 & 255;
        o[23] = x5 >>> 24 & 255;
        o[24] = x6 >>> 0 & 255;
        o[25] = x6 >>> 8 & 255;
        o[26] = x6 >>> 16 & 255;
        o[27] = x6 >>> 24 & 255;
        o[28] = x7 >>> 0 & 255;
        o[29] = x7 >>> 8 & 255;
        o[30] = x7 >>> 16 & 255;
        o[31] = x7 >>> 24 & 255;
        o[32] = x8 >>> 0 & 255;
        o[33] = x8 >>> 8 & 255;
        o[34] = x8 >>> 16 & 255;
        o[35] = x8 >>> 24 & 255;
        o[36] = x9 >>> 0 & 255;
        o[37] = x9 >>> 8 & 255;
        o[38] = x9 >>> 16 & 255;
        o[39] = x9 >>> 24 & 255;
        o[40] = x10 >>> 0 & 255;
        o[41] = x10 >>> 8 & 255;
        o[42] = x10 >>> 16 & 255;
        o[43] = x10 >>> 24 & 255;
        o[44] = x11 >>> 0 & 255;
        o[45] = x11 >>> 8 & 255;
        o[46] = x11 >>> 16 & 255;
        o[47] = x11 >>> 24 & 255;
        o[48] = x12 >>> 0 & 255;
        o[49] = x12 >>> 8 & 255;
        o[50] = x12 >>> 16 & 255;
        o[51] = x12 >>> 24 & 255;
        o[52] = x13 >>> 0 & 255;
        o[53] = x13 >>> 8 & 255;
        o[54] = x13 >>> 16 & 255;
        o[55] = x13 >>> 24 & 255;
        o[56] = x14 >>> 0 & 255;
        o[57] = x14 >>> 8 & 255;
        o[58] = x14 >>> 16 & 255;
        o[59] = x14 >>> 24 & 255;
        o[60] = x15 >>> 0 & 255;
        o[61] = x15 >>> 8 & 255;
        o[62] = x15 >>> 16 & 255;
        o[63] = x15 >>> 24 & 255;
      }
      function core_hsalsa20(o, p, k, c) {
        var j0 = c[0] & 255 | (c[1] & 255) << 8 | (c[2] & 255) << 16 | (c[3] & 255) << 24, j1 = k[0] & 255 | (k[1] & 255) << 8 | (k[2] & 255) << 16 | (k[3] & 255) << 24, j2 = k[4] & 255 | (k[5] & 255) << 8 | (k[6] & 255) << 16 | (k[7] & 255) << 24, j3 = k[8] & 255 | (k[9] & 255) << 8 | (k[10] & 255) << 16 | (k[11] & 255) << 24, j4 = k[12] & 255 | (k[13] & 255) << 8 | (k[14] & 255) << 16 | (k[15] & 255) << 24, j5 = c[4] & 255 | (c[5] & 255) << 8 | (c[6] & 255) << 16 | (c[7] & 255) << 24, j6 = p[0] & 255 | (p[1] & 255) << 8 | (p[2] & 255) << 16 | (p[3] & 255) << 24, j7 = p[4] & 255 | (p[5] & 255) << 8 | (p[6] & 255) << 16 | (p[7] & 255) << 24, j8 = p[8] & 255 | (p[9] & 255) << 8 | (p[10] & 255) << 16 | (p[11] & 255) << 24, j9 = p[12] & 255 | (p[13] & 255) << 8 | (p[14] & 255) << 16 | (p[15] & 255) << 24, j10 = c[8] & 255 | (c[9] & 255) << 8 | (c[10] & 255) << 16 | (c[11] & 255) << 24, j11 = k[16] & 255 | (k[17] & 255) << 8 | (k[18] & 255) << 16 | (k[19] & 255) << 24, j12 = k[20] & 255 | (k[21] & 255) << 8 | (k[22] & 255) << 16 | (k[23] & 255) << 24, j13 = k[24] & 255 | (k[25] & 255) << 8 | (k[26] & 255) << 16 | (k[27] & 255) << 24, j14 = k[28] & 255 | (k[29] & 255) << 8 | (k[30] & 255) << 16 | (k[31] & 255) << 24, j15 = c[12] & 255 | (c[13] & 255) << 8 | (c[14] & 255) << 16 | (c[15] & 255) << 24;
        var x0 = j0, x1 = j1, x2 = j2, x3 = j3, x4 = j4, x5 = j5, x6 = j6, x7 = j7, x8 = j8, x9 = j9, x10 = j10, x11 = j11, x12 = j12, x13 = j13, x14 = j14, x15 = j15, u;
        for (var i = 0;i < 20; i += 2) {
          u = x0 + x12 | 0;
          x4 ^= u << 7 | u >>> 32 - 7;
          u = x4 + x0 | 0;
          x8 ^= u << 9 | u >>> 32 - 9;
          u = x8 + x4 | 0;
          x12 ^= u << 13 | u >>> 32 - 13;
          u = x12 + x8 | 0;
          x0 ^= u << 18 | u >>> 32 - 18;
          u = x5 + x1 | 0;
          x9 ^= u << 7 | u >>> 32 - 7;
          u = x9 + x5 | 0;
          x13 ^= u << 9 | u >>> 32 - 9;
          u = x13 + x9 | 0;
          x1 ^= u << 13 | u >>> 32 - 13;
          u = x1 + x13 | 0;
          x5 ^= u << 18 | u >>> 32 - 18;
          u = x10 + x6 | 0;
          x14 ^= u << 7 | u >>> 32 - 7;
          u = x14 + x10 | 0;
          x2 ^= u << 9 | u >>> 32 - 9;
          u = x2 + x14 | 0;
          x6 ^= u << 13 | u >>> 32 - 13;
          u = x6 + x2 | 0;
          x10 ^= u << 18 | u >>> 32 - 18;
          u = x15 + x11 | 0;
          x3 ^= u << 7 | u >>> 32 - 7;
          u = x3 + x15 | 0;
          x7 ^= u << 9 | u >>> 32 - 9;
          u = x7 + x3 | 0;
          x11 ^= u << 13 | u >>> 32 - 13;
          u = x11 + x7 | 0;
          x15 ^= u << 18 | u >>> 32 - 18;
          u = x0 + x3 | 0;
          x1 ^= u << 7 | u >>> 32 - 7;
          u = x1 + x0 | 0;
          x2 ^= u << 9 | u >>> 32 - 9;
          u = x2 + x1 | 0;
          x3 ^= u << 13 | u >>> 32 - 13;
          u = x3 + x2 | 0;
          x0 ^= u << 18 | u >>> 32 - 18;
          u = x5 + x4 | 0;
          x6 ^= u << 7 | u >>> 32 - 7;
          u = x6 + x5 | 0;
          x7 ^= u << 9 | u >>> 32 - 9;
          u = x7 + x6 | 0;
          x4 ^= u << 13 | u >>> 32 - 13;
          u = x4 + x7 | 0;
          x5 ^= u << 18 | u >>> 32 - 18;
          u = x10 + x9 | 0;
          x11 ^= u << 7 | u >>> 32 - 7;
          u = x11 + x10 | 0;
          x8 ^= u << 9 | u >>> 32 - 9;
          u = x8 + x11 | 0;
          x9 ^= u << 13 | u >>> 32 - 13;
          u = x9 + x8 | 0;
          x10 ^= u << 18 | u >>> 32 - 18;
          u = x15 + x14 | 0;
          x12 ^= u << 7 | u >>> 32 - 7;
          u = x12 + x15 | 0;
          x13 ^= u << 9 | u >>> 32 - 9;
          u = x13 + x12 | 0;
          x14 ^= u << 13 | u >>> 32 - 13;
          u = x14 + x13 | 0;
          x15 ^= u << 18 | u >>> 32 - 18;
        }
        o[0] = x0 >>> 0 & 255;
        o[1] = x0 >>> 8 & 255;
        o[2] = x0 >>> 16 & 255;
        o[3] = x0 >>> 24 & 255;
        o[4] = x5 >>> 0 & 255;
        o[5] = x5 >>> 8 & 255;
        o[6] = x5 >>> 16 & 255;
        o[7] = x5 >>> 24 & 255;
        o[8] = x10 >>> 0 & 255;
        o[9] = x10 >>> 8 & 255;
        o[10] = x10 >>> 16 & 255;
        o[11] = x10 >>> 24 & 255;
        o[12] = x15 >>> 0 & 255;
        o[13] = x15 >>> 8 & 255;
        o[14] = x15 >>> 16 & 255;
        o[15] = x15 >>> 24 & 255;
        o[16] = x6 >>> 0 & 255;
        o[17] = x6 >>> 8 & 255;
        o[18] = x6 >>> 16 & 255;
        o[19] = x6 >>> 24 & 255;
        o[20] = x7 >>> 0 & 255;
        o[21] = x7 >>> 8 & 255;
        o[22] = x7 >>> 16 & 255;
        o[23] = x7 >>> 24 & 255;
        o[24] = x8 >>> 0 & 255;
        o[25] = x8 >>> 8 & 255;
        o[26] = x8 >>> 16 & 255;
        o[27] = x8 >>> 24 & 255;
        o[28] = x9 >>> 0 & 255;
        o[29] = x9 >>> 8 & 255;
        o[30] = x9 >>> 16 & 255;
        o[31] = x9 >>> 24 & 255;
      }
      function crypto_core_salsa20(out, inp, k, c) {
        core_salsa20(out, inp, k, c);
      }
      function crypto_core_hsalsa20(out, inp, k, c) {
        core_hsalsa20(out, inp, k, c);
      }
      var sigma = new Uint8Array([101, 120, 112, 97, 110, 100, 32, 51, 50, 45, 98, 121, 116, 101, 32, 107]);
      function crypto_stream_salsa20_xor(c, cpos, m, mpos, b, n, k) {
        var z = new Uint8Array(16), x = new Uint8Array(64);
        var u, i;
        for (i = 0;i < 16; i++)
          z[i] = 0;
        for (i = 0;i < 8; i++)
          z[i] = n[i];
        while (b >= 64) {
          crypto_core_salsa20(x, z, k, sigma);
          for (i = 0;i < 64; i++)
            c[cpos + i] = m[mpos + i] ^ x[i];
          u = 1;
          for (i = 8;i < 16; i++) {
            u = u + (z[i] & 255) | 0;
            z[i] = u & 255;
            u >>>= 8;
          }
          b -= 64;
          cpos += 64;
          mpos += 64;
        }
        if (b > 0) {
          crypto_core_salsa20(x, z, k, sigma);
          for (i = 0;i < b; i++)
            c[cpos + i] = m[mpos + i] ^ x[i];
        }
        return 0;
      }
      function crypto_stream_salsa20(c, cpos, b, n, k) {
        var z = new Uint8Array(16), x = new Uint8Array(64);
        var u, i;
        for (i = 0;i < 16; i++)
          z[i] = 0;
        for (i = 0;i < 8; i++)
          z[i] = n[i];
        while (b >= 64) {
          crypto_core_salsa20(x, z, k, sigma);
          for (i = 0;i < 64; i++)
            c[cpos + i] = x[i];
          u = 1;
          for (i = 8;i < 16; i++) {
            u = u + (z[i] & 255) | 0;
            z[i] = u & 255;
            u >>>= 8;
          }
          b -= 64;
          cpos += 64;
        }
        if (b > 0) {
          crypto_core_salsa20(x, z, k, sigma);
          for (i = 0;i < b; i++)
            c[cpos + i] = x[i];
        }
        return 0;
      }
      function crypto_stream(c, cpos, d, n, k) {
        var s = new Uint8Array(32);
        crypto_core_hsalsa20(s, n, k, sigma);
        var sn = new Uint8Array(8);
        for (var i = 0;i < 8; i++)
          sn[i] = n[i + 16];
        return crypto_stream_salsa20(c, cpos, d, sn, s);
      }
      function crypto_stream_xor(c, cpos, m, mpos, d, n, k) {
        var s = new Uint8Array(32);
        crypto_core_hsalsa20(s, n, k, sigma);
        var sn = new Uint8Array(8);
        for (var i = 0;i < 8; i++)
          sn[i] = n[i + 16];
        return crypto_stream_salsa20_xor(c, cpos, m, mpos, d, sn, s);
      }
      var poly1305 = function(key) {
        this.buffer = new Uint8Array(16);
        this.r = new Uint16Array(10);
        this.h = new Uint16Array(10);
        this.pad = new Uint16Array(8);
        this.leftover = 0;
        this.fin = 0;
        var t0, t1, t2, t3, t4, t5, t6, t7;
        t0 = key[0] & 255 | (key[1] & 255) << 8;
        this.r[0] = t0 & 8191;
        t1 = key[2] & 255 | (key[3] & 255) << 8;
        this.r[1] = (t0 >>> 13 | t1 << 3) & 8191;
        t2 = key[4] & 255 | (key[5] & 255) << 8;
        this.r[2] = (t1 >>> 10 | t2 << 6) & 7939;
        t3 = key[6] & 255 | (key[7] & 255) << 8;
        this.r[3] = (t2 >>> 7 | t3 << 9) & 8191;
        t4 = key[8] & 255 | (key[9] & 255) << 8;
        this.r[4] = (t3 >>> 4 | t4 << 12) & 255;
        this.r[5] = t4 >>> 1 & 8190;
        t5 = key[10] & 255 | (key[11] & 255) << 8;
        this.r[6] = (t4 >>> 14 | t5 << 2) & 8191;
        t6 = key[12] & 255 | (key[13] & 255) << 8;
        this.r[7] = (t5 >>> 11 | t6 << 5) & 8065;
        t7 = key[14] & 255 | (key[15] & 255) << 8;
        this.r[8] = (t6 >>> 8 | t7 << 8) & 8191;
        this.r[9] = t7 >>> 5 & 127;
        this.pad[0] = key[16] & 255 | (key[17] & 255) << 8;
        this.pad[1] = key[18] & 255 | (key[19] & 255) << 8;
        this.pad[2] = key[20] & 255 | (key[21] & 255) << 8;
        this.pad[3] = key[22] & 255 | (key[23] & 255) << 8;
        this.pad[4] = key[24] & 255 | (key[25] & 255) << 8;
        this.pad[5] = key[26] & 255 | (key[27] & 255) << 8;
        this.pad[6] = key[28] & 255 | (key[29] & 255) << 8;
        this.pad[7] = key[30] & 255 | (key[31] & 255) << 8;
      };
      poly1305.prototype.blocks = function(m, mpos, bytes) {
        var hibit = this.fin ? 0 : 1 << 11;
        var t0, t1, t2, t3, t4, t5, t6, t7, c;
        var d0, d1, d2, d3, d4, d5, d6, d7, d8, d9;
        var h0 = this.h[0], h1 = this.h[1], h2 = this.h[2], h3 = this.h[3], h4 = this.h[4], h5 = this.h[5], h6 = this.h[6], h7 = this.h[7], h8 = this.h[8], h9 = this.h[9];
        var r0 = this.r[0], r1 = this.r[1], r2 = this.r[2], r3 = this.r[3], r4 = this.r[4], r5 = this.r[5], r6 = this.r[6], r7 = this.r[7], r8 = this.r[8], r9 = this.r[9];
        while (bytes >= 16) {
          t0 = m[mpos + 0] & 255 | (m[mpos + 1] & 255) << 8;
          h0 += t0 & 8191;
          t1 = m[mpos + 2] & 255 | (m[mpos + 3] & 255) << 8;
          h1 += (t0 >>> 13 | t1 << 3) & 8191;
          t2 = m[mpos + 4] & 255 | (m[mpos + 5] & 255) << 8;
          h2 += (t1 >>> 10 | t2 << 6) & 8191;
          t3 = m[mpos + 6] & 255 | (m[mpos + 7] & 255) << 8;
          h3 += (t2 >>> 7 | t3 << 9) & 8191;
          t4 = m[mpos + 8] & 255 | (m[mpos + 9] & 255) << 8;
          h4 += (t3 >>> 4 | t4 << 12) & 8191;
          h5 += t4 >>> 1 & 8191;
          t5 = m[mpos + 10] & 255 | (m[mpos + 11] & 255) << 8;
          h6 += (t4 >>> 14 | t5 << 2) & 8191;
          t6 = m[mpos + 12] & 255 | (m[mpos + 13] & 255) << 8;
          h7 += (t5 >>> 11 | t6 << 5) & 8191;
          t7 = m[mpos + 14] & 255 | (m[mpos + 15] & 255) << 8;
          h8 += (t6 >>> 8 | t7 << 8) & 8191;
          h9 += t7 >>> 5 | hibit;
          c = 0;
          d0 = c;
          d0 += h0 * r0;
          d0 += h1 * (5 * r9);
          d0 += h2 * (5 * r8);
          d0 += h3 * (5 * r7);
          d0 += h4 * (5 * r6);
          c = d0 >>> 13;
          d0 &= 8191;
          d0 += h5 * (5 * r5);
          d0 += h6 * (5 * r4);
          d0 += h7 * (5 * r3);
          d0 += h8 * (5 * r2);
          d0 += h9 * (5 * r1);
          c += d0 >>> 13;
          d0 &= 8191;
          d1 = c;
          d1 += h0 * r1;
          d1 += h1 * r0;
          d1 += h2 * (5 * r9);
          d1 += h3 * (5 * r8);
          d1 += h4 * (5 * r7);
          c = d1 >>> 13;
          d1 &= 8191;
          d1 += h5 * (5 * r6);
          d1 += h6 * (5 * r5);
          d1 += h7 * (5 * r4);
          d1 += h8 * (5 * r3);
          d1 += h9 * (5 * r2);
          c += d1 >>> 13;
          d1 &= 8191;
          d2 = c;
          d2 += h0 * r2;
          d2 += h1 * r1;
          d2 += h2 * r0;
          d2 += h3 * (5 * r9);
          d2 += h4 * (5 * r8);
          c = d2 >>> 13;
          d2 &= 8191;
          d2 += h5 * (5 * r7);
          d2 += h6 * (5 * r6);
          d2 += h7 * (5 * r5);
          d2 += h8 * (5 * r4);
          d2 += h9 * (5 * r3);
          c += d2 >>> 13;
          d2 &= 8191;
          d3 = c;
          d3 += h0 * r3;
          d3 += h1 * r2;
          d3 += h2 * r1;
          d3 += h3 * r0;
          d3 += h4 * (5 * r9);
          c = d3 >>> 13;
          d3 &= 8191;
          d3 += h5 * (5 * r8);
          d3 += h6 * (5 * r7);
          d3 += h7 * (5 * r6);
          d3 += h8 * (5 * r5);
          d3 += h9 * (5 * r4);
          c += d3 >>> 13;
          d3 &= 8191;
          d4 = c;
          d4 += h0 * r4;
          d4 += h1 * r3;
          d4 += h2 * r2;
          d4 += h3 * r1;
          d4 += h4 * r0;
          c = d4 >>> 13;
          d4 &= 8191;
          d4 += h5 * (5 * r9);
          d4 += h6 * (5 * r8);
          d4 += h7 * (5 * r7);
          d4 += h8 * (5 * r6);
          d4 += h9 * (5 * r5);
          c += d4 >>> 13;
          d4 &= 8191;
          d5 = c;
          d5 += h0 * r5;
          d5 += h1 * r4;
          d5 += h2 * r3;
          d5 += h3 * r2;
          d5 += h4 * r1;
          c = d5 >>> 13;
          d5 &= 8191;
          d5 += h5 * r0;
          d5 += h6 * (5 * r9);
          d5 += h7 * (5 * r8);
          d5 += h8 * (5 * r7);
          d5 += h9 * (5 * r6);
          c += d5 >>> 13;
          d5 &= 8191;
          d6 = c;
          d6 += h0 * r6;
          d6 += h1 * r5;
          d6 += h2 * r4;
          d6 += h3 * r3;
          d6 += h4 * r2;
          c = d6 >>> 13;
          d6 &= 8191;
          d6 += h5 * r1;
          d6 += h6 * r0;
          d6 += h7 * (5 * r9);
          d6 += h8 * (5 * r8);
          d6 += h9 * (5 * r7);
          c += d6 >>> 13;
          d6 &= 8191;
          d7 = c;
          d7 += h0 * r7;
          d7 += h1 * r6;
          d7 += h2 * r5;
          d7 += h3 * r4;
          d7 += h4 * r3;
          c = d7 >>> 13;
          d7 &= 8191;
          d7 += h5 * r2;
          d7 += h6 * r1;
          d7 += h7 * r0;
          d7 += h8 * (5 * r9);
          d7 += h9 * (5 * r8);
          c += d7 >>> 13;
          d7 &= 8191;
          d8 = c;
          d8 += h0 * r8;
          d8 += h1 * r7;
          d8 += h2 * r6;
          d8 += h3 * r5;
          d8 += h4 * r4;
          c = d8 >>> 13;
          d8 &= 8191;
          d8 += h5 * r3;
          d8 += h6 * r2;
          d8 += h7 * r1;
          d8 += h8 * r0;
          d8 += h9 * (5 * r9);
          c += d8 >>> 13;
          d8 &= 8191;
          d9 = c;
          d9 += h0 * r9;
          d9 += h1 * r8;
          d9 += h2 * r7;
          d9 += h3 * r6;
          d9 += h4 * r5;
          c = d9 >>> 13;
          d9 &= 8191;
          d9 += h5 * r4;
          d9 += h6 * r3;
          d9 += h7 * r2;
          d9 += h8 * r1;
          d9 += h9 * r0;
          c += d9 >>> 13;
          d9 &= 8191;
          c = (c << 2) + c | 0;
          c = c + d0 | 0;
          d0 = c & 8191;
          c = c >>> 13;
          d1 += c;
          h0 = d0;
          h1 = d1;
          h2 = d2;
          h3 = d3;
          h4 = d4;
          h5 = d5;
          h6 = d6;
          h7 = d7;
          h8 = d8;
          h9 = d9;
          mpos += 16;
          bytes -= 16;
        }
        this.h[0] = h0;
        this.h[1] = h1;
        this.h[2] = h2;
        this.h[3] = h3;
        this.h[4] = h4;
        this.h[5] = h5;
        this.h[6] = h6;
        this.h[7] = h7;
        this.h[8] = h8;
        this.h[9] = h9;
      };
      poly1305.prototype.finish = function(mac, macpos) {
        var g = new Uint16Array(10);
        var c, mask, f, i;
        if (this.leftover) {
          i = this.leftover;
          this.buffer[i++] = 1;
          for (;i < 16; i++)
            this.buffer[i] = 0;
          this.fin = 1;
          this.blocks(this.buffer, 0, 16);
        }
        c = this.h[1] >>> 13;
        this.h[1] &= 8191;
        for (i = 2;i < 10; i++) {
          this.h[i] += c;
          c = this.h[i] >>> 13;
          this.h[i] &= 8191;
        }
        this.h[0] += c * 5;
        c = this.h[0] >>> 13;
        this.h[0] &= 8191;
        this.h[1] += c;
        c = this.h[1] >>> 13;
        this.h[1] &= 8191;
        this.h[2] += c;
        g[0] = this.h[0] + 5;
        c = g[0] >>> 13;
        g[0] &= 8191;
        for (i = 1;i < 10; i++) {
          g[i] = this.h[i] + c;
          c = g[i] >>> 13;
          g[i] &= 8191;
        }
        g[9] -= 1 << 13;
        mask = (c ^ 1) - 1;
        for (i = 0;i < 10; i++)
          g[i] &= mask;
        mask = ~mask;
        for (i = 0;i < 10; i++)
          this.h[i] = this.h[i] & mask | g[i];
        this.h[0] = (this.h[0] | this.h[1] << 13) & 65535;
        this.h[1] = (this.h[1] >>> 3 | this.h[2] << 10) & 65535;
        this.h[2] = (this.h[2] >>> 6 | this.h[3] << 7) & 65535;
        this.h[3] = (this.h[3] >>> 9 | this.h[4] << 4) & 65535;
        this.h[4] = (this.h[4] >>> 12 | this.h[5] << 1 | this.h[6] << 14) & 65535;
        this.h[5] = (this.h[6] >>> 2 | this.h[7] << 11) & 65535;
        this.h[6] = (this.h[7] >>> 5 | this.h[8] << 8) & 65535;
        this.h[7] = (this.h[8] >>> 8 | this.h[9] << 5) & 65535;
        f = this.h[0] + this.pad[0];
        this.h[0] = f & 65535;
        for (i = 1;i < 8; i++) {
          f = (this.h[i] + this.pad[i] | 0) + (f >>> 16) | 0;
          this.h[i] = f & 65535;
        }
        mac[macpos + 0] = this.h[0] >>> 0 & 255;
        mac[macpos + 1] = this.h[0] >>> 8 & 255;
        mac[macpos + 2] = this.h[1] >>> 0 & 255;
        mac[macpos + 3] = this.h[1] >>> 8 & 255;
        mac[macpos + 4] = this.h[2] >>> 0 & 255;
        mac[macpos + 5] = this.h[2] >>> 8 & 255;
        mac[macpos + 6] = this.h[3] >>> 0 & 255;
        mac[macpos + 7] = this.h[3] >>> 8 & 255;
        mac[macpos + 8] = this.h[4] >>> 0 & 255;
        mac[macpos + 9] = this.h[4] >>> 8 & 255;
        mac[macpos + 10] = this.h[5] >>> 0 & 255;
        mac[macpos + 11] = this.h[5] >>> 8 & 255;
        mac[macpos + 12] = this.h[6] >>> 0 & 255;
        mac[macpos + 13] = this.h[6] >>> 8 & 255;
        mac[macpos + 14] = this.h[7] >>> 0 & 255;
        mac[macpos + 15] = this.h[7] >>> 8 & 255;
      };
      poly1305.prototype.update = function(m, mpos, bytes) {
        var i, want;
        if (this.leftover) {
          want = 16 - this.leftover;
          if (want > bytes)
            want = bytes;
          for (i = 0;i < want; i++)
            this.buffer[this.leftover + i] = m[mpos + i];
          bytes -= want;
          mpos += want;
          this.leftover += want;
          if (this.leftover < 16)
            return;
          this.blocks(this.buffer, 0, 16);
          this.leftover = 0;
        }
        if (bytes >= 16) {
          want = bytes - bytes % 16;
          this.blocks(m, mpos, want);
          mpos += want;
          bytes -= want;
        }
        if (bytes) {
          for (i = 0;i < bytes; i++)
            this.buffer[this.leftover + i] = m[mpos + i];
          this.leftover += bytes;
        }
      };
      function crypto_onetimeauth(out, outpos, m, mpos, n, k) {
        var s = new poly1305(k);
        s.update(m, mpos, n);
        s.finish(out, outpos);
        return 0;
      }
      function crypto_onetimeauth_verify(h, hpos, m, mpos, n, k) {
        var x = new Uint8Array(16);
        crypto_onetimeauth(x, 0, m, mpos, n, k);
        return crypto_verify_16(h, hpos, x, 0);
      }
      function crypto_secretbox(c, m, d, n, k) {
        var i;
        if (d < 32)
          return -1;
        crypto_stream_xor(c, 0, m, 0, d, n, k);
        crypto_onetimeauth(c, 16, c, 32, d - 32, c);
        for (i = 0;i < 16; i++)
          c[i] = 0;
        return 0;
      }
      function crypto_secretbox_open(m, c, d, n, k) {
        var i;
        var x = new Uint8Array(32);
        if (d < 32)
          return -1;
        crypto_stream(x, 0, 32, n, k);
        if (crypto_onetimeauth_verify(c, 16, c, 32, d - 32, x) !== 0)
          return -1;
        crypto_stream_xor(m, 0, c, 0, d, n, k);
        for (i = 0;i < 32; i++)
          m[i] = 0;
        return 0;
      }
      function set25519(r, a) {
        var i;
        for (i = 0;i < 16; i++)
          r[i] = a[i] | 0;
      }
      function car25519(o) {
        var i, v, c = 1;
        for (i = 0;i < 16; i++) {
          v = o[i] + c + 65535;
          c = Math.floor(v / 65536);
          o[i] = v - c * 65536;
        }
        o[0] += c - 1 + 37 * (c - 1);
      }
      function sel25519(p, q, b) {
        var t, c = ~(b - 1);
        for (var i = 0;i < 16; i++) {
          t = c & (p[i] ^ q[i]);
          p[i] ^= t;
          q[i] ^= t;
        }
      }
      function pack25519(o, n) {
        var i, j, b;
        var m = gf(), t = gf();
        for (i = 0;i < 16; i++)
          t[i] = n[i];
        car25519(t);
        car25519(t);
        car25519(t);
        for (j = 0;j < 2; j++) {
          m[0] = t[0] - 65517;
          for (i = 1;i < 15; i++) {
            m[i] = t[i] - 65535 - (m[i - 1] >> 16 & 1);
            m[i - 1] &= 65535;
          }
          m[15] = t[15] - 32767 - (m[14] >> 16 & 1);
          b = m[15] >> 16 & 1;
          m[14] &= 65535;
          sel25519(t, m, 1 - b);
        }
        for (i = 0;i < 16; i++) {
          o[2 * i] = t[i] & 255;
          o[2 * i + 1] = t[i] >> 8;
        }
      }
      function neq25519(a, b) {
        var c = new Uint8Array(32), d = new Uint8Array(32);
        pack25519(c, a);
        pack25519(d, b);
        return crypto_verify_32(c, 0, d, 0);
      }
      function par25519(a) {
        var d = new Uint8Array(32);
        pack25519(d, a);
        return d[0] & 1;
      }
      function unpack25519(o, n) {
        var i;
        for (i = 0;i < 16; i++)
          o[i] = n[2 * i] + (n[2 * i + 1] << 8);
        o[15] &= 32767;
      }
      function A(o, a, b) {
        for (var i = 0;i < 16; i++)
          o[i] = a[i] + b[i];
      }
      function Z(o, a, b) {
        for (var i = 0;i < 16; i++)
          o[i] = a[i] - b[i];
      }
      function M(o, a, b) {
        var v, c, t0 = 0, t1 = 0, t2 = 0, t3 = 0, t4 = 0, t5 = 0, t6 = 0, t7 = 0, t8 = 0, t9 = 0, t10 = 0, t11 = 0, t12 = 0, t13 = 0, t14 = 0, t15 = 0, t16 = 0, t17 = 0, t18 = 0, t19 = 0, t20 = 0, t21 = 0, t22 = 0, t23 = 0, t24 = 0, t25 = 0, t26 = 0, t27 = 0, t28 = 0, t29 = 0, t30 = 0, b0 = b[0], b1 = b[1], b2 = b[2], b3 = b[3], b4 = b[4], b5 = b[5], b6 = b[6], b7 = b[7], b8 = b[8], b9 = b[9], b10 = b[10], b11 = b[11], b12 = b[12], b13 = b[13], b14 = b[14], b15 = b[15];
        v = a[0];
        t0 += v * b0;
        t1 += v * b1;
        t2 += v * b2;
        t3 += v * b3;
        t4 += v * b4;
        t5 += v * b5;
        t6 += v * b6;
        t7 += v * b7;
        t8 += v * b8;
        t9 += v * b9;
        t10 += v * b10;
        t11 += v * b11;
        t12 += v * b12;
        t13 += v * b13;
        t14 += v * b14;
        t15 += v * b15;
        v = a[1];
        t1 += v * b0;
        t2 += v * b1;
        t3 += v * b2;
        t4 += v * b3;
        t5 += v * b4;
        t6 += v * b5;
        t7 += v * b6;
        t8 += v * b7;
        t9 += v * b8;
        t10 += v * b9;
        t11 += v * b10;
        t12 += v * b11;
        t13 += v * b12;
        t14 += v * b13;
        t15 += v * b14;
        t16 += v * b15;
        v = a[2];
        t2 += v * b0;
        t3 += v * b1;
        t4 += v * b2;
        t5 += v * b3;
        t6 += v * b4;
        t7 += v * b5;
        t8 += v * b6;
        t9 += v * b7;
        t10 += v * b8;
        t11 += v * b9;
        t12 += v * b10;
        t13 += v * b11;
        t14 += v * b12;
        t15 += v * b13;
        t16 += v * b14;
        t17 += v * b15;
        v = a[3];
        t3 += v * b0;
        t4 += v * b1;
        t5 += v * b2;
        t6 += v * b3;
        t7 += v * b4;
        t8 += v * b5;
        t9 += v * b6;
        t10 += v * b7;
        t11 += v * b8;
        t12 += v * b9;
        t13 += v * b10;
        t14 += v * b11;
        t15 += v * b12;
        t16 += v * b13;
        t17 += v * b14;
        t18 += v * b15;
        v = a[4];
        t4 += v * b0;
        t5 += v * b1;
        t6 += v * b2;
        t7 += v * b3;
        t8 += v * b4;
        t9 += v * b5;
        t10 += v * b6;
        t11 += v * b7;
        t12 += v * b8;
        t13 += v * b9;
        t14 += v * b10;
        t15 += v * b11;
        t16 += v * b12;
        t17 += v * b13;
        t18 += v * b14;
        t19 += v * b15;
        v = a[5];
        t5 += v * b0;
        t6 += v * b1;
        t7 += v * b2;
        t8 += v * b3;
        t9 += v * b4;
        t10 += v * b5;
        t11 += v * b6;
        t12 += v * b7;
        t13 += v * b8;
        t14 += v * b9;
        t15 += v * b10;
        t16 += v * b11;
        t17 += v * b12;
        t18 += v * b13;
        t19 += v * b14;
        t20 += v * b15;
        v = a[6];
        t6 += v * b0;
        t7 += v * b1;
        t8 += v * b2;
        t9 += v * b3;
        t10 += v * b4;
        t11 += v * b5;
        t12 += v * b6;
        t13 += v * b7;
        t14 += v * b8;
        t15 += v * b9;
        t16 += v * b10;
        t17 += v * b11;
        t18 += v * b12;
        t19 += v * b13;
        t20 += v * b14;
        t21 += v * b15;
        v = a[7];
        t7 += v * b0;
        t8 += v * b1;
        t9 += v * b2;
        t10 += v * b3;
        t11 += v * b4;
        t12 += v * b5;
        t13 += v * b6;
        t14 += v * b7;
        t15 += v * b8;
        t16 += v * b9;
        t17 += v * b10;
        t18 += v * b11;
        t19 += v * b12;
        t20 += v * b13;
        t21 += v * b14;
        t22 += v * b15;
        v = a[8];
        t8 += v * b0;
        t9 += v * b1;
        t10 += v * b2;
        t11 += v * b3;
        t12 += v * b4;
        t13 += v * b5;
        t14 += v * b6;
        t15 += v * b7;
        t16 += v * b8;
        t17 += v * b9;
        t18 += v * b10;
        t19 += v * b11;
        t20 += v * b12;
        t21 += v * b13;
        t22 += v * b14;
        t23 += v * b15;
        v = a[9];
        t9 += v * b0;
        t10 += v * b1;
        t11 += v * b2;
        t12 += v * b3;
        t13 += v * b4;
        t14 += v * b5;
        t15 += v * b6;
        t16 += v * b7;
        t17 += v * b8;
        t18 += v * b9;
        t19 += v * b10;
        t20 += v * b11;
        t21 += v * b12;
        t22 += v * b13;
        t23 += v * b14;
        t24 += v * b15;
        v = a[10];
        t10 += v * b0;
        t11 += v * b1;
        t12 += v * b2;
        t13 += v * b3;
        t14 += v * b4;
        t15 += v * b5;
        t16 += v * b6;
        t17 += v * b7;
        t18 += v * b8;
        t19 += v * b9;
        t20 += v * b10;
        t21 += v * b11;
        t22 += v * b12;
        t23 += v * b13;
        t24 += v * b14;
        t25 += v * b15;
        v = a[11];
        t11 += v * b0;
        t12 += v * b1;
        t13 += v * b2;
        t14 += v * b3;
        t15 += v * b4;
        t16 += v * b5;
        t17 += v * b6;
        t18 += v * b7;
        t19 += v * b8;
        t20 += v * b9;
        t21 += v * b10;
        t22 += v * b11;
        t23 += v * b12;
        t24 += v * b13;
        t25 += v * b14;
        t26 += v * b15;
        v = a[12];
        t12 += v * b0;
        t13 += v * b1;
        t14 += v * b2;
        t15 += v * b3;
        t16 += v * b4;
        t17 += v * b5;
        t18 += v * b6;
        t19 += v * b7;
        t20 += v * b8;
        t21 += v * b9;
        t22 += v * b10;
        t23 += v * b11;
        t24 += v * b12;
        t25 += v * b13;
        t26 += v * b14;
        t27 += v * b15;
        v = a[13];
        t13 += v * b0;
        t14 += v * b1;
        t15 += v * b2;
        t16 += v * b3;
        t17 += v * b4;
        t18 += v * b5;
        t19 += v * b6;
        t20 += v * b7;
        t21 += v * b8;
        t22 += v * b9;
        t23 += v * b10;
        t24 += v * b11;
        t25 += v * b12;
        t26 += v * b13;
        t27 += v * b14;
        t28 += v * b15;
        v = a[14];
        t14 += v * b0;
        t15 += v * b1;
        t16 += v * b2;
        t17 += v * b3;
        t18 += v * b4;
        t19 += v * b5;
        t20 += v * b6;
        t21 += v * b7;
        t22 += v * b8;
        t23 += v * b9;
        t24 += v * b10;
        t25 += v * b11;
        t26 += v * b12;
        t27 += v * b13;
        t28 += v * b14;
        t29 += v * b15;
        v = a[15];
        t15 += v * b0;
        t16 += v * b1;
        t17 += v * b2;
        t18 += v * b3;
        t19 += v * b4;
        t20 += v * b5;
        t21 += v * b6;
        t22 += v * b7;
        t23 += v * b8;
        t24 += v * b9;
        t25 += v * b10;
        t26 += v * b11;
        t27 += v * b12;
        t28 += v * b13;
        t29 += v * b14;
        t30 += v * b15;
        t0 += 38 * t16;
        t1 += 38 * t17;
        t2 += 38 * t18;
        t3 += 38 * t19;
        t4 += 38 * t20;
        t5 += 38 * t21;
        t6 += 38 * t22;
        t7 += 38 * t23;
        t8 += 38 * t24;
        t9 += 38 * t25;
        t10 += 38 * t26;
        t11 += 38 * t27;
        t12 += 38 * t28;
        t13 += 38 * t29;
        t14 += 38 * t30;
        c = 1;
        v = t0 + c + 65535;
        c = Math.floor(v / 65536);
        t0 = v - c * 65536;
        v = t1 + c + 65535;
        c = Math.floor(v / 65536);
        t1 = v - c * 65536;
        v = t2 + c + 65535;
        c = Math.floor(v / 65536);
        t2 = v - c * 65536;
        v = t3 + c + 65535;
        c = Math.floor(v / 65536);
        t3 = v - c * 65536;
        v = t4 + c + 65535;
        c = Math.floor(v / 65536);
        t4 = v - c * 65536;
        v = t5 + c + 65535;
        c = Math.floor(v / 65536);
        t5 = v - c * 65536;
        v = t6 + c + 65535;
        c = Math.floor(v / 65536);
        t6 = v - c * 65536;
        v = t7 + c + 65535;
        c = Math.floor(v / 65536);
        t7 = v - c * 65536;
        v = t8 + c + 65535;
        c = Math.floor(v / 65536);
        t8 = v - c * 65536;
        v = t9 + c + 65535;
        c = Math.floor(v / 65536);
        t9 = v - c * 65536;
        v = t10 + c + 65535;
        c = Math.floor(v / 65536);
        t10 = v - c * 65536;
        v = t11 + c + 65535;
        c = Math.floor(v / 65536);
        t11 = v - c * 65536;
        v = t12 + c + 65535;
        c = Math.floor(v / 65536);
        t12 = v - c * 65536;
        v = t13 + c + 65535;
        c = Math.floor(v / 65536);
        t13 = v - c * 65536;
        v = t14 + c + 65535;
        c = Math.floor(v / 65536);
        t14 = v - c * 65536;
        v = t15 + c + 65535;
        c = Math.floor(v / 65536);
        t15 = v - c * 65536;
        t0 += c - 1 + 37 * (c - 1);
        c = 1;
        v = t0 + c + 65535;
        c = Math.floor(v / 65536);
        t0 = v - c * 65536;
        v = t1 + c + 65535;
        c = Math.floor(v / 65536);
        t1 = v - c * 65536;
        v = t2 + c + 65535;
        c = Math.floor(v / 65536);
        t2 = v - c * 65536;
        v = t3 + c + 65535;
        c = Math.floor(v / 65536);
        t3 = v - c * 65536;
        v = t4 + c + 65535;
        c = Math.floor(v / 65536);
        t4 = v - c * 65536;
        v = t5 + c + 65535;
        c = Math.floor(v / 65536);
        t5 = v - c * 65536;
        v = t6 + c + 65535;
        c = Math.floor(v / 65536);
        t6 = v - c * 65536;
        v = t7 + c + 65535;
        c = Math.floor(v / 65536);
        t7 = v - c * 65536;
        v = t8 + c + 65535;
        c = Math.floor(v / 65536);
        t8 = v - c * 65536;
        v = t9 + c + 65535;
        c = Math.floor(v / 65536);
        t9 = v - c * 65536;
        v = t10 + c + 65535;
        c = Math.floor(v / 65536);
        t10 = v - c * 65536;
        v = t11 + c + 65535;
        c = Math.floor(v / 65536);
        t11 = v - c * 65536;
        v = t12 + c + 65535;
        c = Math.floor(v / 65536);
        t12 = v - c * 65536;
        v = t13 + c + 65535;
        c = Math.floor(v / 65536);
        t13 = v - c * 65536;
        v = t14 + c + 65535;
        c = Math.floor(v / 65536);
        t14 = v - c * 65536;
        v = t15 + c + 65535;
        c = Math.floor(v / 65536);
        t15 = v - c * 65536;
        t0 += c - 1 + 37 * (c - 1);
        o[0] = t0;
        o[1] = t1;
        o[2] = t2;
        o[3] = t3;
        o[4] = t4;
        o[5] = t5;
        o[6] = t6;
        o[7] = t7;
        o[8] = t8;
        o[9] = t9;
        o[10] = t10;
        o[11] = t11;
        o[12] = t12;
        o[13] = t13;
        o[14] = t14;
        o[15] = t15;
      }
      function S(o, a) {
        M(o, a, a);
      }
      function inv25519(o, i) {
        var c = gf();
        var a;
        for (a = 0;a < 16; a++)
          c[a] = i[a];
        for (a = 253;a >= 0; a--) {
          S(c, c);
          if (a !== 2 && a !== 4)
            M(c, c, i);
        }
        for (a = 0;a < 16; a++)
          o[a] = c[a];
      }
      function pow2523(o, i) {
        var c = gf();
        var a;
        for (a = 0;a < 16; a++)
          c[a] = i[a];
        for (a = 250;a >= 0; a--) {
          S(c, c);
          if (a !== 1)
            M(c, c, i);
        }
        for (a = 0;a < 16; a++)
          o[a] = c[a];
      }
      function crypto_scalarmult(q, n, p) {
        var z = new Uint8Array(32);
        var x = new Float64Array(80), r, i;
        var a = gf(), b = gf(), c = gf(), d = gf(), e = gf(), f = gf();
        for (i = 0;i < 31; i++)
          z[i] = n[i];
        z[31] = n[31] & 127 | 64;
        z[0] &= 248;
        unpack25519(x, p);
        for (i = 0;i < 16; i++) {
          b[i] = x[i];
          d[i] = a[i] = c[i] = 0;
        }
        a[0] = d[0] = 1;
        for (i = 254;i >= 0; --i) {
          r = z[i >>> 3] >>> (i & 7) & 1;
          sel25519(a, b, r);
          sel25519(c, d, r);
          A(e, a, c);
          Z(a, a, c);
          A(c, b, d);
          Z(b, b, d);
          S(d, e);
          S(f, a);
          M(a, c, a);
          M(c, b, e);
          A(e, a, c);
          Z(a, a, c);
          S(b, a);
          Z(c, d, f);
          M(a, c, _121665);
          A(a, a, d);
          M(c, c, a);
          M(a, d, f);
          M(d, b, x);
          S(b, e);
          sel25519(a, b, r);
          sel25519(c, d, r);
        }
        for (i = 0;i < 16; i++) {
          x[i + 16] = a[i];
          x[i + 32] = c[i];
          x[i + 48] = b[i];
          x[i + 64] = d[i];
        }
        var x32 = x.subarray(32);
        var x16 = x.subarray(16);
        inv25519(x32, x32);
        M(x16, x16, x32);
        pack25519(q, x16);
        return 0;
      }
      function crypto_scalarmult_base(q, n) {
        return crypto_scalarmult(q, n, _9);
      }
      function crypto_box_keypair(y, x) {
        randombytes(x, 32);
        return crypto_scalarmult_base(y, x);
      }
      function crypto_box_beforenm(k, y, x) {
        var s = new Uint8Array(32);
        crypto_scalarmult(s, x, y);
        return crypto_core_hsalsa20(k, _0, s, sigma);
      }
      var crypto_box_afternm = crypto_secretbox;
      var crypto_box_open_afternm = crypto_secretbox_open;
      function crypto_box(c, m, d, n, y, x) {
        var k = new Uint8Array(32);
        crypto_box_beforenm(k, y, x);
        return crypto_box_afternm(c, m, d, n, k);
      }
      function crypto_box_open(m, c, d, n, y, x) {
        var k = new Uint8Array(32);
        crypto_box_beforenm(k, y, x);
        return crypto_box_open_afternm(m, c, d, n, k);
      }
      var K = [
        1116352408,
        3609767458,
        1899447441,
        602891725,
        3049323471,
        3964484399,
        3921009573,
        2173295548,
        961987163,
        4081628472,
        1508970993,
        3053834265,
        2453635748,
        2937671579,
        2870763221,
        3664609560,
        3624381080,
        2734883394,
        310598401,
        1164996542,
        607225278,
        1323610764,
        1426881987,
        3590304994,
        1925078388,
        4068182383,
        2162078206,
        991336113,
        2614888103,
        633803317,
        3248222580,
        3479774868,
        3835390401,
        2666613458,
        4022224774,
        944711139,
        264347078,
        2341262773,
        604807628,
        2007800933,
        770255983,
        1495990901,
        1249150122,
        1856431235,
        1555081692,
        3175218132,
        1996064986,
        2198950837,
        2554220882,
        3999719339,
        2821834349,
        766784016,
        2952996808,
        2566594879,
        3210313671,
        3203337956,
        3336571891,
        1034457026,
        3584528711,
        2466948901,
        113926993,
        3758326383,
        338241895,
        168717936,
        666307205,
        1188179964,
        773529912,
        1546045734,
        1294757372,
        1522805485,
        1396182291,
        2643833823,
        1695183700,
        2343527390,
        1986661051,
        1014477480,
        2177026350,
        1206759142,
        2456956037,
        344077627,
        2730485921,
        1290863460,
        2820302411,
        3158454273,
        3259730800,
        3505952657,
        3345764771,
        106217008,
        3516065817,
        3606008344,
        3600352804,
        1432725776,
        4094571909,
        1467031594,
        275423344,
        851169720,
        430227734,
        3100823752,
        506948616,
        1363258195,
        659060556,
        3750685593,
        883997877,
        3785050280,
        958139571,
        3318307427,
        1322822218,
        3812723403,
        1537002063,
        2003034995,
        1747873779,
        3602036899,
        1955562222,
        1575990012,
        2024104815,
        1125592928,
        2227730452,
        2716904306,
        2361852424,
        442776044,
        2428436474,
        593698344,
        2756734187,
        3733110249,
        3204031479,
        2999351573,
        3329325298,
        3815920427,
        3391569614,
        3928383900,
        3515267271,
        566280711,
        3940187606,
        3454069534,
        4118630271,
        4000239992,
        116418474,
        1914138554,
        174292421,
        2731055270,
        289380356,
        3203993006,
        460393269,
        320620315,
        685471733,
        587496836,
        852142971,
        1086792851,
        1017036298,
        365543100,
        1126000580,
        2618297676,
        1288033470,
        3409855158,
        1501505948,
        4234509866,
        1607167915,
        987167468,
        1816402316,
        1246189591
      ];
      function crypto_hashblocks_hl(hh, hl, m, n) {
        var wh = new Int32Array(16), wl = new Int32Array(16), bh0, bh1, bh2, bh3, bh4, bh5, bh6, bh7, bl0, bl1, bl2, bl3, bl4, bl5, bl6, bl7, th, tl, i, j, h, l, a, b, c, d;
        var ah0 = hh[0], ah1 = hh[1], ah2 = hh[2], ah3 = hh[3], ah4 = hh[4], ah5 = hh[5], ah6 = hh[6], ah7 = hh[7], al0 = hl[0], al1 = hl[1], al2 = hl[2], al3 = hl[3], al4 = hl[4], al5 = hl[5], al6 = hl[6], al7 = hl[7];
        var pos = 0;
        while (n >= 128) {
          for (i = 0;i < 16; i++) {
            j = 8 * i + pos;
            wh[i] = m[j + 0] << 24 | m[j + 1] << 16 | m[j + 2] << 8 | m[j + 3];
            wl[i] = m[j + 4] << 24 | m[j + 5] << 16 | m[j + 6] << 8 | m[j + 7];
          }
          for (i = 0;i < 80; i++) {
            bh0 = ah0;
            bh1 = ah1;
            bh2 = ah2;
            bh3 = ah3;
            bh4 = ah4;
            bh5 = ah5;
            bh6 = ah6;
            bh7 = ah7;
            bl0 = al0;
            bl1 = al1;
            bl2 = al2;
            bl3 = al3;
            bl4 = al4;
            bl5 = al5;
            bl6 = al6;
            bl7 = al7;
            h = ah7;
            l = al7;
            a = l & 65535;
            b = l >>> 16;
            c = h & 65535;
            d = h >>> 16;
            h = (ah4 >>> 14 | al4 << 32 - 14) ^ (ah4 >>> 18 | al4 << 32 - 18) ^ (al4 >>> 41 - 32 | ah4 << 32 - (41 - 32));
            l = (al4 >>> 14 | ah4 << 32 - 14) ^ (al4 >>> 18 | ah4 << 32 - 18) ^ (ah4 >>> 41 - 32 | al4 << 32 - (41 - 32));
            a += l & 65535;
            b += l >>> 16;
            c += h & 65535;
            d += h >>> 16;
            h = ah4 & ah5 ^ ~ah4 & ah6;
            l = al4 & al5 ^ ~al4 & al6;
            a += l & 65535;
            b += l >>> 16;
            c += h & 65535;
            d += h >>> 16;
            h = K[i * 2];
            l = K[i * 2 + 1];
            a += l & 65535;
            b += l >>> 16;
            c += h & 65535;
            d += h >>> 16;
            h = wh[i % 16];
            l = wl[i % 16];
            a += l & 65535;
            b += l >>> 16;
            c += h & 65535;
            d += h >>> 16;
            b += a >>> 16;
            c += b >>> 16;
            d += c >>> 16;
            th = c & 65535 | d << 16;
            tl = a & 65535 | b << 16;
            h = th;
            l = tl;
            a = l & 65535;
            b = l >>> 16;
            c = h & 65535;
            d = h >>> 16;
            h = (ah0 >>> 28 | al0 << 32 - 28) ^ (al0 >>> 34 - 32 | ah0 << 32 - (34 - 32)) ^ (al0 >>> 39 - 32 | ah0 << 32 - (39 - 32));
            l = (al0 >>> 28 | ah0 << 32 - 28) ^ (ah0 >>> 34 - 32 | al0 << 32 - (34 - 32)) ^ (ah0 >>> 39 - 32 | al0 << 32 - (39 - 32));
            a += l & 65535;
            b += l >>> 16;
            c += h & 65535;
            d += h >>> 16;
            h = ah0 & ah1 ^ ah0 & ah2 ^ ah1 & ah2;
            l = al0 & al1 ^ al0 & al2 ^ al1 & al2;
            a += l & 65535;
            b += l >>> 16;
            c += h & 65535;
            d += h >>> 16;
            b += a >>> 16;
            c += b >>> 16;
            d += c >>> 16;
            bh7 = c & 65535 | d << 16;
            bl7 = a & 65535 | b << 16;
            h = bh3;
            l = bl3;
            a = l & 65535;
            b = l >>> 16;
            c = h & 65535;
            d = h >>> 16;
            h = th;
            l = tl;
            a += l & 65535;
            b += l >>> 16;
            c += h & 65535;
            d += h >>> 16;
            b += a >>> 16;
            c += b >>> 16;
            d += c >>> 16;
            bh3 = c & 65535 | d << 16;
            bl3 = a & 65535 | b << 16;
            ah1 = bh0;
            ah2 = bh1;
            ah3 = bh2;
            ah4 = bh3;
            ah5 = bh4;
            ah6 = bh5;
            ah7 = bh6;
            ah0 = bh7;
            al1 = bl0;
            al2 = bl1;
            al3 = bl2;
            al4 = bl3;
            al5 = bl4;
            al6 = bl5;
            al7 = bl6;
            al0 = bl7;
            if (i % 16 === 15) {
              for (j = 0;j < 16; j++) {
                h = wh[j];
                l = wl[j];
                a = l & 65535;
                b = l >>> 16;
                c = h & 65535;
                d = h >>> 16;
                h = wh[(j + 9) % 16];
                l = wl[(j + 9) % 16];
                a += l & 65535;
                b += l >>> 16;
                c += h & 65535;
                d += h >>> 16;
                th = wh[(j + 1) % 16];
                tl = wl[(j + 1) % 16];
                h = (th >>> 1 | tl << 32 - 1) ^ (th >>> 8 | tl << 32 - 8) ^ th >>> 7;
                l = (tl >>> 1 | th << 32 - 1) ^ (tl >>> 8 | th << 32 - 8) ^ (tl >>> 7 | th << 32 - 7);
                a += l & 65535;
                b += l >>> 16;
                c += h & 65535;
                d += h >>> 16;
                th = wh[(j + 14) % 16];
                tl = wl[(j + 14) % 16];
                h = (th >>> 19 | tl << 32 - 19) ^ (tl >>> 61 - 32 | th << 32 - (61 - 32)) ^ th >>> 6;
                l = (tl >>> 19 | th << 32 - 19) ^ (th >>> 61 - 32 | tl << 32 - (61 - 32)) ^ (tl >>> 6 | th << 32 - 6);
                a += l & 65535;
                b += l >>> 16;
                c += h & 65535;
                d += h >>> 16;
                b += a >>> 16;
                c += b >>> 16;
                d += c >>> 16;
                wh[j] = c & 65535 | d << 16;
                wl[j] = a & 65535 | b << 16;
              }
            }
          }
          h = ah0;
          l = al0;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = hh[0];
          l = hl[0];
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          hh[0] = ah0 = c & 65535 | d << 16;
          hl[0] = al0 = a & 65535 | b << 16;
          h = ah1;
          l = al1;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = hh[1];
          l = hl[1];
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          hh[1] = ah1 = c & 65535 | d << 16;
          hl[1] = al1 = a & 65535 | b << 16;
          h = ah2;
          l = al2;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = hh[2];
          l = hl[2];
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          hh[2] = ah2 = c & 65535 | d << 16;
          hl[2] = al2 = a & 65535 | b << 16;
          h = ah3;
          l = al3;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = hh[3];
          l = hl[3];
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          hh[3] = ah3 = c & 65535 | d << 16;
          hl[3] = al3 = a & 65535 | b << 16;
          h = ah4;
          l = al4;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = hh[4];
          l = hl[4];
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          hh[4] = ah4 = c & 65535 | d << 16;
          hl[4] = al4 = a & 65535 | b << 16;
          h = ah5;
          l = al5;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = hh[5];
          l = hl[5];
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          hh[5] = ah5 = c & 65535 | d << 16;
          hl[5] = al5 = a & 65535 | b << 16;
          h = ah6;
          l = al6;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = hh[6];
          l = hl[6];
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          hh[6] = ah6 = c & 65535 | d << 16;
          hl[6] = al6 = a & 65535 | b << 16;
          h = ah7;
          l = al7;
          a = l & 65535;
          b = l >>> 16;
          c = h & 65535;
          d = h >>> 16;
          h = hh[7];
          l = hl[7];
          a += l & 65535;
          b += l >>> 16;
          c += h & 65535;
          d += h >>> 16;
          b += a >>> 16;
          c += b >>> 16;
          d += c >>> 16;
          hh[7] = ah7 = c & 65535 | d << 16;
          hl[7] = al7 = a & 65535 | b << 16;
          pos += 128;
          n -= 128;
        }
        return n;
      }
      function crypto_hash(out, m, n) {
        var hh = new Int32Array(8), hl = new Int32Array(8), x = new Uint8Array(256), i, b = n;
        hh[0] = 1779033703;
        hh[1] = 3144134277;
        hh[2] = 1013904242;
        hh[3] = 2773480762;
        hh[4] = 1359893119;
        hh[5] = 2600822924;
        hh[6] = 528734635;
        hh[7] = 1541459225;
        hl[0] = 4089235720;
        hl[1] = 2227873595;
        hl[2] = 4271175723;
        hl[3] = 1595750129;
        hl[4] = 2917565137;
        hl[5] = 725511199;
        hl[6] = 4215389547;
        hl[7] = 327033209;
        crypto_hashblocks_hl(hh, hl, m, n);
        n %= 128;
        for (i = 0;i < n; i++)
          x[i] = m[b - n + i];
        x[n] = 128;
        n = 256 - 128 * (n < 112 ? 1 : 0);
        x[n - 9] = 0;
        ts64(x, n - 8, b / 536870912 | 0, b << 3);
        crypto_hashblocks_hl(hh, hl, x, n);
        for (i = 0;i < 8; i++)
          ts64(out, 8 * i, hh[i], hl[i]);
        return 0;
      }
      function add(p, q) {
        var a = gf(), b = gf(), c = gf(), d = gf(), e = gf(), f = gf(), g = gf(), h = gf(), t = gf();
        Z(a, p[1], p[0]);
        Z(t, q[1], q[0]);
        M(a, a, t);
        A(b, p[0], p[1]);
        A(t, q[0], q[1]);
        M(b, b, t);
        M(c, p[3], q[3]);
        M(c, c, D2);
        M(d, p[2], q[2]);
        A(d, d, d);
        Z(e, b, a);
        Z(f, d, c);
        A(g, d, c);
        A(h, b, a);
        M(p[0], e, f);
        M(p[1], h, g);
        M(p[2], g, f);
        M(p[3], e, h);
      }
      function cswap(p, q, b) {
        var i;
        for (i = 0;i < 4; i++) {
          sel25519(p[i], q[i], b);
        }
      }
      function pack(r, p) {
        var tx = gf(), ty = gf(), zi = gf();
        inv25519(zi, p[2]);
        M(tx, p[0], zi);
        M(ty, p[1], zi);
        pack25519(r, ty);
        r[31] ^= par25519(tx) << 7;
      }
      function scalarmult(p, q, s) {
        var b, i;
        set25519(p[0], gf0);
        set25519(p[1], gf1);
        set25519(p[2], gf1);
        set25519(p[3], gf0);
        for (i = 255;i >= 0; --i) {
          b = s[i / 8 | 0] >> (i & 7) & 1;
          cswap(p, q, b);
          add(q, p);
          add(p, p);
          cswap(p, q, b);
        }
      }
      function scalarbase(p, s) {
        var q = [gf(), gf(), gf(), gf()];
        set25519(q[0], X);
        set25519(q[1], Y);
        set25519(q[2], gf1);
        M(q[3], X, Y);
        scalarmult(p, q, s);
      }
      function crypto_sign_keypair(pk, sk, seeded) {
        var d = new Uint8Array(64);
        var p = [gf(), gf(), gf(), gf()];
        var i;
        if (!seeded)
          randombytes(sk, 32);
        crypto_hash(d, sk, 32);
        d[0] &= 248;
        d[31] &= 127;
        d[31] |= 64;
        scalarbase(p, d);
        pack(pk, p);
        for (i = 0;i < 32; i++)
          sk[i + 32] = pk[i];
        return 0;
      }
      var L = new Float64Array([237, 211, 245, 92, 26, 99, 18, 88, 214, 156, 247, 162, 222, 249, 222, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 16]);
      function modL(r, x) {
        var carry, i, j, k;
        for (i = 63;i >= 32; --i) {
          carry = 0;
          for (j = i - 32, k = i - 12;j < k; ++j) {
            x[j] += carry - 16 * x[i] * L[j - (i - 32)];
            carry = Math.floor((x[j] + 128) / 256);
            x[j] -= carry * 256;
          }
          x[j] += carry;
          x[i] = 0;
        }
        carry = 0;
        for (j = 0;j < 32; j++) {
          x[j] += carry - (x[31] >> 4) * L[j];
          carry = x[j] >> 8;
          x[j] &= 255;
        }
        for (j = 0;j < 32; j++)
          x[j] -= carry * L[j];
        for (i = 0;i < 32; i++) {
          x[i + 1] += x[i] >> 8;
          r[i] = x[i] & 255;
        }
      }
      function reduce(r) {
        var x = new Float64Array(64), i;
        for (i = 0;i < 64; i++)
          x[i] = r[i];
        for (i = 0;i < 64; i++)
          r[i] = 0;
        modL(r, x);
      }
      function crypto_sign(sm, m, n, sk) {
        var d = new Uint8Array(64), h = new Uint8Array(64), r = new Uint8Array(64);
        var i, j, x = new Float64Array(64);
        var p = [gf(), gf(), gf(), gf()];
        crypto_hash(d, sk, 32);
        d[0] &= 248;
        d[31] &= 127;
        d[31] |= 64;
        var smlen = n + 64;
        for (i = 0;i < n; i++)
          sm[64 + i] = m[i];
        for (i = 0;i < 32; i++)
          sm[32 + i] = d[32 + i];
        crypto_hash(r, sm.subarray(32), n + 32);
        reduce(r);
        scalarbase(p, r);
        pack(sm, p);
        for (i = 32;i < 64; i++)
          sm[i] = sk[i];
        crypto_hash(h, sm, n + 64);
        reduce(h);
        for (i = 0;i < 64; i++)
          x[i] = 0;
        for (i = 0;i < 32; i++)
          x[i] = r[i];
        for (i = 0;i < 32; i++) {
          for (j = 0;j < 32; j++) {
            x[i + j] += h[i] * d[j];
          }
        }
        modL(sm.subarray(32), x);
        return smlen;
      }
      function unpackneg(r, p) {
        var t = gf(), chk = gf(), num = gf(), den = gf(), den2 = gf(), den4 = gf(), den6 = gf();
        set25519(r[2], gf1);
        unpack25519(r[1], p);
        S(num, r[1]);
        M(den, num, D);
        Z(num, num, r[2]);
        A(den, r[2], den);
        S(den2, den);
        S(den4, den2);
        M(den6, den4, den2);
        M(t, den6, num);
        M(t, t, den);
        pow2523(t, t);
        M(t, t, num);
        M(t, t, den);
        M(t, t, den);
        M(r[0], t, den);
        S(chk, r[0]);
        M(chk, chk, den);
        if (neq25519(chk, num))
          M(r[0], r[0], I);
        S(chk, r[0]);
        M(chk, chk, den);
        if (neq25519(chk, num))
          return -1;
        if (par25519(r[0]) === p[31] >> 7)
          Z(r[0], gf0, r[0]);
        M(r[3], r[0], r[1]);
        return 0;
      }
      function crypto_sign_open(m, sm, n, pk) {
        var i;
        var t = new Uint8Array(32), h = new Uint8Array(64);
        var p = [gf(), gf(), gf(), gf()], q = [gf(), gf(), gf(), gf()];
        if (n < 64)
          return -1;
        if (unpackneg(q, pk))
          return -1;
        for (i = 0;i < n; i++)
          m[i] = sm[i];
        for (i = 0;i < 32; i++)
          m[i + 32] = pk[i];
        crypto_hash(h, m, n);
        reduce(h);
        scalarmult(p, q, h);
        scalarbase(q, sm.subarray(32));
        add(p, q);
        pack(t, p);
        n -= 64;
        if (crypto_verify_32(sm, 0, t, 0)) {
          for (i = 0;i < n; i++)
            m[i] = 0;
          return -1;
        }
        for (i = 0;i < n; i++)
          m[i] = sm[i + 64];
        return n;
      }
      var crypto_secretbox_KEYBYTES = 32, crypto_secretbox_NONCEBYTES = 24, crypto_secretbox_ZEROBYTES = 32, crypto_secretbox_BOXZEROBYTES = 16, crypto_scalarmult_BYTES = 32, crypto_scalarmult_SCALARBYTES = 32, crypto_box_PUBLICKEYBYTES = 32, crypto_box_SECRETKEYBYTES = 32, crypto_box_BEFORENMBYTES = 32, crypto_box_NONCEBYTES = crypto_secretbox_NONCEBYTES, crypto_box_ZEROBYTES = crypto_secretbox_ZEROBYTES, crypto_box_BOXZEROBYTES = crypto_secretbox_BOXZEROBYTES, crypto_sign_BYTES = 64, crypto_sign_PUBLICKEYBYTES = 32, crypto_sign_SECRETKEYBYTES = 64, crypto_sign_SEEDBYTES = 32, crypto_hash_BYTES = 64;
      nacl.lowlevel = {
        crypto_core_hsalsa20,
        crypto_stream_xor,
        crypto_stream,
        crypto_stream_salsa20_xor,
        crypto_stream_salsa20,
        crypto_onetimeauth,
        crypto_onetimeauth_verify,
        crypto_verify_16,
        crypto_verify_32,
        crypto_secretbox,
        crypto_secretbox_open,
        crypto_scalarmult,
        crypto_scalarmult_base,
        crypto_box_beforenm,
        crypto_box_afternm,
        crypto_box,
        crypto_box_open,
        crypto_box_keypair,
        crypto_hash,
        crypto_sign,
        crypto_sign_keypair,
        crypto_sign_open,
        crypto_secretbox_KEYBYTES,
        crypto_secretbox_NONCEBYTES,
        crypto_secretbox_ZEROBYTES,
        crypto_secretbox_BOXZEROBYTES,
        crypto_scalarmult_BYTES,
        crypto_scalarmult_SCALARBYTES,
        crypto_box_PUBLICKEYBYTES,
        crypto_box_SECRETKEYBYTES,
        crypto_box_BEFORENMBYTES,
        crypto_box_NONCEBYTES,
        crypto_box_ZEROBYTES,
        crypto_box_BOXZEROBYTES,
        crypto_sign_BYTES,
        crypto_sign_PUBLICKEYBYTES,
        crypto_sign_SECRETKEYBYTES,
        crypto_sign_SEEDBYTES,
        crypto_hash_BYTES,
        gf,
        D,
        L,
        pack25519,
        unpack25519,
        M,
        A,
        S,
        Z,
        pow2523,
        add,
        set25519,
        modL,
        scalarmult,
        scalarbase
      };
      function checkLengths(k, n) {
        if (k.length !== crypto_secretbox_KEYBYTES)
          throw new Error("bad key size");
        if (n.length !== crypto_secretbox_NONCEBYTES)
          throw new Error("bad nonce size");
      }
      function checkBoxLengths(pk, sk) {
        if (pk.length !== crypto_box_PUBLICKEYBYTES)
          throw new Error("bad public key size");
        if (sk.length !== crypto_box_SECRETKEYBYTES)
          throw new Error("bad secret key size");
      }
      function checkArrayTypes() {
        for (var i = 0;i < arguments.length; i++) {
          if (!(arguments[i] instanceof Uint8Array))
            throw new TypeError("unexpected type, use Uint8Array");
        }
      }
      function cleanup(arr) {
        for (var i = 0;i < arr.length; i++)
          arr[i] = 0;
      }
      nacl.randomBytes = function(n) {
        var b = new Uint8Array(n);
        randombytes(b, n);
        return b;
      };
      nacl.secretbox = function(msg, nonce, key) {
        checkArrayTypes(msg, nonce, key);
        checkLengths(key, nonce);
        var m = new Uint8Array(crypto_secretbox_ZEROBYTES + msg.length);
        var c = new Uint8Array(m.length);
        for (var i = 0;i < msg.length; i++)
          m[i + crypto_secretbox_ZEROBYTES] = msg[i];
        crypto_secretbox(c, m, m.length, nonce, key);
        return c.subarray(crypto_secretbox_BOXZEROBYTES);
      };
      nacl.secretbox.open = function(box, nonce, key) {
        checkArrayTypes(box, nonce, key);
        checkLengths(key, nonce);
        var c = new Uint8Array(crypto_secretbox_BOXZEROBYTES + box.length);
        var m = new Uint8Array(c.length);
        for (var i = 0;i < box.length; i++)
          c[i + crypto_secretbox_BOXZEROBYTES] = box[i];
        if (c.length < 32)
          return null;
        if (crypto_secretbox_open(m, c, c.length, nonce, key) !== 0)
          return null;
        return m.subarray(crypto_secretbox_ZEROBYTES);
      };
      nacl.secretbox.keyLength = crypto_secretbox_KEYBYTES;
      nacl.secretbox.nonceLength = crypto_secretbox_NONCEBYTES;
      nacl.secretbox.overheadLength = crypto_secretbox_BOXZEROBYTES;
      nacl.scalarMult = function(n, p) {
        checkArrayTypes(n, p);
        if (n.length !== crypto_scalarmult_SCALARBYTES)
          throw new Error("bad n size");
        if (p.length !== crypto_scalarmult_BYTES)
          throw new Error("bad p size");
        var q = new Uint8Array(crypto_scalarmult_BYTES);
        crypto_scalarmult(q, n, p);
        return q;
      };
      nacl.scalarMult.base = function(n) {
        checkArrayTypes(n);
        if (n.length !== crypto_scalarmult_SCALARBYTES)
          throw new Error("bad n size");
        var q = new Uint8Array(crypto_scalarmult_BYTES);
        crypto_scalarmult_base(q, n);
        return q;
      };
      nacl.scalarMult.scalarLength = crypto_scalarmult_SCALARBYTES;
      nacl.scalarMult.groupElementLength = crypto_scalarmult_BYTES;
      nacl.box = function(msg, nonce, publicKey, secretKey) {
        var k = nacl.box.before(publicKey, secretKey);
        return nacl.secretbox(msg, nonce, k);
      };
      nacl.box.before = function(publicKey, secretKey) {
        checkArrayTypes(publicKey, secretKey);
        checkBoxLengths(publicKey, secretKey);
        var k = new Uint8Array(crypto_box_BEFORENMBYTES);
        crypto_box_beforenm(k, publicKey, secretKey);
        return k;
      };
      nacl.box.after = nacl.secretbox;
      nacl.box.open = function(msg, nonce, publicKey, secretKey) {
        var k = nacl.box.before(publicKey, secretKey);
        return nacl.secretbox.open(msg, nonce, k);
      };
      nacl.box.open.after = nacl.secretbox.open;
      nacl.box.keyPair = function() {
        var pk = new Uint8Array(crypto_box_PUBLICKEYBYTES);
        var sk = new Uint8Array(crypto_box_SECRETKEYBYTES);
        crypto_box_keypair(pk, sk);
        return { publicKey: pk, secretKey: sk };
      };
      nacl.box.keyPair.fromSecretKey = function(secretKey) {
        checkArrayTypes(secretKey);
        if (secretKey.length !== crypto_box_SECRETKEYBYTES)
          throw new Error("bad secret key size");
        var pk = new Uint8Array(crypto_box_PUBLICKEYBYTES);
        crypto_scalarmult_base(pk, secretKey);
        return { publicKey: pk, secretKey: new Uint8Array(secretKey) };
      };
      nacl.box.publicKeyLength = crypto_box_PUBLICKEYBYTES;
      nacl.box.secretKeyLength = crypto_box_SECRETKEYBYTES;
      nacl.box.sharedKeyLength = crypto_box_BEFORENMBYTES;
      nacl.box.nonceLength = crypto_box_NONCEBYTES;
      nacl.box.overheadLength = nacl.secretbox.overheadLength;
      nacl.sign = function(msg, secretKey) {
        checkArrayTypes(msg, secretKey);
        if (secretKey.length !== crypto_sign_SECRETKEYBYTES)
          throw new Error("bad secret key size");
        var signedMsg = new Uint8Array(crypto_sign_BYTES + msg.length);
        crypto_sign(signedMsg, msg, msg.length, secretKey);
        return signedMsg;
      };
      nacl.sign.open = function(signedMsg, publicKey) {
        checkArrayTypes(signedMsg, publicKey);
        if (publicKey.length !== crypto_sign_PUBLICKEYBYTES)
          throw new Error("bad public key size");
        var tmp = new Uint8Array(signedMsg.length);
        var mlen = crypto_sign_open(tmp, signedMsg, signedMsg.length, publicKey);
        if (mlen < 0)
          return null;
        var m = new Uint8Array(mlen);
        for (var i = 0;i < m.length; i++)
          m[i] = tmp[i];
        return m;
      };
      nacl.sign.detached = function(msg, secretKey) {
        var signedMsg = nacl.sign(msg, secretKey);
        var sig = new Uint8Array(crypto_sign_BYTES);
        for (var i = 0;i < sig.length; i++)
          sig[i] = signedMsg[i];
        return sig;
      };
      nacl.sign.detached.verify = function(msg, sig, publicKey) {
        checkArrayTypes(msg, sig, publicKey);
        if (sig.length !== crypto_sign_BYTES)
          throw new Error("bad signature size");
        if (publicKey.length !== crypto_sign_PUBLICKEYBYTES)
          throw new Error("bad public key size");
        var sm = new Uint8Array(crypto_sign_BYTES + msg.length);
        var m = new Uint8Array(crypto_sign_BYTES + msg.length);
        var i;
        for (i = 0;i < crypto_sign_BYTES; i++)
          sm[i] = sig[i];
        for (i = 0;i < msg.length; i++)
          sm[i + crypto_sign_BYTES] = msg[i];
        return crypto_sign_open(m, sm, sm.length, publicKey) >= 0;
      };
      nacl.sign.keyPair = function() {
        var pk = new Uint8Array(crypto_sign_PUBLICKEYBYTES);
        var sk = new Uint8Array(crypto_sign_SECRETKEYBYTES);
        crypto_sign_keypair(pk, sk);
        return { publicKey: pk, secretKey: sk };
      };
      nacl.sign.keyPair.fromSecretKey = function(secretKey) {
        checkArrayTypes(secretKey);
        if (secretKey.length !== crypto_sign_SECRETKEYBYTES)
          throw new Error("bad secret key size");
        var pk = new Uint8Array(crypto_sign_PUBLICKEYBYTES);
        for (var i = 0;i < pk.length; i++)
          pk[i] = secretKey[32 + i];
        return { publicKey: pk, secretKey: new Uint8Array(secretKey) };
      };
      nacl.sign.keyPair.fromSeed = function(seed) {
        checkArrayTypes(seed);
        if (seed.length !== crypto_sign_SEEDBYTES)
          throw new Error("bad seed size");
        var pk = new Uint8Array(crypto_sign_PUBLICKEYBYTES);
        var sk = new Uint8Array(crypto_sign_SECRETKEYBYTES);
        for (var i = 0;i < 32; i++)
          sk[i] = seed[i];
        crypto_sign_keypair(pk, sk, true);
        return { publicKey: pk, secretKey: sk };
      };
      nacl.sign.publicKeyLength = crypto_sign_PUBLICKEYBYTES;
      nacl.sign.secretKeyLength = crypto_sign_SECRETKEYBYTES;
      nacl.sign.seedLength = crypto_sign_SEEDBYTES;
      nacl.sign.signatureLength = crypto_sign_BYTES;
      nacl.hash = function(msg) {
        checkArrayTypes(msg);
        var h = new Uint8Array(crypto_hash_BYTES);
        crypto_hash(h, msg, msg.length);
        return h;
      };
      nacl.hash.hashLength = crypto_hash_BYTES;
      nacl.verify = function(x, y) {
        checkArrayTypes(x, y);
        if (x.length === 0 || y.length === 0)
          return false;
        if (x.length !== y.length)
          return false;
        return vn(x, 0, y, 0, x.length) === 0 ? true : false;
      };
      nacl.setPRNG = function(fn) {
        randombytes = fn;
      };
      (function() {
        var crypto2 = typeof self !== "undefined" ? self.crypto || self.msCrypto : null;
        if (crypto2 && crypto2.getRandomValues) {
          var QUOTA = 65536;
          nacl.setPRNG(function(x, n) {
            var i, v = new Uint8Array(n);
            for (i = 0;i < n; i += QUOTA) {
              crypto2.getRandomValues(v.subarray(i, i + Math.min(n - i, QUOTA)));
            }
            for (i = 0;i < n; i++)
              x[i] = v[i];
            cleanup(v);
          });
        } else if (true) {
          crypto2 = (init_crypto(), __toCommonJS(exports_crypto));
          if (crypto2 && crypto2.randomBytes) {
            nacl.setPRNG(function(x, n) {
              var i, v = crypto2.randomBytes(n);
              for (i = 0;i < n; i++)
                x[i] = v[i];
              cleanup(v);
            });
          }
        }
      })();
    })(typeof module !== "undefined" && exports ? exports : self.nacl = self.nacl || {});
  });

  // extensions/connect/client/userscript/src/version.ts
  var CONNECT_VERSION = "0.6.39";

  // extensions/connect/client/userscript/src/operation.ts
  class Operation {
    progress;
    expired;
    now;
    stage;
    expiresAt;
    closed = false;
    stop;
    aborted;
    timer;
    constructor(stage, budgetMs, progress, expired, now = () => Date.now()) {
      this.progress = progress;
      this.expired = expired;
      this.now = now;
      if (!Number.isFinite(budgetMs) || budgetMs <= 0)
        throw new RangeError("The operation needs a finite positive budget.");
      this.stage = stage;
      this.expiresAt = this.now() + budgetMs;
      this.aborted = new Promise((_resolve, reject) => {
        this.stop = reject;
      });
      this.aborted.catch(() => {});
      this.timer = this.expirationTimer();
      this.progress(stage);
    }
    get deadline() {
      return this.expiresAt;
    }
    resetBudget(budgetMs) {
      this.assert();
      if (!Number.isFinite(budgetMs) || budgetMs <= 0)
        throw new RangeError("The operation needs a finite positive budget.");
      this.expiresAt = this.now() + budgetMs;
      clearTimeout(this.timer);
      this.timer = this.expirationTimer();
      return this.expiresAt;
    }
    expirationTimer() {
      return setTimeout(() => {
        if (this.closed)
          return;
        const stage = this.stage;
        this.cancel(this.timeout());
        this.expired(stage);
      }, Math.max(1, this.deadline - this.now()));
    }
    timeout() {
      return new Error(`${this.stage} timed out. Try Find accounts again.`);
    }
    assert() {
      if (this.closed)
        throw new Error("The operation was canceled.");
      if (this.now() >= this.deadline)
        throw this.timeout();
    }
    get remainingMs() {
      this.assert();
      return Math.max(1, this.deadline - this.now());
    }
    setStage(stage) {
      this.assert();
      this.stage = stage;
      this.progress(stage);
    }
    async run(stage, work) {
      this.setStage(stage);
      const result = await Promise.race([Promise.resolve().then(() => {
        this.assert();
        return work();
      }), this.aborted]);
      this.assert();
      return result;
    }
    cancel(reason = new Error("The operation was canceled.")) {
      if (this.closed)
        return;
      this.closed = true;
      clearTimeout(this.timer);
      this.stop(reason);
    }
  }

  // extensions/connect/client/src/background/utils.ts
  function toBase64(bytes) {
    return btoa(String.fromCharCode(...bytes));
  }
  function fromBase64(str) {
    return Uint8Array.from(atob(str), (ch) => ch.charCodeAt(0));
  }
  function utf8Bytes(text) {
    const bytes = new TextEncoder().encode(text);
    return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  }
  function randomBytes(byteLength) {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return bytes;
  }
  function randomBase64(byteLength) {
    return toBase64(randomBytes(byteLength));
  }

  // extensions/connect/client/src/background/protocol/connect-protocol.ts
  var import_tweetnacl = __toESM(require_nacl_fast(), 1);

  // extensions/connect/client/src/background/protocol/protocol-error.ts
  class ProtocolError extends Error {
    code;
    constructor(message, code) {
      super(message);
      this.code = code;
    }
  }

  // extensions/connect/client/src/background/protocol/connect-protocol.ts
  class ConnectProtocol {
    _keySize = 24;
    _clientId;
    _runtime;
    _transport;
    _keys;
    _keewebPublicKey;
    _connectedAppName;
    constructor(transport, runtime) {
      this._transport = transport;
      this._runtime = runtime;
      this._clientId = randomBase64(this._keySize);
      this._keys = import_tweetnacl.box.keyPair();
    }
    generateNonce() {
      return randomBytes(this._keySize);
    }
    makeEncryptedRequest(payload) {
      if (this._runtime.allowDebug !== false && (typeof window !== "undefined" && window.logDecryptedPayload || typeof self !== "undefined" && self.logDecryptedPayload)) {
        console.log("Request payload", payload);
      }
      const json = JSON.stringify(payload);
      const data = utf8Bytes(json);
      const nonce = this.generateNonce();
      if (!this._keewebPublicKey) {
        throw new Error("KeeWeb public key is not set");
      }
      const encrypted = import_tweetnacl.box(data, nonce, this._keewebPublicKey, this._keys.secretKey);
      return {
        action: payload.action,
        message: toBase64(encrypted),
        nonce: toBase64(nonce),
        clientID: this._clientId
      };
    }
    static fieldFromBase64(base64, fieldName) {
      if (!base64) {
        throw new Error(`Empty value ${fieldName}: expected base64`);
      }
      try {
        return fromBase64(base64);
      } catch {
        throw new Error(`Bad value ${fieldName}: failed to decode base64`);
      }
    }
    decryptResponsePayload(request, response) {
      if (!response.message) {
        return;
      }
      ConnectProtocol.validateNonce(request.nonce, response.nonce);
      const message = ConnectProtocol.fieldFromBase64(response.message, "message");
      const nonce = ConnectProtocol.fieldFromBase64(response.nonce, "nonce");
      if (!this._keewebPublicKey) {
        throw new Error("KeeWeb public key is not set");
      }
      const data = import_tweetnacl.box.open(message, nonce, this._keewebPublicKey, this._keys.secretKey);
      if (!data) {
        throw new Error("Error decrypting data");
      }
      const json = new TextDecoder().decode(data);
      const payload = JSON.parse(json);
      if (this._runtime.allowDebug !== false && (typeof window !== "undefined" && window.logDecryptedPayload || typeof self !== "undefined" && self.logDecryptedPayload)) {
        console.log("Response payload", payload);
      }
      if (!payload) {
        throw new Error("Empty response payload");
      }
      if (payload.nonce !== response.nonce) {
        throw new Error("Response nonce doesn't match");
      }
      return this.checkResponseError(payload);
    }
    static validateNonce(nonce, incrementedNonce) {
      const nonceData = fromBase64(nonce);
      let i = 0;
      let c = 1;
      for (;i < nonceData.length; ++i) {
        c += nonceData[i];
        nonceData[i] = c;
        c >>= 8;
      }
      const expected = toBase64(nonceData);
      if (expected !== incrementedNonce) {
        throw new Error("Bad nonce in response");
      }
    }
    async request(request) {
      const response = await this._transport.request(request);
      return this.checkResponseError(response);
    }
    checkResponseError(response) {
      if (response.error) {
        if (response.keeWebConnectError) {
          const locErr = this._runtime.getMessage(response.keeWebConnectError);
          throw new Error(locErr);
        } else {
          const locErr = this._runtime.getMessage("errorAppReturnedError");
          if (response.errorCode) {
            const errCodeStr = `[code=${response.errorCode}] `;
            const resErr = `${errCodeStr}${response.error}`;
            throw new ProtocolError(`${locErr}: ${resErr}`, response.errorCode);
          } else {
            throw new Error(`${locErr}: ${response.error}`);
          }
        }
      }
      return response;
    }
    get connectedAppName() {
      return this._connectedAppName;
    }
    async ping() {
      const request = { action: "ping", data: randomBase64(10) };
      const response = await this.request(request);
      if (response.data !== request.data) {
        throw new Error("Ping data is different");
      }
    }
    async changePublicKeys() {
      const request = {
        action: "change-public-keys",
        extensionName: "KeeWeb Connect",
        version: this._runtime.getVersion(),
        publicKey: toBase64(this._keys.publicKey),
        nonce: toBase64(this.generateNonce()),
        clientID: this._clientId
      };
      const response = await this.request(request);
      ConnectProtocol.validateNonce(request.nonce, response.nonce);
      const publicKey = ConnectProtocol.fieldFromBase64(response.publicKey, "publicKey");
      if (publicKey.length !== import_tweetnacl.box.publicKeyLength) {
        throw new Error("Bad publicKey length: expected 32 bytes");
      }
      this._keewebPublicKey = publicKey;
      this._connectedAppName = response.appName;
    }
    async encryptedCall(action, fields = {}) {
      const request = this.makeEncryptedRequest({ action, ...fields });
      const response = await this.request(request);
      return this.decryptResponsePayload(request, response);
    }
    async pair(identity) {
      if (!this._keewebPublicKey) {
        throw new Error("KeeWeb public key is not set");
      }
      const signed = new Uint8Array([
        ...utf8Bytes("kwx-pair-v1"),
        ...this._keys.publicKey,
        ...this._keewebPublicKey
      ]);
      const signature = import_tweetnacl.sign.detached(signed, identity.secretKey);
      const payload = await this.encryptedCall("kwx-pair", {
        identityKey: toBase64(identity.publicKey),
        signature: toBase64(signature)
      });
      return !!payload.known;
    }
    features() {
      return this.encryptedCall("kwx-features");
    }
    getEntries(url, query) {
      return this.encryptedCall("kwx-get-entries", { url, query });
    }
    async getEntryFields(handle, fields) {
      const payload = await this.encryptedCall("kwx-get-entry-fields", {
        handle,
        fields
      });
      return payload.values;
    }
  }

  // extensions/connect/client/userscript/src/message-utils.ts
  var SESSION_TTL = 120000;
  var uuid = () => crypto.randomUUID();
  var object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  var isId = (value) => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
  var fromThisWindow = (event) => !!event.source && (event.source === window || event.source === event.currentTarget);

  // extensions/connect/client/userscript/src/app-bridge.ts
  var ACTIONS = new Set(["ping", "change-public-keys", "kwx-pair", "kwx-features", "kwx-get-entries", "kwx-get-entry-fields"]);
  var documentCapabilities = { receipts: false };
  var appReceiptsSupported = () => documentCapabilities.receipts;
  function watchAppLockState(changed) {
    const origin = location.origin;
    const receive = (event) => {
      if (!event.isTrusted || !fromThisWindow(event) || event.origin !== origin || !object(event.data) || event.data.kwConnect !== "state")
        return;
      if (event.data.action === "database-locked")
        changed(false);
      else if (event.data.action === "database-unlocked")
        changed(true);
    };
    addEventListener("message", receive);
    window.postMessage({ kwConnect: "get-state" }, origin);
    return () => removeEventListener("message", receive);
  }

  class AppBridge {
    origin;
    websiteOrigin;
    capabilities;
    live = true;
    port = uuid();
    pending;
    completed;
    onAttention = () => {};
    onLocked = () => {};
    constructor(origin = location.origin, websiteOrigin, capabilities = documentCapabilities) {
      this.origin = origin;
      this.websiteOrigin = websiteOrigin;
      this.capabilities = capabilities;
      addEventListener("message", this.receive);
    }
    receive = (event) => {
      if (!event.isTrusted || !fromThisWindow(event) || event.origin !== this.origin || !object(event.data) || event.data.kwConnect !== "response" || event.data.kwConnection !== this.port)
        return;
      const response = event.data;
      if (response.action === "attention-required") {
        this.onAttention();
        return;
      }
      if (response.action === "database-locked") {
        this.onLocked();
        this.reset("KeeWebX is locked.");
        return;
      }
      if (response.action === "database-unlocked")
        return;
      const pending = this.pending;
      if (!pending)
        return;
      if ((pending.receipted || response.kwRequest !== undefined) && (response.kwRequest !== pending.id || response.kwAttempt !== pending.attempt))
        return;
      const matches = pending.request.action === "ping" ? response.data === pending.request.data || response.action === "ping" : response.action === pending.request.action;
      if (!matches)
        return;
      if (Date.now() >= pending.deadline) {
        this.reset("The KeeWebX request expired.");
        return;
      }
      this.pending = undefined;
      clearTimeout(pending.timer);
      clearInterval(pending.retry);
      if (response.kwReceipt === 1 && response.kwRequest === pending.id)
        this.capabilities.receipts = true;
      if (response.kwReceipt === 1 && response.kwRequest === pending.id) {
        this.completed = { request: JSON.stringify(pending.request), payload: pending.payload, deadline: pending.deadline };
      }
      const { kwConnect, kwConnection, kwRequest, kwAttempt, kwReceipt, ...wire } = response;
      pending.resolve(wire);
    };
    request(request, deadline = Date.now() + 65000) {
      return this.send(request, deadline);
    }
    replay(request, deadline) {
      const saved = this.completed;
      if (!this.capabilities.receipts || !saved || saved.deadline !== deadline || saved.request !== JSON.stringify(request)) {
        return Promise.reject(new Error("The App request receipt is no longer available. Find accounts again."));
      }
      return this.send(request, deadline, { ...saved.payload, kwAttempt: uuid() });
    }
    send(request, deadline, previous) {
      if (!this.live)
        return Promise.reject(new Error("The connection is closed."));
      if (!object(request) || !ACTIONS.has(request.action) || JSON.stringify(request).length > 262144)
        return Promise.reject(new Error("Unsupported Connect request."));
      if (this.pending)
        return Promise.reject(new Error("KeeWebX is processing another request."));
      if (deadline <= Date.now())
        return Promise.reject(new Error("The request expired."));
      return new Promise((resolve, reject) => {
        const id = previous ? String(previous.kwRequest) : uuid();
        const attempt = previous ? String(previous.kwAttempt) : uuid();
        const snapshot = { ...request };
        const payload = previous ?? { ...snapshot, kwConnect: "request", kwConnection: this.port, kwWebsiteOrigin: this.websiteOrigin, kwRequest: id, kwAttempt: attempt, kwDeadline: deadline };
        const pending = {
          id,
          attempt,
          request: snapshot,
          payload,
          deadline,
          resolve,
          reject,
          receipted: this.capabilities.receipts,
          timer: undefined
        };
        pending.timer = setTimeout(() => {
          if (this.pending === pending)
            this.reset("The KeeWebX Connect request timed out.");
        }, deadline - Date.now());
        this.pending = pending;
        if (pending.receipted || snapshot.action === "ping")
          pending.retry = setInterval(() => {
            if (this.pending !== pending || !this.live || Date.now() >= pending.deadline) {
              clearInterval(pending.retry);
              return;
            }
            try {
              window.postMessage(pending.payload, this.origin);
            } catch {
              this.reset("The App connection could not send this request.");
            }
          }, 750);
        try {
          window.postMessage(payload, this.origin);
        } catch (error) {
          this.pending = undefined;
          clearTimeout(pending.timer);
          clearInterval(pending.retry);
          reject(error instanceof Error ? error : new Error("The App connection could not send this request."));
        }
      });
    }
    reset(reason = "The connection was reset.") {
      if (!this.live)
        return;
      const port = this.port;
      this.completed = undefined;
      this.port = uuid();
      const pending = this.pending;
      this.pending = undefined;
      if (pending) {
        clearTimeout(pending.timer);
        clearInterval(pending.retry);
        pending.reject(new Error(reason));
      }
      try {
        window.postMessage({ kwConnect: "disconnected", kwConnection: port }, this.origin);
      } catch {}
    }
    dispose() {
      this.reset();
      this.live = false;
      removeEventListener("message", this.receive);
    }
  }

  // extensions/connect/client/userscript/src/route-lock.ts
  var lockWorker = `
    self.onmessage = ({ data: name }) => {
        self.onmessage = null;
        navigator.locks.request(name, { mode: 'exclusive' }, () =>
            new Promise(release => {
                self.onmessage = () => release();
                self.postMessage('held');
            })
        ).then(() => self.close(), () => self.postMessage('failed'));
    };
`;
  async function withWorkerLock(name, operation) {
    const url = URL.createObjectURL(new Blob([lockWorker], { type: "text/javascript" }));
    let worker;
    try {
      const lock = new Worker(url);
      worker = lock;
      await new Promise((resolve, reject) => {
        const failed = () => reject(new Error("The selection lock is unavailable."));
        lock.onerror = lock.onmessageerror = failed;
        lock.onmessage = (event) => event.data === "held" ? resolve() : failed();
        lock.postMessage(name);
      });
      try {
        await operation();
      } finally {
        lock.postMessage("release");
        worker = undefined;
      }
    } finally {
      worker?.terminate();
      URL.revokeObjectURL(url);
    }
  }

  // extensions/connect/client/userscript/src/manager-events.ts
  function watchManagerStorage(keys, changed, prefix = false) {
    if (!prefix && GM.info?.scriptHandler === "Violentmonkey" && typeof GM_addValueChangeListener === "function" && typeof GM_removeValueChangeListener === "function") {
      const ids = [];
      const remove = () => {
        for (const id of ids.splice(0))
          try {
            GM_removeValueChangeListener(id);
          } catch {}
      };
      try {
        for (const key of keys)
          ids.push(GM_addValueChangeListener(key, (_key, _old, _next, remote) => {
            if (remote)
              changed();
          }));
        return remove;
      } catch {
        remove();
      }
    }
    const filename = GM.info?.script?.filename;
    if (GM.info?.scriptHandler !== "Userscripts" || !filename)
      return () => {};
    const environment = globalThis;
    const events = environment.browser?.storage?.onChanged ?? environment.chrome?.storage?.onChanged;
    if (!events?.addListener || !events.removeListener)
      return () => {};
    const names = keys.map((key) => `${filename}---${key}`);
    const listener = (changes, area) => {
      if (area === "local" && Object.keys(changes).some((key) => names.some((name) => prefix ? key.startsWith(name) : key === name)))
        changed();
    };
    try {
      events.addListener(listener);
    } catch {
      return () => {};
    }
    return () => {
      try {
        events.removeListener(listener);
      } catch {}
    };
  }
  function watchManagerGrant(key, current, revoke) {
    const filename = GM.info?.script?.filename;
    if (GM.info?.scriptHandler !== "Userscripts" || !filename)
      return () => {};
    const environment = globalThis;
    const events = environment.browser?.storage?.onChanged ?? environment.chrome?.storage?.onChanged;
    if (!events?.addListener || !events.removeListener)
      return () => {};
    const name = `${filename}---${key}`;
    const listener = (changes, area) => {
      const change = changes[name];
      const selected = current();
      if (area === "local" && selected.revision !== undefined && change?.oldValue?.host === selected.host && change.oldValue.authorizationRevision === selected.revision && change.newValue?.host !== selected.host)
        revoke();
    };
    try {
      events.addListener(listener);
    } catch {
      return () => {};
    }
    return () => {
      try {
        events.removeListener(listener);
      } catch {}
    };
  }

  // extensions/connect/client/userscript/src/port-auth.ts
  var import_tweetnacl2 = __toESM(require_nacl_fast(), 1);
  var bytes = (value) => utf8Bytes(JSON.stringify([
    "keewebx-connect-port-ready-v1",
    value.appBoot,
    value.connectionId,
    value.endpoint,
    value.siteOrigin
  ]));
  function signPortReady(value, secretKey) {
    return toBase64(import_tweetnacl2.sign.detached(bytes(value), secretKey));
  }
  function verifyPortReady(value, proof, publicKey) {
    if (typeof proof !== "string" || proof.length !== 88)
      return false;
    try {
      return import_tweetnacl2.sign.detached.verify(bytes(value), fromBase64(proof), fromBase64(publicKey));
    } catch {
      return false;
    }
  }

  // extensions/connect/client/userscript/src/transport-events.ts
  var listeners = new Set;
  function transportEvent(data) {
    for (const listener of listeners) {
      try {
        listener(data);
      } catch {}
    }
  }
  function watchTransport(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  // extensions/connect/diagnostics/src/schema.ts
  var SESSION_MS = 3600000;
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  var codes = new Set([
    "session.started",
    "session.stopped",
    "page.visible",
    "page.hidden",
    "page.show",
    "page.hide",
    "connect.state",
    "connect.action",
    "connect.stage",
    "connect.error",
    "app.locked",
    "app.unlocked",
    "app.receiver",
    "transport.event",
    "command.result"
  ]);
  var booleans = [
    "locked",
    "authorized",
    "authorizing",
    "selected",
    "live",
    "direct",
    "hasSession",
    "hasPort",
    "online",
    "visible",
    "persisted"
  ];
  var enums = {
    layer: ["userscript", "app", "website", "worker"],
    state: ["Initializing", "ReadyToConnect", "Connecting", "Connected", "Error"],
    action: [
      "open",
      "authorize",
      "revoke",
      "lookup",
      "probe",
      "save",
      "close",
      "panel-open",
      "panel-close",
      "config",
      "accounts",
      "escape",
      "anchor-lost",
      "select-account",
      "preference"
    ],
    stage: ["connect", "access", "lookup", "fields", "fill", "test", "authorize", "restore"],
    event: [
      "receiver-ready",
      "discovery",
      "discovery-reply",
      "discovery-timeout",
      "handoff",
      "port-ready",
      "hello-received",
      "hello-replied",
      "wire-received",
      "wire-replied",
      "wire-error",
      "receipt",
      "suppressed",
      "unavailable",
      "discovery-received",
      "discovery-sent",
      "discovery-rejected",
      "port-received",
      "port-rejected",
      "rpc-sent",
      "rpc-received",
      "rpc-accepted",
      "rpc-rejected",
      "runtime-duplicate",
      "relay-opened",
      "relay-ready",
      "relay-error",
      "mailbox-start",
      "mailbox-notified",
      "mailbox-signal",
      "mailbox-signal-read",
      "mailbox-read-failed",
      "mailbox-request",
      "mailbox-reply",
      "mailbox-preferred",
      "port-message",
      "port-posted",
      "port-closed",
      "page-focus",
      "page-blur",
      "page-show",
      "page-hide",
      "page-interaction"
    ],
    reason: ["timeout", "locked", "canceled", "unavailable", "changed", "other"],
    relayCode: [
      "invalid",
      "busy",
      "worker-unavailable",
      "relay-closed",
      "helper-unavailable",
      "noapp",
      "address",
      "disabled",
      "refreshed",
      "unreachable",
      "app-timeout",
      "timeout",
      "expired",
      "inactive"
    ],
    detail: [
      "wrong-source",
      "wrong-address",
      "wrong-host",
      "wrong-origin",
      "wrong-generation",
      "wrong-port",
      "wrong-shape",
      "bad-signature",
      "no-pending",
      "expired",
      "closed",
      "not-selected",
      "duplicate-runtime",
      "legacy",
      "matched",
      "inactive",
      "missing-key",
      "handler-error",
      "decode-error"
    ]
  };
  function object2(value) {
    if (!value || typeof value !== "object")
      return;
    try {
      const prototype = Object.getPrototypeOf(value);
      if (prototype === Object.prototype || prototype === null)
        return value;
    } catch {}
  }
  function field(value, key) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    } catch {
      return;
    }
  }
  function sanitizeData(value) {
    const result = {};
    const record = object2(value);
    if (!record)
      return result;
    for (const key of booleans) {
      const item = field(record, key);
      if (typeof item === "boolean")
        result[key] = item;
    }
    for (const key of ["traceId", "portId"]) {
      const item = field(record, key);
      if (typeof item === "string" && item.length === 36 && UUID.test(item))
        result[key] = item;
    }
    for (const key of ["elapsedMs", "pending", "ports", "authorization", "runtimeCount", "dispatchAt", "sentAt"]) {
      const item = field(record, key);
      const maximum = key === "dispatchAt" || key === "sentAt" ? 8640000000000000 : key === "elapsedMs" ? SESSION_MS : key === "runtimeCount" ? 32 : 1e4;
      if (typeof item === "number" && Number.isFinite(item) && item >= 0 && item <= maximum && (key === "elapsedMs" || Number.isInteger(item)))
        result[key] = item;
    }
    for (const key of Object.keys(enums)) {
      const item = field(record, key);
      if (typeof item === "string" && enums[key].includes(item))
        result[key] = item;
    }
    return result;
  }

  // extensions/connect/client/userscript/src/direct-ports.ts
  var PORT_MARK = "keewebx-connect-port-v1";
  var PORT_IDLE_MS = 10 * 60 * 1000;
  var PORT_SETUP_MS = 25000;

  class AppSetupTimeoutError extends Error {
  }
  var originValid = (value) => {
    if (typeof value !== "string")
      return false;
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.origin === value;
    } catch {
      return false;
    }
  };
  var small = (value) => {
    try {
      return object(value) && JSON.stringify(value).length <= 300000;
    } catch {
      return false;
    }
  };
  var protocolId = (value) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : undefined;
  var recordPortEvent = (event, data, detail, runtimeCount) => {
    transportEvent({ event, detail, runtimeCount, ...object(data) ? {
      traceId: protocolId(data.traceId),
      portId: protocolId(data.connectionId)
    } : {} });
  };

  class SitePortLink {
    endpoint;
    route;
    port;
    helper;
    id;
    nonce;
    sent = false;
    ready = false;
    verifiedReady = false;
    verifiedReply = false;
    consecutiveTimeouts = 0;
    lastSeen = 0;
    promise;
    openingFailure;
    resolve;
    reject;
    timer;
    transfer;
    closingRequested = false;
    setupDeadline = 0;
    listeners = new Set;
    closed = new Set;
    onGrantEnded = () => {};
    generation = 0;
    href = location.href;
    constructor(endpoint) {
      this.endpoint = endpoint;
      addEventListener("message", this.receive);
    }
    get connectionId() {
      return this.port ? this.id : undefined;
    }
    get authenticatedReady() {
      return this.ready && this.verifiedReady && this.href === location.href;
    }
    get hasVerifiedReply() {
      return this.verifiedReply && this.href === location.href;
    }
    configure(route) {
      if (this.route && (route.host !== this.route.host || route.publicKey !== this.route.publicKey))
        this.reset("The selected KeeWebX App changed. Reconnect.");
      this.route = route;
    }
    open(force = false) {
      if (this.href !== location.href) {
        this.reset("The website navigated.");
        this.href = location.href;
      }
      if (!this.route || this.route.messagePort !== 1)
        throw new Error("Authorize the updated Connect script in your existing KeeWebX tab first.");
      if (force || this.ready && Date.now() - this.lastSeen > PORT_IDLE_MS)
        this.reset("The idle connection expired.");
      if (this.ready || this.promise)
        return;
      this.openingFailure = undefined;
      const channel = new MessageChannel;
      this.port = channel.port1;
      this.transfer = channel.port2;
      this.id = uuid();
      this.nonce = uuid();
      this.sent = false;
      this.closingRequested = false;
      this.promise = new Promise((resolve, reject) => {
        this.resolve = resolve;
        this.reject = reject;
      });
      this.promise.catch(() => {});
      const current = this.port, generation = this.generation;
      this.setupDeadline = Date.now() + PORT_SETUP_MS;
      const expire = (message) => {
        recordPortEvent("discovery-timeout", { connectionId: this.id }, "expired");
        this.failSetup(new AppSetupTimeoutError(message));
      };
      current.onmessage = (event) => {
        if (this.port !== current || generation !== this.generation) {
          recordPortEvent("port-rejected", event.data, "wrong-generation");
          return;
        }
        if (!small(event.data) || event.data.marker !== PORT_MARK) {
          recordPortEvent("port-rejected", event.data, "wrong-shape");
          return;
        }
        const data = event.data;
        recordPortEvent("port-received", data);
        if (!this.ready && Date.now() >= this.setupDeadline) {
          expire("The connection attempt expired. Return to the existing KeeWebX App, then reconnect.");
          return;
        }
        if (data.kind === "error") {
          const message = typeof data.message === "string" ? data.message : "The original App could not receive the connection.";
          if (!this.ready && this.relayError(data))
            return;
          this.failSetup(new Error(message));
          return;
        }
        const mismatch = data.connectionId !== this.id ? "wrong-port" : data.appBoot !== this.route?.host ? "wrong-host" : data.endpoint !== this.endpoint.href ? "wrong-address" : data.siteOrigin !== location.origin ? "wrong-origin" : undefined;
        if (mismatch) {
          recordPortEvent("port-rejected", data, mismatch);
          return;
        }
        if (data.kind === "ready" && !this.ready) {
          const authenticated = verifyPortReady(data, data.proof, this.route.publicKey);
          if (!authenticated && (this.route?.readyProof === 1 || data.proof !== undefined)) {
            recordPortEvent("port-rejected", data, "bad-signature");
            this.reset("The App port signature could not be verified. Reconnect to your original App.");
            return;
          }
          recordPortEvent("port-ready", data, authenticated ? "matched" : "legacy");
          this.ready = true;
          this.verifiedReady = authenticated;
          this.lastSeen = Date.now();
          clearTimeout(this.timer);
          if (authenticated)
            this.confirm();
          this.resolve?.();
          this.resolve = this.reject = undefined;
        } else if (data.kind === "reply" && this.ready) {
          this.lastSeen = Date.now();
          for (const listener of this.listeners)
            listener(data.value);
        } else if (data.kind === "closed") {
          if (data.reason === "authorization-ended")
            this.onGrantEnded();
          this.reset("KeeWebX disconnected this port. Reconnect to the existing App.");
        }
      };
      current.onmessageerror = () => {
        if (this.port === current)
          this.reset("The connection could not decode a reply. Reconnect.");
      };
      current.start();
      const url = new URL("connect-port/relay.html", this.endpoint);
      url.searchParams.set("site", location.origin);
      url.searchParams.set("nonce", this.nonce);
      url.searchParams.set("endpoint", this.endpoint.href);
      this.helper = window.open(url.href, PORT_MARK + ":" + this.id) || undefined;
      if (!this.helper) {
        this.failSetup(new Error("Safari blocked the temporary connection page. Allow pop-ups and retry."));
        return;
      }
      recordPortEvent("relay-opened", { connectionId: this.id });
      this.timer = setTimeout(() => {
        if (this.port === current && !this.ready)
          expire("The original KeeWebX App did not reply. Visit that tab, then reconnect.");
      }, Math.max(0, this.setupDeadline - Date.now()));
    }
    failSetup(error) {
      const opening = !this.ready;
      this.reset(error);
      if (opening)
        this.openingFailure = error;
    }
    relayError(data) {
      const startupFailure = data.code === "worker-unavailable" || data.code === "timeout";
      if (data.nonce !== this.nonce || this.id !== data.connectionId && !(startupFailure && data.connectionId === "") || typeof data.code !== "string" || typeof data.message !== "string" || data.message.length > 2048)
        return false;
      const recoverable = startupFailure || data.code === "app-timeout" || data.code === "helper-unavailable";
      transportEvent({
        event: "relay-error",
        portId: this.id,
        ...sanitizeData({ relayCode: data.code }),
        reason: data.code === "app-timeout" || data.code === "timeout" ? "timeout" : "unavailable"
      });
      if (data.code === "app-timeout")
        recordPortEvent("discovery-timeout", data);
      this.failSetup(recoverable ? new AppSetupTimeoutError(data.message) : new Error(data.message));
      return true;
    }
    receive = (event) => {
      if (!event.isTrusted || !this.helper || event.source !== this.helper || event.origin !== this.endpoint.origin || !object(event.data) || event.ports.length || event.data.marker !== PORT_MARK || event.data.nonce !== this.nonce)
        return;
      if (event.data.kind === "error" && !this.ready) {
        this.relayError(event.data);
        return;
      }
      if (event.data.kind !== "relay-ready" || event.data.endpoint !== this.endpoint.href || this.sent || !this.transfer || !this.route)
        return;
      recordPortEvent("relay-ready", { connectionId: this.id });
      this.sent = true;
      const receipt = event.data.appReceipt === "broadcast-v1" ? { publicKey: this.route.publicKey, deadline: String(this.setupDeadline) } : {};
      try {
        this.helper.postMessage({
          marker: PORT_MARK,
          kind: "attach",
          nonce: this.nonce,
          appBoot: this.route.host,
          connectionId: this.id,
          endpoint: this.endpoint.href,
          siteOrigin: location.origin,
          ...receipt
        }, this.endpoint.origin, [this.transfer]);
        this.transfer = undefined;
      } catch {
        this.failSetup(new AppSetupTimeoutError("The temporary connection page could not receive its port. Reconnect."));
      }
    };
    async connect() {
      if (!this.promise)
        throw this.openingFailure ?? new Error("Select Find accounts or Test connection again to reconnect to the existing App.");
      await this.promise;
      if (!this.ready || !this.port || this.href !== location.href)
        throw new Error("The website connection changed. Reconnect.");
      return this.generation;
    }
    confirm() {
      if (!this.ready || !this.helper)
        return;
      const helper = this.helper;
      try {
        if (helper.closed) {
          this.helper = undefined;
          return;
        }
      } catch {}
      if (!this.closingRequested) {
        this.closingRequested = true;
        try {
          helper.postMessage({
            marker: PORT_MARK,
            kind: "relay-complete",
            nonce: this.nonce,
            connectionId: this.id,
            endpoint: this.endpoint.href
          }, this.endpoint.origin);
        } catch {}
        try {
          helper.close();
        } catch {}
      }
      try {
        if (helper.closed && this.helper === helper)
          this.helper = undefined;
      } catch {}
    }
    assert(generation) {
      if (!this.ready || !this.port || generation !== this.generation || this.href !== location.href)
        throw new Error("The website port is no longer connected. Reconnect to the existing App.");
    }
    requestTimedOut(generation) {
      if (generation !== this.generation)
        return;
      if (!this.authenticatedReady || ++this.consecutiveTimeouts >= 2)
        this.reset("The KeeWebX port timed out. Reconnect to the original App.");
    }
    acknowledge(generation) {
      this.assert(generation);
      this.verifiedReply = true;
      this.consecutiveTimeouts = 0;
    }
    send(value) {
      this.assert(this.generation);
      this.lastSeen = Date.now();
      try {
        this.port.postMessage({ marker: PORT_MARK, kind: "request", connectionId: this.id, value });
        transportEvent({
          event: "port-posted",
          portId: this.id,
          traceId: object(value) && object(value.packet) ? protocolId(value.packet.id) : undefined
        });
      } catch (error) {
        this.reset("The website port could not send a request. Reconnect.");
        throw error;
      }
    }
    subscribe(listener, closed) {
      this.listeners.add(listener);
      if (closed)
        this.closed.add(closed);
      return () => {
        this.listeners.delete(listener);
        if (closed)
          this.closed.delete(closed);
      };
    }
    reset(reason = "The website connection closed.") {
      const error = typeof reason === "string" ? new Error(reason) : reason;
      this.openingFailure = undefined;
      if (this.port)
        recordPortEvent("port-rejected", { connectionId: this.id }, "closed");
      this.generation++;
      clearTimeout(this.timer);
      if (this.helper) {
        if (this.closingRequested) {
          try {
            this.helper.postMessage({
              marker: PORT_MARK,
              kind: "relay-complete",
              nonce: this.nonce,
              connectionId: this.id,
              endpoint: this.endpoint.href
            }, this.endpoint.origin);
          } catch {}
        } else {
          try {
            this.helper.postMessage({
              marker: PORT_MARK,
              kind: "relay-cancel",
              nonce: this.nonce,
              connectionId: this.id,
              endpoint: this.endpoint.href
            }, this.endpoint.origin);
          } catch {}
          try {
            this.helper.close();
          } catch {}
        }
      }
      this.helper = undefined;
      try {
        this.port?.postMessage({ marker: PORT_MARK, kind: "close", connectionId: this.id });
      } catch {}
      this.port?.close();
      this.transfer?.close();
      this.port = this.transfer = undefined;
      this.ready = false;
      this.verifiedReady = false;
      this.verifiedReply = false;
      this.consecutiveTimeouts = 0;
      this.sent = false;
      this.promise = undefined;
      for (const closed of [...this.closed])
        closed(error.message);
      this.reject?.(error);
      this.resolve = this.reject = undefined;
    }
    dispose() {
      this.reset();
      this.listeners.clear();
      this.closed.clear();
      removeEventListener("message", this.receive);
    }
  }
  var appReceiverCoordinator = Symbol.for(PORT_MARK + ":app-receivers");

  class AppReceiverCoordinator {
    container;
    receivers = new Set;
    constructor(container) {
      this.container = container;
      container.addEventListener("message", this.receive);
    }
    get size() {
      return Math.min(32, this.receivers.size);
    }
    add(receiver) {
      this.receivers.add(receiver);
      if (this.receivers.size > 1)
        recordPortEvent("runtime-duplicate", undefined, "duplicate-runtime", this.size);
      return () => {
        this.receivers.delete(receiver);
        if (!this.receivers.size) {
          this.container.removeEventListener("message", this.receive);
          if (this.container[appReceiverCoordinator] === this)
            delete this.container[appReceiverCoordinator];
        }
      };
    }
    receive = (event) => {
      const dispatchAt = Date.now(), started = performance.now();
      const data = event.data;
      if (!object(data) || data.marker !== PORT_MARK || !["find-app", "attach-port"].includes(data.kind))
        return;
      const received = data.kind === "find-app" ? "discovery-received" : "port-received";
      const rejected = data.kind === "find-app" ? "discovery-rejected" : "port-rejected";
      transportEvent({
        event: received,
        traceId: protocolId(data.traceId),
        portId: protocolId(data.connectionId),
        runtimeCount: this.size,
        dispatchAt,
        ...sanitizeData({ sentAt: data.sentAt }),
        elapsedMs: Math.max(0, performance.now() - started)
      });
      let workerURL;
      try {
        workerURL = event.source?.scriptURL;
      } catch {}
      const candidates = [...this.receivers].filter((receiver2) => receiver2.workerURL === workerURL);
      if (!candidates.length) {
        recordPortEvent(rejected, data, "wrong-source", this.size);
        return;
      }
      if (event.ports.length !== 1) {
        recordPortEvent(rejected, data, "wrong-port", this.size);
        return;
      }
      const owner = candidates.find((receiver2) => receiver2.host() === data.appBoot);
      const receiver = owner ?? (data.kind === "find-app" ? candidates.find((receiver2) => receiver2.endpoint === data.endpoint) ?? candidates[0] : undefined);
      if (!receiver) {
        recordPortEvent(rejected, data, "wrong-host", this.size);
        return;
      }
      receiver.receive(event);
    };
  }

  class AppPortReceiver {
    endpoint;
    snapshot;
    request;
    released;
    diagnostic;
    admit;
    prove;
    ports = new Map;
    probes = new Map;
    coordinator;
    unregister;
    idleTimer;
    disposed = false;
    constructor(endpoint, snapshot, request, released, diagnostic = () => {}, admit = () => this.snapshot().active, prove) {
      this.endpoint = endpoint;
      this.snapshot = snapshot;
      this.request = request;
      this.released = released;
      this.diagnostic = diagnostic;
      this.admit = admit;
      this.prove = prove;
      const container = navigator.serviceWorker;
      this.coordinator = container[appReceiverCoordinator] ??= new AppReceiverCoordinator(container);
      this.unregister = this.coordinator.add({
        host: () => this.snapshot().host,
        endpoint: endpoint.href,
        workerURL: new URL("connect-port/worker.js", endpoint).href,
        receive: this.receive
      });
      navigator.serviceWorker.startMessages?.();
      this.diagnostic("Direct receiver registered");
      this.idleTimer = setInterval(() => {
        for (const [id, peer] of this.ports)
          if (Date.now() - peer.lastSeen > PORT_IDLE_MS)
            this.remove(id);
      }, 30000);
    }
    get runtimeCount() {
      return this.coordinator.size;
    }
    get portCount() {
      return this.ports.size;
    }
    closeProbe(port) {
      clearTimeout(this.probes.get(port));
      this.probes.delete(port);
      port.onmessage = null;
      port.close();
    }
    remove(id, reason = "expired") {
      const peer = this.ports.get(id);
      if (!peer)
        return;
      transportEvent({ event: "port-closed", portId: id, reason: reason === "expired" ? "timeout" : reason === "authorization-ended" || reason === "replaced" ? "changed" : reason === "peer-closed" ? "canceled" : "unavailable" });
      clearTimeout(peer.setupTimer);
      try {
        peer.port.postMessage({
          marker: PORT_MARK,
          kind: "closed",
          connectionId: id,
          appBoot: this.snapshot().host,
          endpoint: this.endpoint.href,
          siteOrigin: peer.origin,
          reason
        });
      } catch {}
      peer.port.close();
      this.ports.delete(id);
      this.released(id);
    }
    receive = (event) => {
      if (this.disposed)
        return;
      const data = event.data;
      if (!object(data) || data.marker !== PORT_MARK)
        return;
      let sourceMatches = false;
      try {
        sourceMatches = !!event.source && event.source.scriptURL === new URL("connect-port/worker.js", this.endpoint).href;
      } catch {}
      const matchesAddress = data.endpoint === this.endpoint.href;
      this.diagnostic(`${data.kind === "find-app" ? "Discovery" : "Handoff"}: worker=${sourceMatches ? "match" : "rejected"}; address=${matchesAddress ? "match" : "different"}; ports=${event.ports.length}; trusted=${event.isTrusted}`);
      if (!sourceMatches || event.ports.length !== 1)
        return;
      const port = event.ports[0], state = this.snapshot();
      if (data.kind === "attach-port" && data.appBoot !== state.host)
        return;
      if (data.kind === "attach-port" && data.handoffDeadline !== undefined && (!Number.isFinite(data.handoffDeadline) || data.handoffDeadline <= Date.now() || data.handoffDeadline > Date.now() + PORT_SETUP_MS)) {
        recordPortEvent("port-rejected", data, "expired", this.runtimeCount);
        port.postMessage({ marker: PORT_MARK, kind: "error", code: "expired", message: "The connection attempt expired. Reconnect from the website." });
        port.close();
        return;
      }
      if (data.kind === "find-app") {
        const reply2 = {
          marker: PORT_MARK,
          kind: matchesAddress && state.active && data.appBoot === state.host ? "app-ready" : "app-state",
          appBoot: state.host,
          endpoint: data.endpoint,
          state: !matchesAddress ? "address-mismatch" : state.active ? "enabled" : "disabled",
          receiverVersion: CONNECT_VERSION,
          ...protocolId(data.traceId) ? { traceId: data.traceId } : {}
        };
        try {
          port.postMessage(reply2);
        } catch {}
        if (data.replyViaWorker === true && reply2.traceId) {
          try {
            event.source.postMessage(reply2);
          } catch {}
        }
        recordPortEvent("discovery-sent", data, !matchesAddress ? "wrong-address" : data.appBoot !== state.host ? "wrong-host" : "matched", this.runtimeCount);
        this.diagnostic(`Discovery reply posted: ${state.active ? "enabled" : "disabled"}; selected=${data.appBoot === state.host ? "match" : "changed"}`);
        this.probes.set(port, setTimeout(() => this.closeProbe(port), 1e4));
        port.onmessage = (event2) => {
          if (event2.data?.marker === PORT_MARK && event2.data.kind === "probe-done") {
            const result = ["ready", "refreshed", "disabled", "address-mismatch", "timeout", "unreachable"].includes(event2.data.state) ? event2.data.state : "received";
            this.diagnostic("Discovery worker result: " + result);
          }
          this.closeProbe(port);
        };
        port.start();
        return;
      }
      if (data.kind !== "attach-port" || !matchesAddress || !isId(data.connectionId) || !originValid(data.siteOrigin)) {
        recordPortEvent("port-rejected", data, !matchesAddress ? "wrong-address" : !originValid(data.siteOrigin) ? "wrong-origin" : "wrong-shape", this.runtimeCount);
        port.close();
        return;
      }
      if (!state.active) {
        recordPortEvent("port-rejected", data, "not-selected", this.runtimeCount);
        port.postMessage({
          marker: PORT_MARK,
          kind: "error",
          code: "disabled",
          message: "Connect is disabled in this KeeWebX App. Unlock it and authorize Connect, then retry."
        });
        port.close();
        return;
      }
      this.diagnostic("Handoff received; validating selected App grant");
      if (!this.admit()) {
        recordPortEvent("port-rejected", data, "not-selected", this.runtimeCount);
        this.diagnostic("Handoff rejected: selected App grant unavailable");
        port.postMessage({ marker: PORT_MARK, kind: "error", code: "inactive", message: "The selected App grant is unavailable. Select this tab again in Connect." });
        port.close();
        return;
      }
      const ready = { marker: PORT_MARK, kind: "ready", connectionId: data.connectionId, appBoot: state.host, endpoint: this.endpoint.href, siteOrigin: data.siteOrigin };
      let proof;
      try {
        proof = this.prove?.(ready);
      } catch {
        recordPortEvent("port-rejected", data, "bad-signature", this.runtimeCount);
        this.diagnostic("Handoff rejected: port signing failed");
        port.postMessage({ marker: PORT_MARK, kind: "error", message: "The App could not authenticate this port. Reconnect." });
        port.close();
        return;
      }
      for (const [id2, peer2] of this.ports)
        if (Date.now() - peer2.lastSeen > PORT_IDLE_MS)
          this.remove(id2);
      if (this.ports.size >= 32) {
        port.postMessage({ marker: PORT_MARK, kind: "error", message: "Too many website connections. Close an old website and retry." });
        port.close();
        return;
      }
      const { connectionId: id, siteOrigin: origin } = data;
      this.remove(id, "replaced");
      const peer = {
        port,
        origin,
        lastSeen: Date.now(),
        setupDeadline: Date.now() + PORT_SETUP_MS,
        setupTimer: undefined
      };
      this.ports.set(id, peer);
      peer.setupTimer = setTimeout(() => {
        if (this.ports.get(id) === peer)
          this.remove(id);
      }, PORT_SETUP_MS);
      const reply = (value) => {
        const traceId = object(value) && object(value.packet) ? protocolId(value.packet.id) : undefined;
        if (this.ports.get(id) === peer && this.snapshot().active) {
          if (peer.setupTimer !== undefined && Date.now() >= peer.setupDeadline) {
            this.remove(id);
            return;
          }
          clearTimeout(peer.setupTimer);
          peer.setupTimer = undefined;
          peer.lastSeen = Date.now();
          port.postMessage({
            marker: PORT_MARK,
            kind: "reply",
            connectionId: id,
            appBoot: state.host,
            endpoint: this.endpoint.href,
            siteOrigin: origin,
            value
          });
          transportEvent({ event: "port-posted", portId: id, traceId });
        } else
          transportEvent({
            event: "port-rejected",
            portId: id,
            traceId,
            detail: this.ports.get(id) !== peer ? "wrong-generation" : "inactive"
          });
      };
      port.onmessage = (message) => {
        const value = message.data;
        const traceId = object(value) && object(value.value) && object(value.value.packet) ? protocolId(value.value.packet.id) : undefined;
        transportEvent({ event: "port-message", portId: id, traceId });
        const rejection = this.ports.get(id) !== peer ? "wrong-generation" : !small(value) || value.marker !== PORT_MARK ? "wrong-shape" : value.connectionId !== id ? "wrong-port" : undefined;
        if (rejection) {
          transportEvent({ event: "port-rejected", portId: id, traceId, detail: rejection });
          return;
        }
        if (peer.setupTimer !== undefined && Date.now() >= peer.setupDeadline) {
          this.remove(id);
          return;
        }
        if (!this.snapshot().active) {
          this.remove(id, "inactive");
          return;
        }
        if (Date.now() - peer.lastSeen > PORT_IDLE_MS) {
          this.remove(id);
          return;
        }
        if (value.kind === "close") {
          this.remove(id, "peer-closed");
          return;
        }
        peer.lastSeen = Date.now();
        if (value.kind === "request")
          this.request(value.value, reply, origin, id).catch(() => {
            transportEvent({ event: "rpc-rejected", portId: id, traceId, detail: "handler-error" });
            this.remove(id, "handler-error");
          });
      };
      port.onmessageerror = () => {
        transportEvent({ event: "port-rejected", portId: id, detail: "decode-error" });
        this.remove(id, "decode-error");
      };
      port.start();
      const receipt = { ...ready, ...proof ? { proof } : {} };
      port.postMessage(receipt);
      if (proof && data.handoffDeadline !== undefined) {
        let channel;
        try {
          channel = new BroadcastChannel(`${PORT_MARK}:ready:${id}`);
          channel.postMessage(receipt);
        } catch {} finally {
          channel?.close();
        }
      }
      recordPortEvent("port-ready", data, proof ? "matched" : "legacy", this.runtimeCount);
      this.diagnostic(proof ? "Authenticated port ready posted" : "Legacy port ready posted");
    };
    clear() {
      for (const id of [...this.ports.keys()])
        this.remove(id, "authorization-ended");
    }
    dispose() {
      if (this.disposed)
        return;
      this.disposed = true;
      this.unregister();
      clearInterval(this.idleTimer);
      for (const port of this.probes.keys())
        this.closeProbe(port);
      this.clear();
    }
  }

  // extensions/connect/client/userscript/src/reply-receipt.ts
  class ReplyReceipt {
    now;
    latest;
    constructor(now = () => Date.now()) {
      this.now = now;
    }
    remember(binding, reply) {
      this.clear();
      if (Number.isFinite(binding.deadline) && binding.deadline > this.now()) {
        this.latest = { binding: { ...binding }, reply };
      }
    }
    read(binding) {
      const entry = this.latest;
      if (!entry)
        return;
      if (entry.binding.deadline <= this.now()) {
        this.clear();
        return;
      }
      const saved = entry.binding;
      if (saved.request === binding.request && saved.port === binding.port && saved.authorization === binding.authorization && saved.key === binding.key && saved.deadline === binding.deadline)
        return entry.reply;
    }
    clear() {
      this.latest = undefined;
    }
  }

  // extensions/connect/client/userscript/src/native-connect.ts
  var import_tweetnacl4 = __toESM(require_nacl_fast(), 1);

  // extensions/connect/client/userscript/src/identity.ts
  var import_tweetnacl3 = __toESM(require_nacl_fast(), 1);
  var KEY = "keewebx-userscript-connect-identity-v1";
  async function identity(create = false) {
    const stored = await GM.getValue(KEY);
    if (stored) {
      if (typeof stored.publicKey !== "string" || typeof stored.secretKey !== "string")
        throw new Error("The userscript identity is invalid. Initialize it again in KeeWebX.");
      const secretKey = fromBase64(stored.secretKey);
      if (secretKey.length !== import_tweetnacl3.sign.secretKeyLength)
        throw new Error("The userscript identity key is invalid.");
      const keys2 = import_tweetnacl3.sign.keyPair.fromSecretKey(secretKey);
      if (toBase64(keys2.publicKey) !== stored.publicKey)
        throw new Error("The userscript identity data is inconsistent.");
      return keys2;
    }
    if (!create)
      throw new Error("Open your KeeWebX tab, unlock a vault and tap the floating KeeWebX icon → Authorize Connect.");
    const keys = import_tweetnacl3.sign.keyPair();
    await GM.setValue(KEY, { publicKey: toBase64(keys.publicKey), secretKey: toBase64(keys.secretKey) });
    return keys;
  }

  // extensions/connect/client/userscript/src/site-link.ts
  var SETUP_MARK = "keewebx-connect-relay-setup-v1";
  var TIMEOUT = 8000;
  var httpsOrigin = (value) => /^https:\/\/[^/]+$/.test(value);

  class SiteLink {
    linked;
    waiting;
    options;
    peer;
    origin;
    pending;
    timer;
    constructor(peer, linked, waiting = () => {}, options = {}) {
      this.linked = linked;
      this.waiting = waiting;
      this.options = options;
      this.peer = peer;
      addEventListener("message", this.receive);
    }
    expect(peer, origin) {
      this.pause();
      this.peer = peer;
      this.origin = origin;
      this.challenge(peer, origin);
    }
    restart() {
      if (this.options.followOpener && window.opener)
        this.peer = window.opener;
      if (this.peer && !this.peer.closed)
        this.challenge(this.peer, this.options.followOpener ? undefined : this.origin);
    }
    recover() {
      if (this.options.followOpener && window.opener && window.opener !== this.peer) {
        this.restart();
        return;
      }
      if (this.pending && Date.now() < this.pending.deadline)
        this.send();
      else
        this.restart();
    }
    challenge(peer, origin) {
      this.pause();
      this.pending = { peer, origin, nonce: crypto.randomUUID(), deadline: Date.now() + TIMEOUT };
      this.waiting(false);
      this.send();
      this.timer = setInterval(() => this.send(), 400);
    }
    send() {
      const pending = this.pending;
      if (!pending)
        return;
      if (Date.now() >= pending.deadline || pending.peer.closed) {
        this.pause();
        this.waiting(true);
        return;
      }
      pending.peer.postMessage({ marker: SETUP_MARK, kind: "ready", nonce: pending.nonce, routingId: this.options.routingId, endpoint: this.options.endpoint }, pending.origin || "*");
    }
    receive = (event) => {
      if (!event.isTrusted || !event.source || fromThisWindow(event) || !httpsOrigin(event.origin) || event.data?.marker !== SETUP_MARK || event.data.routingId !== this.options.routingId || event.data.endpoint !== this.options.endpoint)
        return;
      const peer = event.source;
      if (event.data.kind === "reconnect") {
        if (this.origin ? event.origin !== this.origin && !(this.options.followOpener && peer === this.peer) : peer !== this.peer)
          return;
        const pending2 = this.pending;
        if (pending2 && pending2.peer === peer && pending2.origin === event.origin && Date.now() < pending2.deadline)
          this.send();
        else
          this.challenge(peer, event.origin);
        return;
      }
      const pending = this.pending;
      if (event.data.kind !== "site" || !pending || peer !== pending.peer || pending.origin && pending.origin !== event.origin || event.data.nonce !== pending.nonce)
        return;
      if (Date.now() >= pending.deadline) {
        this.challenge(peer, event.origin);
        return;
      }
      this.pause();
      this.pending = undefined;
      this.peer = peer;
      this.origin = event.origin;
      this.linked(peer, event.origin);
    };
    pause() {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    dispose() {
      this.pause();
      this.pending = undefined;
      removeEventListener("message", this.receive);
    }
  }

  // extensions/connect/client/userscript/src/connect-mailbox.ts
  var ROOT = "keewebx-connect-mailbox-v1:";
  var WAKE_KEY = "keewebx-connect-mailbox-wake-v1";
  var WAKE_CHECK_MS = 1500;
  var key = (kind, host, id) => `${ROOT}${kind}:${host}:${id}`;
  var discard = (name) => {
    Promise.resolve().then(() => GM.deleteValue(name)).catch(() => {});
  };
  var bounded = (operation) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Userscripts storage did not respond.")), 5000);
    Promise.resolve().then(operation).then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  var write = (name, value, current = () => true) => bounded(async () => {
    if (!current() || value.packet.deadline <= Date.now())
      return;
    await GM.setValue(name, value);
    if (!current() || value.packet.deadline <= Date.now())
      discard(name);
  });
  function signal(value) {
    const { host, id, deadline } = value.packet;
    if (deadline <= Date.now())
      return;
    bounded(() => GM.setValue(WAKE_KEY, { host, id, deadline })).then(() => transportEvent({ event: "mailbox-signal", traceId: id }), () => transportEvent({ event: "mailbox-signal", traceId: id, reason: "unavailable" }));
  }
  function batch(names, after, limit) {
    names.sort();
    const found = names.findIndex((name) => name > after), start = found < 0 ? 0 : found;
    return [...names.slice(start), ...names.slice(0, start)].slice(0, limit);
  }

  class ConnectMailbox {
    host;
    deliver;
    failed;
    live = false;
    busy = false;
    wakePending = false;
    generation = 0;
    requestCursor = "";
    cleanupCursor = "";
    pollIdle = true;
    timer;
    wakeTimer;
    lastSignal;
    unwatch;
    constructor(host, deliver, failed) {
      this.host = host;
      this.deliver = deliver;
      this.failed = failed;
    }
    get available() {
      return typeof GM.listValues === "function";
    }
    start(pollIdle = true, checkMissedEvents = false) {
      if (this.live || !this.available)
        return;
      const exactWake = GM.info?.scriptHandler === "Violentmonkey";
      this.pollIdle = pollIdle && !exactWake;
      this.live = true;
      this.generation++;
      this.unwatch = watchManagerStorage([exactWake ? WAKE_KEY : `${ROOT}request:${this.host}:`], () => {
        transportEvent({ event: "mailbox-notified" });
        this.wake();
      }, !exactWake);
      addEventListener("focus", this.wake);
      addEventListener("pageshow", this.wake);
      addEventListener("visibilitychange", this.wake);
      this.wake();
      if (checkMissedEvents || exactWake)
        this.scheduleWakeCheck(this.generation);
    }
    stop() {
      this.live = false;
      this.generation++;
      this.busy = false;
      this.wakePending = false;
      clearTimeout(this.timer);
      clearTimeout(this.wakeTimer);
      this.lastSignal = undefined;
      this.unwatch?.();
      this.unwatch = undefined;
      removeEventListener("focus", this.wake);
      removeEventListener("pageshow", this.wake);
      removeEventListener("visibilitychange", this.wake);
    }
    scheduleWakeCheck(generation) {
      this.wakeTimer = setTimeout(async () => {
        const current = () => this.live && generation === this.generation;
        try {
          const hint = await bounded(() => GM.getValue(WAKE_KEY));
          if (current() && hint?.host === this.host && typeof hint.id === "string" && hint.id !== this.lastSignal && Number.isFinite(hint.deadline) && hint.deadline > Date.now()) {
            this.lastSignal = hint.id;
            transportEvent({ event: "mailbox-signal-read", traceId: hint.id });
            this.wake();
          }
        } catch {
          if (current())
            transportEvent({ event: "mailbox-read-failed", reason: "unavailable" });
        } finally {
          if (current())
            this.scheduleWakeCheck(generation);
        }
      }, WAKE_CHECK_MS);
    }
    wake = () => {
      if (!this.live)
        return;
      if (this.busy) {
        this.wakePending = true;
        return;
      }
      clearTimeout(this.timer);
      this.read();
    };
    async read() {
      this.busy = true;
      this.wakePending = false;
      let pendingRequests = false;
      const generation = this.generation, current = () => this.live && generation === this.generation;
      try {
        const names = await bounded(() => GM.listValues());
        if (!current())
          return;
        const requestPrefix = `${ROOT}request:${this.host}:`;
        for (const name of batch(names.filter((name2) => name2.startsWith(requestPrefix)), this.requestCursor, 128)) {
          if (!current())
            return;
          this.requestCursor = name;
          const value = await bounded(() => GM.getValue(name)), p = value?.packet;
          if (!current())
            return;
          if (!p || !Number.isFinite(p.deadline) || p.deadline <= Date.now() || p.deadline > Date.now() + 66000) {
            discard(name);
            continue;
          }
          if (name !== key("request", this.host, p.id) || p.host !== this.host)
            continue;
          pendingRequests = true;
          discard(name);
          transportEvent({ event: "mailbox-request", traceId: p.id });
          this.deliver(value, async (reply) => {
            await write(key("reply", this.host, p.id), reply, current);
            if (current())
              transportEvent({ event: "mailbox-reply", traceId: p.id });
          }).catch((error) => {
            if (current())
              this.failed(error instanceof Error ? error : new Error("Connect request failed."));
          });
        }
        for (const name of batch(names.filter((name2) => name2.startsWith(ROOT) && !name2.startsWith(requestPrefix)), this.cleanupCursor, 32)) {
          if (!current())
            return;
          this.cleanupCursor = name;
          const value = await bounded(() => GM.getValue(name)), deadline = value?.packet?.deadline;
          if (!current())
            return;
          if (!Number.isFinite(deadline) || deadline <= Date.now() || deadline > Date.now() + 66000)
            discard(name);
        }
      } catch (error) {
        if (current()) {
          transportEvent({ event: "mailbox-read-failed", reason: "unavailable" });
          this.failed(error instanceof Error ? error : new Error("Userscripts storage is unavailable."));
        }
      } finally {
        if (current()) {
          this.busy = false;
          if (this.wakePending)
            this.timer = setTimeout(this.wake, 0);
          else if (this.pollIdle || pendingRequests)
            this.timer = setTimeout(this.wake, 150);
        }
      }
    }
  }
  function mailboxRequest(value, reply, failed) {
    const p = value.packet, requestKey = key("request", p.host, p.id), replyKey = key("reply", p.host, p.id);
    let active = true, reading = false, timer;
    const read = async () => {
      if (!active || reading)
        return;
      reading = true;
      try {
        const result = await bounded(() => GM.getValue(replyKey));
        if (active && result)
          reply(result);
      } catch (error) {
        if (active)
          failed(error instanceof Error ? error : new Error("Userscripts storage is unavailable."));
      } finally {
        reading = false;
        if (active)
          timer = setTimeout(read, 100);
      }
    };
    const unwatch = watchManagerStorage([replyKey], () => {
      clearTimeout(timer);
      read();
    });
    write(requestKey, value, () => active).then(() => {
      if (active) {
        signal(value);
        read();
      } else
        discard(requestKey);
    }, (error) => {
      if (active)
        failed(error instanceof Error ? error : new Error("Could not send the Connect request."));
    });
    return () => {
      active = false;
      clearTimeout(timer);
      unwatch();
      discard(requestKey);
      discard(replyKey);
    };
  }
  function mailboxRelease(value) {
    const name = key("request", value.packet.host, value.packet.id);
    write(name, value).then(() => {
      signal(value);
      setTimeout(() => discard(name), Math.max(0, value.packet.deadline - Date.now()));
    }, () => {});
  }

  // extensions/connect/client/userscript/src/mailbox-recovery.ts
  var MAILBOX_RECOVERY_MS = 30000;
  function sameRecoveryRoute(left, right) {
    return left.host === right.host && left.owner === right.owner && left.endpoint === right.endpoint && left.publicKey === right.publicKey && left.authorizationRevision === right.authorizationRevision && left.mailbox === right.mailbox && left.messagePort === right.messagePort;
  }

  class MailboxRecovery {
    epoch = 0;
    preference;
    current(attempt) {
      return attempt?.epoch === this.epoch;
    }
    begin(route, href, retryDirect = false) {
      if (retryDirect)
        this.clear();
      this.refresh(route, href);
      return { epoch: ++this.epoch, mailbox: this.preference !== undefined };
    }
    refresh(route, href) {
      const choice = this.preference;
      if (choice && (!route || !sameRecoveryRoute(choice.route, route) || choice.href !== href || Date.now() < choice.observedAt || Date.now() - choice.observedAt >= MAILBOX_RECOVERY_MS))
        this.clear();
    }
    verified(attempt, route, href, receivedAt) {
      if (!attempt || attempt.epoch !== this.epoch || !route.mailbox || route.messagePort !== 1 || !Number.isFinite(receivedAt) || receivedAt > Date.now() || Date.now() - receivedAt >= MAILBOX_RECOVERY_MS)
        return;
      this.preference = { route: { ...route }, href, observedAt: receivedAt };
    }
    failed(attempt) {
      if (this.current(attempt))
        this.preference = undefined;
    }
    clear() {
      this.preference = undefined;
      this.epoch++;
    }
  }

  // extensions/connect/client/userscript/src/native-connect.ts
  var MARK = "keewebx-native-connect-v1";
  var REUSED_PORT_HELLO_MS = 3000;
  var APP_VISIT_BUDGET_MS = 60000;
  var LOCAL_APP_WAIT_HINT_MS = 2000;

  class RequestDeadlineError extends Error {
  }

  class MailboxDeliveryError extends Error {
  }
  var channelName = (endpoint) => `${MARK}:${endpoint.href}`;
  var routeKey = (endpoint) => `${MARK}:selected:${endpoint.href}`;
  var isIOSUserscripts = () => GM.info?.scriptHandler === "Userscripts" && (/iPhone|iPad|iPod/.test(navigator.userAgent) || navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var firefoxManager = () => GM.info?.scriptHandler === "Violentmonkey" && /Firefox\//.test(navigator.userAgent);
  var canonical = (value) => Array.isArray(value) ? value.map(canonical) : object(value) ? Object.fromEntries(Object.keys(value).sort().filter((key2) => value[key2] !== undefined).map((key2) => [key2, canonical(value[key2])])) : value;
  var bytes2 = (value) => utf8Bytes(JSON.stringify(canonical(value)));
  var signed = (packet, keys) => ({ packet: canonical(JSON.parse(JSON.stringify(packet))), signature: toBase64(import_tweetnacl4.sign.detached(bytes2(packet), keys.secretKey)) });
  var verified = (value, key2) => {
    if (!object(value) || !object(value.packet) || typeof value.signature !== "string")
      return false;
    try {
      return import_tweetnacl4.sign.detached.verify(bytes2(value.packet), fromBase64(value.signature), key2);
    } catch {
      return false;
    }
  };
  function managerCall(operation, description = "Userscripts settings", timeout = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${description} did not respond.`)), timeout);
      Promise.resolve().then(operation).then((value) => {
        clearTimeout(timer);
        resolve(value);
      }, (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }
  async function approvedRoute(endpoint, strict = false) {
    const route = await managerCall(() => GM.getValue(routeKey(endpoint)));
    if (object(route) && isId(route.host) && isId(route.owner) && route.endpoint === endpoint.href && typeof route.publicKey === "string")
      return route;
    if (strict && route != null)
      throw new Error("Saved app selection is invalid. Reauthorize your existing KeeWebX tab.");
  }
  var valid = (p) => isId(p.host) && isId(p.id) && isId(p.document) && /^https:\/\/[^/]+$/.test(p.origin) && Number.isFinite(p.deadline) && p.deadline > Date.now() && p.deadline <= Date.now() + 66000 && ["hello", "wire", "probe", "focus", "release"].includes(p.operation);
  var directClients = new Map;
  function directClient(endpoint) {
    let client = directClients.get(endpoint.href);
    if (!client) {
      client = { link: new SitePortLink(endpoint), revision: 0, recovery: new MailboxRecovery };
      directClients.set(endpoint.href, client);
      const current = client;
      current.link.onGrantEnded = () => {
        current.recovery.clear();
        current.revision++;
        current.route = undefined;
        current.keys = undefined;
      };
      addEventListener("pagehide", () => {
        current.recovery.clear();
        current.link.reset();
        current.revision++;
      });
    }
    return client;
  }
  async function prepareDirect(endpoint) {
    const client = directClient(endpoint), revision = ++client.revision;
    try {
      const route = await approvedRoute(endpoint);
      const keys = route?.messagePort === 1 ? await managerCall(() => identity()) : undefined;
      if (client.revision !== revision)
        return;
      if (!route || route.publicKey !== (keys ? toBase64(keys.publicKey) : route.publicKey)) {
        client.recovery.clear();
        client.link.reset("The saved Connect authorization changed.");
        client.route = undefined;
        client.keys = undefined;
        return;
      }
      client.recovery.refresh(route, location.href);
      if (client.route && client.route.host !== route.host)
        client.link.reset("The selected KeeWebX App changed.");
      client.route = route;
      client.keys = keys;
      if (route.messagePort === 1)
        client.link.configure(route);
    } catch (error) {
      if (client.revision === revision) {
        client.route = undefined;
        client.keys = undefined;
        client.recovery.clear();
      }
      throw error;
    }
  }
  function forgetDirect(endpoint) {
    const client = directClients.get(endpoint.href);
    if (!client)
      return;
    client.revision++;
    client.recovery.clear();
    client.link.reset("The selected KeeWebX App changed.");
    client.route = client.keys = client.attempt = undefined;
  }
  function watchApprovedRoute(endpoint, onChange) {
    const client = directClient(endpoint);
    return watchManagerStorage([routeKey(endpoint)], () => {
      client.revision++;
      onChange();
    });
  }
  function directCredentials(endpoint) {
    return directClient(endpoint).keys;
  }
  function openDirect(endpoint, force = false, retryDirect = false) {
    const client = directClient(endpoint);
    if (client.route?.messagePort !== 1 || !client.keys)
      return false;
    client.attempt = client.recovery.begin(client.route, location.href, retryDirect);
    if (client.attempt.mailbox) {
      client.link.reset("Starting a new local connection.");
      transportEvent({ event: "mailbox-preferred" });
      return true;
    }
    client.link.open(force);
    return true;
  }

  class NativeHost {
    endpoint;
    onError;
    diagnostic;
    host = uuid();
    owner = uuid();
    ownerReady;
    authorization = 0;
    publishedAuthorization;
    channel;
    mailbox;
    keys;
    live = false;
    locked = false;
    direct;
    leaseKey;
    consumed = new Map;
    session;
    constructor(endpoint, onError = () => {}, diagnostic = () => {}) {
      this.endpoint = endpoint;
      this.onError = onError;
      this.diagnostic = diagnostic;
      this.leaseKey = `${MARK}:active:${endpoint.href}`;
      try {
        if (navigator.serviceWorker) {
          this.direct = new AppPortReceiver(endpoint, () => ({ host: this.host, active: this.live && !!this.keys && this.canServe() }), (value, reply, origin, id) => this.receive(value, reply, { origin, id }), (id) => {
            if (this.session?.port === id) {
              this.session.bridge.dispose();
              this.session = undefined;
            }
          }, this.diagnostic, () => this.live && !!this.keys && this.canServe() && this.selectedDirect(), (value) => {
            if (!this.keys)
              throw new Error("Connect is inactive.");
            return signPortReady(value, this.keys.secretKey);
          });
          addEventListener("storage", (event) => {
            if (event.key === this.leaseKey && !this.selectedDirect()) {
              this.direct?.clear();
              this.session?.bridge.dispose();
              this.session = undefined;
            }
          });
        } else
          this.diagnostic("Direct receiver unavailable: ServiceWorker API missing");
      } catch (error) {
        this.diagnostic("Direct receiver startup failed: " + (error instanceof Error ? error.name : "Error"));
      }
      watchManagerGrant(routeKey(endpoint), () => ({ host: this.host, revision: this.publishedAuthorization }), () => {
        if (this.selectedDirect())
          localStorage.removeItem(this.leaseKey);
        this.direct?.clear();
        this.session?.bridge.dispose();
        this.session = undefined;
      });
      const key2 = `${MARK}:owner:${endpoint.href}`;
      this.ownerReady = managerCall(async () => {
        if (!GM.getTab || !GM.saveTab)
          return;
        const saved = await GM.getTab();
        const tab = object(saved) ? saved : {};
        const owner = isId(tab[key2]) ? tab[key2] : this.owner;
        await GM.saveTab({ ...tab, [key2]: owner });
        this.owner = owner;
      }).catch(() => {});
      this.channel = new BroadcastChannel(channelName(endpoint));
      this.channel.onmessage = (event) => {
        if (event.isTrusted && event.origin === location.origin && event.data?.marker === MARK) {
          this.receive(event.data.value).catch((error) => this.onError(error instanceof Error ? error : new Error("Connection settings are unavailable.")));
        }
      };
      this.mailbox = new ConnectMailbox(this.host, (value, reply) => this.receive(value, reply), (error) => {
        if (!this.direct)
          this.onError(error);
      });
    }
    get canReceive() {
      return !!this.direct || firefoxManager() && this.mailbox.available;
    }
    get hasDirectReceiver() {
      return !!this.direct;
    }
    diagnostics() {
      return Object.freeze({
        locked: this.locked || !!this.session?.locked,
        live: this.live && this.canServe(),
        selected: this.canServe() && this.selectedDirect(),
        direct: !!this.direct,
        hasSession: !!this.session,
        authorization: this.authorization,
        runtimeCount: this.direct?.runtimeCount ?? 0,
        ports: this.direct?.portCount ?? 0
      });
    }
    appRole() {
      return typeof document === "undefined" ? undefined : document.documentElement?.dataset?.appInstance;
    }
    canServe() {
      const role = this.appRole();
      return role === undefined || role === "primary";
    }
    selectedDirect() {
      try {
        return localStorage.getItem(this.leaseKey) === this.host;
      } catch {
        return false;
      }
    }
    async selectedForMailbox(keys) {
      const route = await approvedRoute(this.endpoint);
      return route?.host === this.host && route.publicKey === toBase64(keys.publicKey) && route.authorizationRevision === this.publishedAuthorization;
    }
    restorationBlocked() {
      try {
        return localStorage.getItem(this.leaseKey + ":restore-blocked") === "1";
      } catch {
        return false;
      }
    }
    async selected() {
      await this.ownerReady;
      if (!this.canServe() || this.restorationBlocked())
        return false;
      const route = await approvedRoute(this.endpoint);
      return this.canServe() && (!route || route.owner === this.owner || this.appRole() === "primary");
    }
    updateRoute(operation) {
      return managerCall(async () => {
        if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function") {
          throw new Error("This browser needs Web Locks support to change the selected KeeWebX app safely.");
        }
        let acquired = false;
        try {
          const name = `${MARK}:route:${this.endpoint.href}`;
          const run = async () => {
            acquired = true;
            await operation();
          };
          if (firefoxManager())
            await withWorkerLock(name, run);
          else
            await navigator.locks.request(name, { mode: "exclusive" }, run);
        } catch (error) {
          if (!acquired)
            throw new Error("The browser could not lock the KeeWebX app selection. Retry authorization.");
          throw error;
        }
      }, "KeeWebX app selection");
    }
    async authorize(keys, current = () => true, mode = "explicit") {
      const generation = ++this.authorization;
      const valid2 = () => generation === this.authorization && this.canServe() && current();
      await this.ownerReady;
      if (!valid2())
        throw new Error("Authorization was canceled.");
      try {
        await this.updateRoute(async () => {
          if (!valid2())
            throw new Error("Authorization was canceled.");
          if (mode === "restore") {
            if (this.restorationBlocked())
              throw new Error("Connect was disconnected. Authorize this App explicitly to enable it again.");
            const route = await approvedRoute(this.endpoint, true);
            if (!valid2())
              throw new Error("Authorization was canceled.");
            if (route && route.publicKey !== toBase64(keys.publicKey))
              throw new Error("The saved Connect identity changed. Authorize this App explicitly.");
            if (route && route.owner !== this.owner && this.appRole() !== "primary")
              throw new Error("Another KeeWebX tab was selected. Authorize this tab explicitly to replace it.");
          }
          if (typeof localStorage !== "undefined")
            localStorage.removeItem(this.leaseKey);
          await GM.setValue(routeKey(this.endpoint), { host: this.host, owner: this.owner, endpoint: this.endpoint.href, publicKey: toBase64(keys.publicKey), authorizationRevision: generation, mailbox: this.mailbox.available, ...this.direct ? { messagePort: 1, readyProof: 1, ...appReceiptsSupported() ? { wireReceipt: 1 } : {} } : {} });
          if (!valid2()) {
            await GM.deleteValue(routeKey(this.endpoint));
            return;
          }
          try {
            if (this.direct)
              localStorage.setItem(this.leaseKey, this.host);
            if (mode === "explicit" && typeof localStorage !== "undefined")
              localStorage.removeItem(this.leaseKey + ":restore-blocked");
            this.publishedAuthorization = generation;
          } catch (error) {
            await GM.deleteValue(routeKey(this.endpoint));
            throw error;
          }
        });
      } catch (error) {
        if (generation === this.authorization)
          this.authorization++;
        throw error;
      }
      if (!valid2())
        throw new Error("Authorization was canceled.");
      this.keys = keys;
      this.locked = false;
      this.live = true;
      this.mailbox.start(!this.direct, !!this.direct);
    }
    resume() {
      if (this.keys && this.canServe()) {
        this.live = true;
        this.mailbox.start(!this.direct, !!this.direct);
      }
    }
    unlock() {
      if (!this.canServe() || !this.direct || !this.live || !this.keys || !this.selectedDirect())
        return false;
      if (this.locked || this.session?.locked) {
        this.session?.bridge.dispose();
        this.session = undefined;
      }
      this.locked = false;
      return true;
    }
    lock() {
      this.locked = true;
      this.session?.bridge.dispose();
      this.session = undefined;
    }
    pause() {
      this.authorization++;
      this.live = false;
      this.mailbox.stop();
      this.direct?.clear();
      this.session?.bridge.dispose();
      this.session = undefined;
    }
    async revoke(explicit = true) {
      this.pause();
      this.keys = undefined;
      if (explicit)
        try {
          localStorage.setItem(this.leaseKey + ":restore-blocked", "1");
        } catch {}
      await this.updateRoute(async () => {
        let route;
        try {
          route = await managerCall(() => GM.getValue(routeKey(this.endpoint)), "Revocation ownership check", 1000);
        } catch {
          if (this.selectedDirect())
            localStorage.removeItem(this.leaseKey);
          return;
        }
        if (route?.host === this.host)
          await GM.deleteValue(routeKey(this.endpoint));
        if (this.selectedDirect())
          localStorage.removeItem(this.leaseKey);
      });
    }
    async receive(value, reply = (value2) => this.channel.postMessage({ marker: MARK, value: value2 }), direct) {
      const authorization = this.authorization;
      const keys = this.keys;
      const traceId = object(value) && object(value.packet) && isId(value.packet.id) ? value.packet.id : undefined;
      const reject = (detail) => {
        transportEvent({ event: "rpc-rejected", portId: direct?.id, traceId, detail });
      };
      if (!this.canServe()) {
        reject("not-selected");
        return;
      }
      if (!this.live) {
        reject("inactive");
        return;
      }
      if (!keys) {
        reject("missing-key");
        return;
      }
      if (!verified(value, keys.publicKey)) {
        reject("bad-signature");
        return;
      }
      const p = value.packet;
      if (p.type !== "request") {
        reject("wrong-shape");
        return;
      }
      if (p.host !== this.host) {
        reject("wrong-host");
        return;
      }
      if (p.endpoint !== this.endpoint.href) {
        reject("wrong-address");
        return;
      }
      if (!valid(p)) {
        reject(p.deadline <= Date.now() ? "expired" : "wrong-shape");
        return;
      }
      if (direct && p.origin !== direct.origin) {
        reject("wrong-origin");
        return;
      }
      if (direct)
        transportEvent({ event: "rpc-received", traceId: p.id, portId: direct.id });
      for (const [id, until] of this.consumed)
        if (until <= Date.now())
          this.consumed.delete(id);
      if (direct && p.operation === "hello")
        this.diagnostic("Signed hello received; checking selected App grant");
      const selected = direct ? this.selectedDirect() : await this.selectedForMailbox(keys);
      if (!this.canServe() || !selected || authorization !== this.authorization || !this.live || this.keys !== keys || Date.now() >= p.deadline) {
        if (direct)
          transportEvent({
            event: "rpc-rejected",
            traceId: p.id,
            portId: direct.id,
            detail: !selected ? "not-selected" : Date.now() >= p.deadline ? "expired" : "wrong-generation"
          });
        if (direct && p.operation === "hello")
          this.diagnostic(`Hello rejected: selected=${selected}; current=${authorization === this.authorization && this.live && this.keys === keys}; expired=${Date.now() >= p.deadline}`);
        return;
      }
      if (this.consumed.has(p.id)) {
        const session = this.session;
        if (direct && p.operation === "hello" && !this.locked && session && !session.locked && session.port === direct.id && session.expiresAt > Date.now() && session.hello?.authorization === authorization && session.hello.keys === keys && session.hello.request === JSON.stringify(canonical(p))) {
          try {
            await reply(session.hello.reply);
            transportEvent({ event: "rpc-sent", traceId: p.id, portId: direct.id });
            this.diagnostic("Cached signed hello reply posted");
          } catch (reason) {
            this.diagnostic("Hello reply failed: " + (reason instanceof Error ? reason.name : "Error"));
            this.onError(reason instanceof Error ? reason : new Error("The connection page is unavailable."));
          }
        } else if (direct && p.operation === "wire" && !this.locked && session && !session.locked && !session.busy && !session.replay && session.port === direct.id && session.scope === p.scope && session.document === p.document && session.origin === p.origin && session.expiresAt > Date.now()) {
          if (session.wire.read(this.receiptBinding(p, direct.id, authorization, keys))) {
            const replay = Promise.resolve().then(() => session.bridge.replay(p.body, Math.min(p.deadline, session.expiresAt)));
            session.replay = replay;
            try {
              const body2 = await replay;
              if (this.canServe() && this.session === session && !session.locked && !this.locked && this.live && authorization === this.authorization && this.keys === keys && this.selectedDirect() && Date.now() < p.deadline) {
                await reply(signed({ ...p, type: "reply", body: body2 }, keys));
                transportEvent({ event: "rpc-sent", traceId: p.id, portId: direct.id });
                this.diagnostic("Revalidated encrypted protocol receipt posted");
              }
            } catch (error2) {
              if (this.canServe() && this.session === session && authorization === this.authorization && this.live && this.keys === keys && this.selectedDirect() && Date.now() < p.deadline) {
                await reply(signed({ ...p, type: "reply", body: undefined, error: error2 instanceof Error ? error2.message : "The App receipt could not be checked. Find accounts again." }, keys));
              }
            } finally {
              if (session.replay === replay)
                session.replay = undefined;
            }
          }
        }
        return;
      }
      if (this.consumed.size >= 1024)
        return;
      this.consumed.set(p.id, p.deadline);
      let body, error;
      try {
        if (this.locked)
          throw new Error("KeeWebX is locked. Unlock that app tab, then retry.");
        let session = this.session;
        if (p.operation === "hello") {
          if (session?.busy || session?.replay)
            throw new Error("Another website request is finishing. Retry.");
          session?.bridge.dispose();
          session = { document: p.document, origin: p.origin, scope: uuid(), expiresAt: Date.now() + SESSION_TTL, bridge: new AppBridge(location.origin, p.origin), locked: false, busy: false, port: direct?.id, wire: new ReplyReceipt };
          const current = session;
          session.bridge.onLocked = () => {
            current.locked = true;
            current.hello = undefined;
            current.wire.clear();
          };
          this.session = session;
          body = { scope: session.scope, appBoot: this.host, expiresAt: session.expiresAt };
        } else {
          if (!session || session.document !== p.document || session.origin !== p.origin || session.scope !== p.scope || session.port !== direct?.id || session.expiresAt <= Date.now())
            throw new Error("The website session changed. Find accounts again.");
          if (p.operation === "release") {
            session.bridge.dispose();
            this.session = undefined;
            return;
          }
          if (p.operation === "probe" || p.operation === "focus")
            body = { visibility: document.visibilityState, appBoot: this.host };
          else {
            if (session.locked)
              throw new Error("KeeWebX is locked. Unlock that app tab, then retry.");
            if (session.busy)
              throw new Error("A request is already running. Retry.");
            session.busy = true;
            this.diagnostic("Encrypted protocol request received");
            try {
              if (session.replay) {
                await session.replay.catch(() => {});
                if (this.session !== session || !this.canServe() || authorization !== this.authorization || !this.live || this.keys !== keys || !this.selectedDirect() || Date.now() >= p.deadline)
                  return;
                if (this.locked || session.locked)
                  throw new Error("KeeWebX is locked. Unlock that app tab, then retry.");
                if (session.expiresAt <= Date.now())
                  throw new Error("The website session changed. Find accounts again.");
              }
              body = await session.bridge.request(p.body, Math.min(p.deadline, session.expiresAt));
            } finally {
              session.busy = false;
            }
          }
          if (this.session !== session)
            return;
        }
      } catch (reason) {
        error = reason instanceof Error ? reason.message : "KeeWebX could not complete the request.";
      }
      if (!direct) {
        const session = this.session;
        if (!await this.selectedForMailbox(keys) || session !== this.session)
          return;
        if (!error && (this.locked || session?.locked))
          return;
      }
      if (this.canServe() && authorization === this.authorization && this.live && this.keys === keys && (!direct || this.selectedDirect()) && Date.now() < p.deadline) {
        try {
          const response = signed({ ...p, type: "reply", body, error }, keys);
          if (direct && p.operation === "hello" && !error && this.session?.port === direct.id) {
            this.session.hello = { request: JSON.stringify(canonical(p)), reply: response, authorization, keys };
          }
          if (direct && p.operation === "wire" && this.session?.port === direct.id && this.session.scope === p.scope) {
            this.session.wire.remember(this.receiptBinding(p, direct.id, authorization, keys), true);
          }
          await reply(response);
          if (direct)
            transportEvent({ event: "rpc-sent", traceId: p.id, portId: direct.id });
          if (direct && p.operation === "wire")
            this.diagnostic(error ? "Encrypted protocol error reply posted" : "Encrypted protocol reply posted");
          if (direct && p.operation === "hello")
            this.diagnostic(error ? "Signed hello error reply posted" : "Signed hello reply posted");
        } catch (reason) {
          if (direct && p.operation === "hello")
            this.diagnostic("Hello reply failed: " + (reason instanceof Error ? reason.name : "Error"));
          this.onError(reason instanceof Error ? reason : new Error("The connection page is unavailable."));
        }
      } else if (direct && p.operation === "hello") {
        this.diagnostic("Hello reply suppressed: grant changed or request expired");
      }
    }
    receiptBinding(request, port, authorization, keys) {
      return { request: JSON.stringify(canonical(request)), port, authorization, key: keys, deadline: request.deadline };
    }
  }
  var peers = new Map;
  var client;
  async function connectorTabId() {
    const key2 = `${MARK}:client-tab`;
    return managerCall(async () => {
      if (!GM.getTab || !GM.saveTab)
        throw new Error("This script manager must support GM.getTab and GM.saveTab.");
      const saved = await GM.getTab(), tab = object(saved) ? saved : {};
      const id = isId(tab[key2]) ? tab[key2] : uuid();
      await GM.saveTab({ ...tab, [key2]: id });
      return id;
    });
  }
  function registerConnector(endpoint, id, recovered) {
    client = { endpoint, id, recovered };
  }
  var connectorName = (endpoint, id) => `${MARK}:${endpoint.href}:${id}`;
  var cancelWebsiteReturn;
  addEventListener("message", (event) => {
    if (!event.isTrusted || !event.source || fromThisWindow(event))
      return;
    const peer = event.source;
    if (client && event.origin === client.endpoint.origin && event.data?.marker === SETUP_MARK && event.data.kind === "ready" && event.data.routingId === client.id && event.data.endpoint === client.endpoint.href) {
      peers.set(peer, { origin: event.origin, routingId: client.id });
      client.recovered(peer);
    }
    const binding = peers.get(peer);
    if (!binding || binding.origin !== event.origin || event.data?.routingId !== binding.routingId)
      return;
    if (client && event.data?.marker === MARK && event.data.kind === "return-to-website" && event.origin === client.endpoint.origin && binding.routingId === client.id && event.data.endpoint === client.endpoint.href && event.data.websiteOrigin === location.origin && isId(event.data.nonce)) {
      cancelWebsiteReturn?.();
      const nonce = event.data.nonce, websiteOrigin = location.origin, endpoint = client.endpoint.href;
      const deadline = Date.now() + 1800;
      let timer;
      let stableTimer, focusedAt;
      const resetFocus = () => {
        clearTimeout(stableTimer);
        stableTimer = undefined;
        focusedAt = undefined;
      };
      const stop = () => {
        clearTimeout(timer);
        resetFocus();
        removeEventListener("focus", check);
        removeEventListener("blur", resetFocus);
        removeEventListener("visibilitychange", check);
        removeEventListener("pagehide", stop);
        if (cancelWebsiteReturn === stop)
          cancelWebsiteReturn = undefined;
      };
      const check = () => {
        if (Date.now() >= deadline || peers.get(peer) !== binding || location.origin !== websiteOrigin || !client || client.id !== binding.routingId || client.endpoint.href !== endpoint || peer.closed) {
          stop();
          return;
        }
        if (document.visibilityState !== "visible" || !document.hasFocus()) {
          resetFocus();
          return;
        }
        if (focusedAt === undefined) {
          focusedAt = Date.now();
          stableTimer = setTimeout(check, 200);
          return;
        }
        if (Date.now() - focusedAt < 200)
          return;
        stop();
        peer.postMessage({
          marker: MARK,
          kind: "website-focused",
          routingId: binding.routingId,
          endpoint,
          websiteOrigin,
          nonce,
          visible: true,
          focused: true
        }, binding.origin);
      };
      cancelWebsiteReturn = stop;
      addEventListener("focus", check);
      addEventListener("blur", resetFocus);
      addEventListener("visibilitychange", check);
      addEventListener("pagehide", stop);
      timer = setTimeout(stop, 1800);
      check();
    }
    if (event.data?.marker === SETUP_MARK && event.data.kind === "ready" && typeof event.data.nonce === "string") {
      peer.postMessage({ marker: SETUP_MARK, kind: "site", nonce: event.data.nonce, routingId: binding.routingId, endpoint: event.data.endpoint }, event.origin);
    }
  });
  function openConnector(endpoint, id, existing) {
    let peer = existing;
    if (!peer || peer.closed) {
      const url = new URL("connect.html", endpoint);
      url.searchParams.set("kwx-native", "1");
      url.searchParams.set("kwx-client", id);
      peer = window.open("", connectorName(endpoint, id)) || undefined;
      if (!peer)
        throw new Error("Allow this connection page to open, then retry.");
      try {
        if (peer.location.href === "about:blank")
          peer.location.href = url.href;
      } catch {}
    }
    peers.set(peer, { origin: endpoint.origin, routingId: id });
    try {
      peer.postMessage({ marker: SETUP_MARK, kind: "reconnect", routingId: id, endpoint: endpoint.href }, endpoint.origin);
    } catch {}
    try {
      peer.focus();
    } catch {}
    return peer;
  }

  class NativeRpc {
    endpoint;
    peer;
    progress;
    setupTimeout;
    document = uuid();
    href = location.href;
    route;
    keys;
    window;
    live = true;
    scope;
    expiresAt = 0;
    direct;
    directGeneration;
    authenticated = false;
    recoveryAttempt;
    mailboxReplyAt = 0;
    unsubscribeDirect;
    cancelSetup;
    pending = new Map;
    constructor(endpoint, peer, progress = () => {}, setupTimeout = 2000) {
      this.endpoint = endpoint;
      this.peer = peer;
      this.progress = progress;
      this.setupTimeout = setupTimeout;
      addEventListener("message", this.receive);
    }
    assertCurrent() {
      if (!this.live || location.href !== this.href || this.window?.closed)
        throw new Error("The website or connection page changed. Connect again.");
      if (this.direct && this.directGeneration !== undefined)
        this.direct.assert(this.directGeneration);
      if (this.scope && Date.now() >= this.expiresAt)
        throw new Error("The account list expired. Find accounts again.");
    }
    async assertSelected() {
      this.assertCurrent();
      const current = await approvedRoute(this.endpoint);
      this.assertCurrent();
      if (!this.route || !current || !sameRecoveryRoute(current, this.route))
        throw new Error("The selected app changed. Find accounts again.");
    }
    async connect(deadline = Date.now() + 35000, onAppVisit, options = {}) {
      try {
        await this.connectAttempt(deadline, onAppVisit, options);
      } catch (error) {
        this.resetUnauthenticatedDirect("The connection attempt failed.");
        throw this.connectionError(error);
      }
    }
    async connectAttempt(deadline, onAppVisit, { waitForWebsite }) {
      if (!Number.isFinite(deadline) || deadline <= Date.now())
        throw new RequestDeadlineError("The connection attempt expired. Try again.");
      this.window = this.peer();
      if (this.window?.closed)
        this.window = undefined;
      this.assertCurrent();
      this.progress("Checking saved authorization");
      const prepared = directClient(this.endpoint);
      this.recoveryAttempt = prepared.attempt;
      let useMailbox = false;
      if (prepared.route?.messagePort === 1 && prepared.keys) {
        this.route = prepared.route;
        this.keys = prepared.keys;
        this.window = undefined;
        useMailbox = this.recoveryAttempt?.mailbox === true && prepared.recovery.current(this.recoveryAttempt);
        if (!useMailbox) {
          this.direct = prepared.link;
          this.unsubscribeDirect = this.direct.subscribe(this.accept, (reason) => {
            for (const item of this.pending.values()) {
              clearTimeout(item.timer);
              item.stop?.();
              item.reject(new Error(reason));
            }
            this.pending.clear();
          });
          this.progress("Connecting directly to the original KeeWebX App");
          this.directGeneration = this.direct.generation;
          try {
            await this.direct.connect();
          } catch (error) {
            if (!(error instanceof AppSetupTimeoutError) || !this.route.mailbox || Date.now() >= deadline)
              throw error;
            this.leaveDirect();
            useMailbox = true;
          }
        }
        this.assertCurrent();
      } else {
        this.keys = await managerCall(() => identity());
        this.route = await approvedRoute(this.endpoint);
        this.assertCurrent();
      }
      if (!this.direct && !useMailbox && this.route?.messagePort === 1)
        throw new Error("Connection settings are loading. Tap Find accounts or Test connection again to connect directly.");
      if (!this.route || !this.keys || this.route.publicKey !== toBase64(this.keys.publicKey))
        throw new Error("In your saved KeeWebX tab, unlock a vault and tap the floating KeeWebX icon → Authorize Connect. Then retry here.");
      const route = this.route;
      const waitOnPreferredMailbox = waitForWebsite && isIOSUserscripts() && this.recoveryAttempt?.mailbox;
      const allowAppVisit = onAppVisit && (!this.recoveryAttempt?.mailbox || waitOnPreferredMailbox) ? onAppVisit : undefined;
      const startMailbox = async () => {
        if (allowAppVisit)
          deadline = allowAppVisit(APP_VISIT_BUDGET_MS);
        await this.checkMailbox(route);
      };
      if (useMailbox)
        await startMailbox();
      if (!this.direct && this.window)
        try {
          this.progress("Connecting the website window");
          await new Promise((resolve, reject) => {
            const finish = (error) => {
              clearTimeout(timer);
              removeEventListener("message", receive);
              this.cancelSetup = undefined;
              if (error)
                reject(error);
              else
                resolve();
            };
            const receive = (event) => {
              if (event.isTrusted && event.source === this.window && event.origin === this.endpoint.origin && event.data?.marker === MARK && event.data.kind === "ready" && event.data.routingId === peers.get(this.window)?.routingId && event.data.endpoint === this.endpoint.href)
                finish();
            };
            const timer = setTimeout(() => finish(new Error("The connection page did not respond.")), this.setupTimeout);
            this.cancelSetup = () => finish(new Error("The operation was canceled."));
            addEventListener("message", receive);
            this.window.postMessage({ marker: SETUP_MARK, kind: "reconnect", routingId: peers.get(this.window)?.routingId, endpoint: this.endpoint.href }, this.endpoint.origin);
          });
          this.assertCurrent();
        } catch (error) {
          this.window = undefined;
          this.assertCurrent();
          if (!this.route.mailbox)
            throw error;
        }
      if (!this.direct && !this.window && !this.route.mailbox)
        throw new Error("Update Connect in your existing KeeWebX app tab, or open its connection page once.");
      if (!useMailbox)
        this.progress("Contacting the selected app");
      const recoverReusedPort = this.route.mailbox && this.direct?.hasVerifiedReply;
      let result;
      const hello = async (timeout = 8000) => {
        const hint = useMailbox && waitOnPreferredMailbox && allowAppVisit ? setTimeout(() => {
          if (this.live)
            this.progress("Waiting for KeeWebX. If needed, visit your existing KeeWebX tab once, then return to this website");
        }, LOCAL_APP_WAIT_HINT_MS) : undefined;
        try {
          return await this.call("hello", undefined, useMailbox && allowAppVisit ? APP_VISIT_BUDGET_MS : timeout, deadline);
        } finally {
          clearTimeout(hint);
        }
      };
      try {
        result = await hello(recoverReusedPort ? REUSED_PORT_HELLO_MS : 8000);
      } catch (error) {
        if (!(error instanceof RequestDeadlineError) || Date.now() >= deadline)
          throw error;
        if (recoverReusedPort) {
          this.leaveDirect(true);
          await startMailbox();
          useMailbox = true;
        } else {
          if (!this.direct?.authenticatedReady)
            throw error;
          this.assertCurrent();
          this.progress("Resuming the existing KeeWebX connection");
        }
        result = await hello();
      }
      if (!object(result) || !isId(result.scope) || result.appBoot !== this.route.host || !Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now() || result.expiresAt > Date.now() + SESSION_TTL + 1000)
        throw new Error("Invalid app handshake.");
      this.scope = result.scope;
      this.expiresAt = result.expiresAt;
      this.direct?.confirm();
      this.rememberRecovery();
      if (waitForWebsite || useMailbox && onAppVisit) {
        if (document.hidden) {
          if (this.direct && onAppVisit)
            deadline = onAppVisit(APP_VISIT_BUDGET_MS);
          this.progress("Return to this website to continue");
        }
        await this.waitForWebsiteReturn(deadline);
      }
    }
    rememberRecovery() {
      if (!this.live || this.direct || this.window || !this.scope || !this.route || !this.mailboxReplyAt)
        return;
      directClient(this.endpoint).recovery.verified(this.recoveryAttempt, this.route, this.href, this.mailboxReplyAt);
    }
    failRecovery() {
      directClient(this.endpoint).recovery.failed(this.recoveryAttempt);
    }
    connectionError(error) {
      this.failRecovery();
      if (this.live && this.href === location.href && this.route && !this.direct && !this.window && this.recoveryAttempt?.mailbox && isIOSUserscripts() && (error instanceof RequestDeadlineError || error instanceof MailboxDeliveryError)) {
        return new Error("The local connection did not reply. Try again to connect directly, or visit your existing KeeWebX tab.");
      }
      return error;
    }
    leaveDirect(reset = false) {
      this.unsubscribeDirect?.();
      this.unsubscribeDirect = undefined;
      if (reset && this.direct && this.direct.generation === this.directGeneration) {
        this.direct.reset("The reused KeeWebX port stopped responding.");
      }
      this.direct = undefined;
      this.directGeneration = undefined;
    }
    async checkMailbox(route) {
      this.assertCurrent();
      transportEvent({ event: "mailbox-start" });
      this.progress(this.recoveryAttempt?.mailbox ? "Connecting to the authorized KeeWebX App" : "Waiting for your original KeeWebX tab. If needed, visit that tab, then return here");
      const selected = await approvedRoute(this.endpoint);
      this.assertCurrent();
      if (!selected?.mailbox || !sameRecoveryRoute(selected, route)) {
        throw new Error("The selected KeeWebX App changed. Find accounts again.");
      }
    }
    async waitForWebsiteReturn(deadline) {
      const timeout = () => new RequestDeadlineError("Return to the website and try Connect again.");
      if (document.hidden)
        await new Promise((resolve, reject) => {
          const finish = (error) => {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", visible);
            this.cancelSetup = undefined;
            if (error)
              reject(error);
            else
              resolve();
          };
          const visible = () => {
            if (!document.hidden)
              finish();
          };
          const timer = setTimeout(() => finish(timeout()), Math.max(0, deadline - Date.now()));
          this.cancelSetup = () => finish(new Error("The operation was canceled."));
          document.addEventListener("visibilitychange", visible);
        });
      this.assertCurrent();
      if (Date.now() >= deadline)
        throw timeout();
    }
    receive = (event) => {
      if (!event.isTrusted || event.source !== this.window || event.origin !== this.endpoint.origin || event.data?.marker !== MARK || !object(event.data.value) || !object(event.data.value.packet))
        return;
      this.accept(event.data.value);
    };
    accept = (value) => {
      const traceId = object(value) && object(value.packet) && isId(value.packet.id) ? value.packet.id : undefined;
      const trace = { traceId, portId: this.direct?.connectionId };
      transportEvent({ ...trace, event: "rpc-received" });
      if (!this.keys || !verified(value, this.keys.publicKey)) {
        transportEvent({ ...trace, event: "rpc-rejected", detail: "bad-signature" });
        return;
      }
      const p = value.packet, pending = this.pending.get(p.id);
      if (!pending) {
        transportEvent({ ...trace, event: "rpc-rejected", detail: "no-pending" });
        return;
      }
      const q = pending.packet;
      if (p.type !== "reply" || p.host !== q.host || p.endpoint !== q.endpoint || p.document !== q.document || p.origin !== q.origin || p.operation !== q.operation || p.scope !== q.scope || p.deadline !== q.deadline) {
        transportEvent({ ...trace, event: "rpc-rejected", detail: p.host !== q.host ? "wrong-host" : p.origin !== q.origin ? "wrong-origin" : "wrong-shape" });
        return;
      }
      this.pending.delete(p.id);
      clearTimeout(pending.timer);
      pending.stop?.();
      try {
        this.assertCurrent();
        if (Date.now() >= p.deadline) {
          transportEvent({ ...trace, event: "rpc-rejected", detail: "expired" });
          if (this.direct && this.directGeneration !== undefined)
            this.direct.requestTimedOut(this.directGeneration);
          throw new RequestDeadlineError("The reply expired. Retry.");
        }
        if (this.direct && this.directGeneration !== undefined) {
          this.direct.acknowledge(this.directGeneration);
          this.authenticated = true;
          this.direct.confirm();
        }
        transportEvent({ ...trace, event: "rpc-accepted", pending: this.pending.size });
        if (p.error)
          throw new Error(p.error);
        if (!this.direct && !this.window) {
          this.mailboxReplyAt = Date.now();
          this.rememberRecovery();
        }
        pending.resolve(p.body);
      } catch (error) {
        pending.reject(error instanceof Error ? error : new Error("Invalid reply."));
      }
    };
    async call(operation, body, timeout = 15000, deadline = Infinity) {
      try {
        return await this.request(operation, body, timeout, deadline);
      } catch (error) {
        throw operation === "hello" ? error : this.connectionError(error);
      }
    }
    async request(operation, body, timeout = 15000, deadline = Infinity) {
      if (!this.direct)
        await this.assertSelected();
      this.assertCurrent();
      if (Date.now() >= deadline)
        throw new RequestDeadlineError("The connection attempt expired. Try again.");
      const route = this.route, keys = this.keys, peer = this.window;
      if (!route || !keys)
        throw new Error("Connect to KeeWebX first.");
      const p = {
        type: "request",
        host: route.host,
        endpoint: this.endpoint.href,
        id: uuid(),
        document: this.document,
        origin: location.origin,
        operation,
        scope: this.scope,
        deadline: Math.min(Date.now() + timeout, this.scope ? this.expiresAt : Infinity, deadline),
        body
      };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const pending = this.pending.get(p.id);
          if (!pending)
            return;
          pending.stop?.();
          this.pending.delete(p.id);
          transportEvent({ event: "rpc-rejected", traceId: p.id, portId: this.direct?.connectionId, detail: "expired" });
          if (this.direct && this.directGeneration !== undefined)
            this.direct.requestTimedOut(this.directGeneration);
          reject(new RequestDeadlineError("The KeeWebX request timed out. Try Find accounts again."));
        }, Math.max(1, p.deadline - Date.now()));
        this.pending.set(p.id, { packet: p, resolve, reject, timer });
        transportEvent({ event: "rpc-sent", traceId: p.id, portId: this.direct?.connectionId, pending: this.pending.size });
        try {
          if (this.direct) {
            const envelope = signed(p, keys), port = this.direct, generation = port.generation;
            if (operation === "hello" || operation === "wire" && route.wireReceipt === 1) {
              const retry = setInterval(() => {
                if (!this.pending.has(p.id) || Date.now() >= p.deadline) {
                  clearInterval(retry);
                  return;
                }
                try {
                  this.assertCurrent();
                  port.assert(generation);
                  port.send(envelope);
                } catch (error) {
                  const pending = this.pending.get(p.id);
                  if (pending) {
                    pending.stop?.();
                    clearTimeout(pending.timer);
                    this.pending.delete(p.id);
                    pending.reject(error instanceof Error ? error : new Error("The website port is unavailable."));
                  }
                }
              }, 750);
              this.pending.get(p.id).stop = () => clearInterval(retry);
            }
            this.direct.send(envelope);
          } else if (peer)
            peer.postMessage({ marker: MARK, value: signed(p, keys) }, this.endpoint.origin);
          else
            this.pending.get(p.id).stop = mailboxRequest(signed(p, keys), this.accept, (error) => {
              this.pending.get(p.id)?.stop?.();
              this.pending.delete(p.id);
              clearTimeout(timer);
              reject(new MailboxDeliveryError(error.message));
            });
        } catch (error) {
          clearTimeout(timer);
          this.pending.get(p.id)?.stop?.();
          this.pending.delete(p.id);
          reject(error);
        }
      });
    }
    resetUnauthenticatedDirect(reason) {
      if (this.direct && !this.authenticated && this.directGeneration === this.direct.generation)
        this.direct.reset(reason);
    }
    dispose() {
      if (!this.live)
        return;
      if (this.pending.size || !this.scope)
        this.failRecovery();
      this.live = false;
      removeEventListener("message", this.receive);
      this.unsubscribeDirect?.();
      this.unsubscribeDirect = undefined;
      this.cancelSetup?.();
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.stop?.();
        item.reject(new Error("The operation was canceled."));
      }
      this.pending.clear();
      if (this.scope && this.route && this.keys) {
        try {
          const p = {
            type: "request",
            host: this.route.host,
            endpoint: this.endpoint.href,
            id: uuid(),
            document: this.document,
            origin: new URL(this.href).origin,
            operation: "release",
            scope: this.scope,
            deadline: Date.now() + 3000
          };
          if (this.direct) {
            this.direct.assert(this.directGeneration);
            this.direct.send(signed(p, this.keys));
          } else if (this.window && !this.window.closed)
            this.window.postMessage({ marker: MARK, value: signed(p, this.keys) }, this.endpoint.origin);
          else if (this.route.mailbox)
            mailboxRelease(signed(p, this.keys));
        } catch {}
      }
      if (this.direct && this.direct.generation === this.directGeneration)
        this.direct.reset("The operation ended.");
      this.direct = undefined;
      this.directGeneration = undefined;
      this.scope = undefined;
      this.expiresAt = 0;
      this.authenticated = false;
      this.keys = undefined;
      this.route = undefined;
      this.window = undefined;
    }
  }
  function startConnector(endpoint) {
    const routingId = new URL(location.href).searchParams.get("kwx-client");
    if (!isId(routingId)) {
      document.querySelector('#connect-helper-loading [role="status"]').textContent = "This connection page is from an older version. Close it and choose Connect to KeeWebX once on your website.";
      return;
    }
    window.name = connectorName(endpoint, routingId);
    document.getElementById("connect-helper-loading")?.remove();
    const panel = document.createElement("main");
    panel.style.cssText = "max-width:420px;margin:12vh auto;padding:24px;font:16px/1.6 system-ui;color:CanvasText;background:Canvas;border-radius:20px";
    const heading = document.createElement("h1");
    heading.textContent = "KeeWebX Connect";
    heading.style.fontSize = "24px";
    const status = document.createElement("p");
    status.textContent = "Connecting to your website…";
    status.setAttribute("role", "status");
    const back = document.createElement("button");
    back.textContent = "Back to website";
    back.disabled = true;
    back.style.cssText = "font:inherit;padding:12px 20px;border:0;border-radius:12px;background:#1769e0;color:white";
    const app = document.createElement("a");
    app.textContent = "Open a new KeeWebX tab";
    app.href = endpoint.href;
    app.target = "_blank";
    app.rel = "noopener noreferrer";
    app.style.marginLeft = "16px";
    app.hidden = true;
    const note = document.createElement("p");
    note.textContent = "This connection page restores the link to the KeeWebX tab you already authorized. It does not open another vault. If that app does not reply, visit its existing tab, unlock if needed, and return.";
    note.style.fontSize = "13px";
    const returnStatus = document.createElement("p");
    returnStatus.hidden = true;
    returnStatus.setAttribute("aria-live", "polite");
    returnStatus.setAttribute("data-role", "website-return-status");
    panel.append(heading, status, back, app, note, returnStatus);
    document.body.append(panel);
    approvedRoute(endpoint, true).then((selected) => {
      if (!selected && window.opener) {
        app.hidden = false;
        note.textContent = "No app is authorized. Authorize Connect in an existing KeeWebX tab first. Open a new tab only if you do not already have one.";
      }
    }).catch(() => {
      note.textContent = "Connection settings could not be read. Return to your existing KeeWebX tab and retry; do not open another vault.";
    });
    if (!window.opener) {
      status.textContent = "This website did not keep a window link. Return to it and choose Find accounts; the authorized app can be used without this page.";
      note.textContent = "You can close this optional connection page.";
      app.hidden = true;
      back.disabled = false;
      back.textContent = "Close connection page";
      back.onclick = (event) => {
        if (event.isTrusted)
          window.close();
      };
      return;
    }
    const channel = new BroadcastChannel(channelName(endpoint));
    let peer, origin, active = true;
    let returning;
    const stopReturn = () => {
      clearTimeout(returning?.timer);
      returning = undefined;
      back.textContent = "Back to website";
    };
    const finishReturn = (focused) => {
      stopReturn();
      back.disabled = false;
      returnStatus.hidden = false;
      returnStatus.textContent = focused ? "Your website is visible and focused. Keep this connection page open while using Connect." : "The website has not confirmed focus. Use Safari’s tabs button to switch to your existing website. Keep this connection page open so Connect stays linked.";
    };
    const pending = new Map;
    const link = new SiteLink(window.opener, (window2, site) => {
      if (peer !== window2 || origin !== site) {
        pending.clear();
        if (returning)
          finishReturn(false);
      }
      peer = window2;
      origin = site;
      back.disabled = false;
      status.textContent = `Connection page ready for ${site}. Checking your existing KeeWebX tab…`;
      peer.postMessage({ marker: MARK, kind: "ready", routingId, endpoint: endpoint.href }, site);
    }, (expired) => {
      if (!peer || expired)
        status.textContent = "Return to your website and choose Reconnect to existing tab if needed.";
    }, { followOpener: true, routingId, endpoint: endpoint.href });
    back.onclick = (event) => {
      if (!event.isTrusted || !active)
        return;
      stopReturn();
      if (!peer || peer.closed || !origin) {
        finishReturn(false);
        return;
      }
      const attempt = { peer, origin, nonce: uuid(), deadline: Date.now() + 2000, timer: undefined };
      returning = attempt;
      back.disabled = true;
      back.textContent = "Checking website…";
      returnStatus.hidden = false;
      returnStatus.textContent = "Switching to your existing website and checking that it is visible and focused…";
      attempt.timer = setTimeout(() => {
        if (returning === attempt)
          finishReturn(false);
      }, 2000);
      try {
        peer.focus();
        peer.postMessage({
          marker: MARK,
          kind: "return-to-website",
          routingId,
          endpoint: endpoint.href,
          websiteOrigin: origin,
          nonce: attempt.nonce
        }, origin);
      } catch {
        finishReturn(false);
      }
    };
    addEventListener("message", (event) => {
      if (!active || !event.isTrusted || event.source !== peer || event.origin !== origin || event.data?.marker !== MARK)
        return;
      if (event.data.kind === "website-focused") {
        if (returning && event.source === returning.peer && event.origin === returning.origin && !returning.peer.closed && Date.now() < returning.deadline && event.data.nonce === returning.nonce && event.data.routingId === routingId && event.data.endpoint === endpoint.href && event.data.websiteOrigin === origin && event.data.visible === true && event.data.focused === true)
          finishReturn(true);
        return;
      }
      if (!object(event.data.value?.packet))
        return;
      const p = event.data.value.packet;
      if (p.type !== "request" || p.origin !== event.origin || p.endpoint !== endpoint.href || !valid(p))
        return;
      for (const [id, request] of pending)
        if (request.deadline <= Date.now())
          pending.delete(id);
      if (pending.size >= 32)
        return;
      if (p.operation !== "release")
        pending.set(p.id, p);
      channel.postMessage({ marker: MARK, value: event.data.value });
    });
    channel.onmessage = (event) => {
      (async () => {
        if (!active || !event.isTrusted || event.origin !== location.origin || event.data?.marker !== MARK || !object(event.data.value?.packet))
          return;
        const p = event.data.value.packet, q = pending.get(p.id);
        if (!q || p.type !== "reply" || !peer || peer.closed || p.origin !== origin || p.document !== q.document || p.host !== q.host || p.endpoint !== q.endpoint || p.scope !== q.scope || p.operation !== q.operation || p.deadline !== q.deadline || Date.now() >= p.deadline)
          return;
        const destination = peer, site = origin;
        const selected = await approvedRoute(endpoint, true);
        if (!selected || selected.host !== p.host || !verified(event.data.value, fromBase64(selected.publicKey)) || !active || peer !== destination || origin !== site || pending.get(p.id) !== q || Date.now() >= p.deadline)
          return;
        if (["hello", "probe"].includes(p.operation)) {
          app.hidden = true;
          if (p.error)
            status.textContent = "Your existing KeeWebX tab replied but is not ready. Visit that tab, unlock if needed, then return to the website.";
          else if (p.body?.appBoot === selected.host)
            status.textContent = "Connected to your existing KeeWebX tab. Return to the website to find accounts.";
        }
        pending.delete(p.id);
        destination.postMessage({ marker: MARK, value: event.data.value }, site);
      })().catch(() => {
        status.textContent = "Could not verify the existing app connection. Return to your existing KeeWebX tab, then retry.";
      });
    };
    const resume = () => {
      active = true;
      link.restart();
    };
    addEventListener("pagehide", () => {
      active = false;
      link.pause();
      pending.clear();
      if (returning)
        finishReturn(false);
    });
    addEventListener("pageshow", (event) => {
      if (event.persisted)
        resume();
    });
    addEventListener("visibilitychange", () => {
      if (active && !document.hidden)
        link.restart();
    });
    resume();
  }

  // core/ui-kit/src/connect/app-server.ts
  var CONNECT_SETTINGS_ID = "keewebx-connect-userscript-settings";
  var OFFICIAL_ORIGIN = "https://keewebx.app";
  var BETA_ORIGIN = "https://beta.keewebx.app";

  // extensions/connect/client/userscript/src/settings.ts
  var DEFAULT_ENDPOINT = OFFICIAL_ORIGIN + "/app";
  var KEY2 = "keewebx-userscript-connect-settings-v1";
  function endpoint(value) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password)
      throw new Error("Enter a valid HTTPS address for KeeWebX.");
    url.hash = "";
    return url;
  }
  function resolveAppEndpoint(page, saved) {
    if (page.protocol !== "https:" || page.username || page.password)
      return;
    const path = page.pathname.replace(/\/$/, "");
    const appPath = path === "/app" || page.pathname === "/next.html" || page.pathname === "/index.html";
    if (page.origin === saved.origin && (path === saved.pathname.replace(/\/$/, "") || saved.pathname === "/app" && appPath))
      return saved;
    if (appPath && (page.origin === OFFICIAL_ORIGIN || page.origin === BETA_ORIGIN)) {
      return new URL("/app", page.origin);
    }
  }
  function watchEndpoint(changed) {
    return watchManagerStorage([KEY2], changed);
  }
  async function loadEndpoint() {
    const stored = await GM.getValue(KEY2);
    return endpoint(typeof stored?.endpoint === "string" ? stored.endpoint : DEFAULT_ENDPOINT);
  }
  async function saveEndpoint(value) {
    const url = endpoint(value);
    await GM.setValue(KEY2, { endpoint: url.href });
    return url;
  }

  // extensions/connect/client/userscript/src/app-authorization.ts
  var message = (error) => error instanceof Error ? error.message : String(error);
  function startAppAuthorization(ui, endpoint2, selected, runtime) {
    const host = new NativeHost(endpoint2, (error) => ui.state("Error" /* Error */, message(error)));
    const bridge = new AppBridge;
    let generation = 0, authorizing = false, authorizationExplicit = false, attempted = false, revoked = false, authorized = false, restoreRequested = false;
    let appUnlocked;
    ui.connectionSnapshot = () => {
      const receiver = host.diagnostics();
      return {
        ...receiver,
        locked: appUnlocked === undefined ? receiver.locked : !appUnlocked,
        authorized,
        authorizing,
        ...authorizing && { stage: authorizationExplicit ? "authorize" : "restore" }
      };
    };
    let resumePending = false, selectionRevision = 0;
    const inactive = () => ui.state("ReadyToConnect" /* ReadyToConnect */, "Authorize Connect to use this app server for website logins.");
    if (!selected)
      inactive();
    const authorize = async (explicit) => {
      if (authorizing && (!explicit || authorizationExplicit))
        return;
      const epoch = ++generation;
      if (authorizing)
        bridge.reset();
      authorizing = true;
      authorizationExplicit = explicit;
      if (explicit) {
        ++selectionRevision;
        restoreRequested = false;
        ui.action("authorize", { disabled: true });
        ui.state("Connecting" /* Connecting */, "Connecting to this KeeWebX tab…");
      } else {
        ui.state("Connecting" /* Connecting */, "Checking saved authorization…");
      }
      const guard = () => {
        if (epoch !== generation)
          throw new Error("Authorization was canceled.");
      };
      try {
        if (!host.canReceive)
          throw new Error("The direct receiver could not start. Reload your existing App tab, then retry.");
        const keys = await managerCall(() => identity(explicit));
        guard();
        if (!explicit && !await host.selected())
          return;
        guard();
        const protocol = new ConnectProtocol({ request: (request) => {
          guard();
          const permission = explicit && request.action === "kwx-get-entries";
          return bridge.request(request, Date.now() + (permission ? 65000 : 8000));
        } }, runtime);
        await protocol.ping();
        guard();
        if (explicit)
          ui.state("Connecting" /* Connecting */, "Verifying Connect permissions…");
        await protocol.changePublicKeys();
        await protocol.pair(keys);
        guard();
        let features = await protocol.features();
        guard();
        if (features.locked) {
          if (explicit)
            throw new Error("Unlock this database, then authorize Connect once.");
          return;
        }
        if (explicit && !features.canList) {
          ui.state("Connecting" /* Connecting */, "Approve account listing in the KeeWebX dialog. This authorization works for all websites.");
          const list = await protocol.getEntries(undefined, undefined);
          guard();
          if (list.locked)
            throw new Error("Unlock this database before authorizing Connect.");
          features = await protocol.features();
          guard();
        }
        if (!features.paired || !features.canList) {
          if (explicit)
            throw new Error("Allow account listing to enable Connect for all websites.");
          return;
        }
        if (!appReceiptsSupported())
          throw new Error("Save database changes and reload KeeWebX to update its Connect receiver.");
        if (explicit)
          ui.state("Connecting" /* Connecting */, "Saving authorization for this tab…");
        const saved = await managerCall(loadEndpoint);
        guard();
        if (!explicit && saved.href !== endpoint2.href)
          return;
        await host.authorize(keys, () => epoch === generation, explicit ? "explicit" : "restore");
        guard();
        if (explicit && saved.href !== endpoint2.href) {
          try {
            await managerCall(() => saveEndpoint(endpoint2.href));
            guard();
          } catch (error) {
            if (epoch === generation) {
              authorized = false;
              await host.revoke(false).catch(() => {});
            }
            throw error;
          }
        }
        selected = true;
        revoked = false;
        authorized = true;
        attempted = true;
        ui.state("Connected" /* Connected */, "Authorized. All websites can use this tab. Return to your website and select an account.");
        ui.action("authorize", { label: "Use this tab for all websites" });
      } catch (error) {
        if (epoch === generation && explicit)
          ui.state("Error" /* Error */, message(error));
      } finally {
        if (epoch === generation) {
          authorizing = false;
          ui.action("authorize", { disabled: false });
          bridge.reset();
          if (!explicit && !authorized)
            ui.state("ReadyToConnect" /* ReadyToConnect */, "Choose Authorize Connect in this tab to allow website logins.");
          const retry = !explicit && restoreRequested && !authorized && !revoked;
          restoreRequested = false;
          if (retry)
            queueMicrotask(retryRestore);
        }
      }
    };
    ui.on("authorize", (event) => {
      if (event.isTrusted)
        authorize(true);
    });
    ui.on("revoke", (event) => {
      if (!event.isTrusted)
        return;
      revoked = true;
      authorized = false;
      restoreRequested = false;
      resumePending = false;
      generation++;
      authorizing = false;
      bridge.reset();
      ui.action("authorize", { disabled: false, label: "Authorize Connect" });
      const epoch = generation;
      host.revoke().then(() => {
        if (epoch === generation)
          ui.state("ReadyToConnect" /* ReadyToConnect */, "Disconnected. Authorize this tab once to enable all websites again.");
      }, (error) => {
        if (epoch === generation)
          ui.state("Error" /* Error */, `Disconnected in this tab. ${message(error)}`);
      });
    });
    ui.onClose = () => {
      if (!authorizing || !authorizationExplicit)
        return;
      const resumeAuthorized = authorized;
      generation++;
      authorizing = false;
      authorized = false;
      attempted = true;
      restoreRequested = false;
      host.pause();
      bridge.reset();
      ui.action("authorize", { disabled: false });
      ui.state("ReadyToConnect" /* ReadyToConnect */, "Connection setup canceled.");
      if (resumeAuthorized)
        queueMicrotask(retryRestore);
    };
    const restored = () => {
      if (resumePending) {
        const role = document.documentElement.dataset.appInstance;
        if (role !== undefined && role !== "primary")
          return;
        resumePending = false;
        if (selected && !revoked)
          host.resume();
        attempted = false;
      }
      const unlocked = appUnlocked ?? !!document.querySelector(".vault");
      if (!unlocked) {
        host.lock();
        if (authorizing) {
          generation++;
          authorizing = false;
          bridge.reset();
          ui.action("authorize", { disabled: false });
        }
        if (!revoked && (authorized || attempted || appUnlocked === false))
          ui.state("ReadyToConnect" /* ReadyToConnect */, "KeeWebX is locked. Unlock a vault in this tab to use Connect.");
        attempted = false;
        authorized = false;
        return;
      }
      if (!selected)
        return;
      if (!authorized && !revoked && !authorizing && host.unlock()) {
        authorized = true;
        attempted = true;
        ui.state("Connected" /* Connected */, "Authorized. Connect resumed; existing vault permissions still apply.");
        return;
      }
      if (authorized || attempted || revoked || authorizing)
        return;
      attempted = true;
      authorize(false);
    };
    watchAppLockState((unlocked) => {
      appUnlocked = unlocked;
      restored();
    });
    new MutationObserver(restored).observe(document.body, { childList: true, subtree: true });
    new MutationObserver(() => {
      if (resumePending)
        restored();
    }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-app-instance"] });
    restored();
    const retryRestore = () => {
      if (document.hidden || authorized || revoked)
        return;
      if (authorizing) {
        restoreRequested = true;
        return;
      }
      attempted = false;
      restored();
    };
    const refreshServer = () => {
      if (document.hidden || authorizing && authorizationExplicit)
        return;
      const revision = ++selectionRevision;
      managerCall(loadEndpoint).then((saved) => {
        if (revision !== selectionRevision)
          return;
        const current = saved.href === endpoint2.href;
        if (selected && !current) {
          generation++;
          authorizing = authorized = attempted = restoreRequested = false;
          bridge.reset();
          host.pause();
          ui.action("authorize", { disabled: false, label: "Authorize Connect" });
          inactive();
        }
        selected = current;
        if (selected)
          retryRestore();
      }).catch(() => {});
    };
    const unwatch = watchEndpoint(refreshServer);
    ui.onOpen = refreshServer;
    ui.onSettingsOpen = refreshServer;
    addEventListener("focus", refreshServer);
    addEventListener("visibilitychange", refreshServer);
    if (new URL(location.href).searchParams.has("kwx-connect"))
      ui.show("config");
    addEventListener("pagehide", (event) => {
      ++selectionRevision;
      if (!event.persisted)
        unwatch();
      resumePending = false;
      generation++;
      authorizing = false;
      bridge.reset();
      ui.action("authorize", { disabled: false });
      if (event.persisted)
        host.pause();
      else
        host.revoke(false).catch(() => {});
    });
    addEventListener("pageshow", (event) => {
      if (event.persisted) {
        resumePending = true;
        restored();
        refreshServer();
      }
    });
  }

  // node_modules/.bun/preact@11.3.0/node_modules/preact/dist/preact.mjs
  var n;
  var t;
  var r;
  var i;
  var f;
  var u;
  var o;
  var e;
  var l;
  var c;
  var a;
  var s;
  var h = Symbol.for("pv");
  var p = {};
  var y = [];
  var v = /^m(i|n|o|s|text|space)$/;
  var w = Array.isArray;
  var d = y.slice;
  var _ = Object.assign;
  function g(n2) {
    n2 && n2.parentNode && n2.remove();
  }
  function k(n2, t2, r2) {
    var i2, f2, u2, o2 = {}, e2 = arguments.length;
    for (u2 in t2)
      u2 == "key" ? i2 = t2[u2] : u2 == "ref" && typeof n2 != "function" ? f2 = t2[u2] : o2[u2] = t2[u2];
    return e2 > 2 && (o2.children = e2 > 3 ? d.call(arguments, 2) : r2), m(n2, o2, i2, f2, null);
  }
  function m(r2, i2, f2, u2, o2) {
    var e2 = { type: r2, props: i2, key: f2, ref: u2, __k: null, __: null, __b: 0, __e: null, __c: null, constructor: h, __v: o2 || ++t, __i: -1, __u: 0 };
    return !o2 && n.vnode && n.vnode(e2), e2;
  }
  function $(n2) {
    return n2.children;
  }
  function x(n2, t2) {
    this.props = n2, this.context = t2, this.__g = 0;
  }
  function S(n2, t2) {
    if (t2 != null) {
      for (var r2;t2 < n2.__k.length; t2++)
        if ((r2 = n2.__k[t2]) && r2.__e)
          return r2.__e;
      if (typeof n2.type != "function" || n2.props.__P)
        return null;
    }
    return n2.__ && S(n2.__, n2.__i + 1);
  }
  function C(t2) {
    (8 & t2.__g || (t2.__g |= 8, i.push(t2), u++)) && f == n.debounceRendering || ((f = n.debounceRendering) || queueMicrotask)(j);
  }
  function j() {
    try {
      for (var t2, r2, e2, l2, c2, a2, s2, p2 = 1;i.length; )
        if (n.__k && n.__k(), i.length > p2 && i.sort(o), t2 = i.shift(), p2 = i.length, t2 && 8 & t2.__g && (c2 = t2.__P) && (l2 = (r2 = t2.__v).__e, a2 = [], s2 = [], (e2 = _({ constructor: h }, r2)).__v = r2.__v + 1, n.vnode && n.vnode(e2), N(c2, e2, r2, t2.__n, c2.namespaceURI, 32 & r2.__u ? [l2] : null, a2, l2 || S(r2), 32 & r2.__u, s2), e2.__v = r2.__v, e2.__.__k[e2.__i] = e2, B(a2, e2, s2), r2.__ = r2.__e = null, e2.__e != l2))
          for (;(e2 = e2.__) && e2.__c && !e2.props.__P; )
            e2.__e = null, e2.__k.some(function(n2) {
              return n2 && (e2.__e = n2.__e);
            });
    } finally {
      (u = i.length) && (f || queueMicrotask)(j);
    }
  }
  function L(n2, t2, r2, i2, f2, u2, o2, e2, l2, c2, a2) {
    var s2, h2, v2, d2, _2, g2, k2, b = i2.__k || y;
    for (w(t2) || (t2 = [t2]), l2 = H(r2, t2, b, l2, g2 = t2.length), s2 = 0;s2 < g2; s2++)
      (v2 = r2.__k[s2]) != null && (h2 = ~v2.__i && b[v2.__i] || p, v2.__i = s2, k2 = N(n2, v2, h2, f2, u2, o2, e2, l2, c2, a2), d2 = v2.__e, (h2.ref != v2.ref || 8 & h2.__u) && (h2.ref && E(h2.ref, null, v2, h2), v2.ref && a2.push(v2.ref, v2.__c || d2, v2)), _2 = _2 || d2, !(4 & v2.__u) || v2.__v && l2 && l2 == h2.__e && typeof v2.type == "function" ? typeof v2.type == "function" && k2 !== undefined ? l2 = k2 : d2 && (l2 = d2.nextSibling) : l2 = I(v2, l2, n2, !h2.__v), h2.__ && (h2.__ = h2.__e = null), v2.__u &= -21);
    return r2.__e = _2, l2;
  }
  function H(n2, t2, r2, i2, f2) {
    var u2, o2, e2, l2, c2, a2, s2, p2, y2, v2 = r2.length, d2 = v2, _2 = 0, g2 = 0, k2 = n2.__k = Array(f2);
    for (u2 = 0;u2 < f2; u2++)
      (o2 = t2[u2]) != null && typeof o2 != "boolean" && typeof o2 != "function" ? (typeof o2 != "object" || o2.constructor === String ? o2 = k2[u2] = m(null, o2) : w(o2) ? o2 = k2[u2] = m($, { children: o2 }) : o2.constructor === h && o2.__b ? o2 = k2[u2] = m(o2.type, o2.props, o2.key, o2.ref, o2.__v) : k2[u2] = o2, l2 = u2 + _2, o2.__ = n2, o2.__b = n2.__b + 1, e2 = null, ~(c2 = o2.__i = A(o2, r2, l2, d2)) && (d2--, (e2 = r2[c2]) && (e2.__u |= 2)), e2 && e2.__v ? (o2.__u |= 16, c2 == l2 - 1 ? _2-- : c2 == l2 + 1 ? _2++ : c2 != l2 && (c2 > l2 ? _2-- : _2++, g2 = 1)) : (~c2 || (f2 > v2 ? _2-- : f2 < v2 && _2++), typeof o2.type != "function" && (o2.__u |= 4))) : k2[u2] = null;
    if (g2) {
      for (a2 = [], s2 = [], u2 = 0;u2 < f2; u2++)
        if ((o2 = k2[u2]) && 16 & o2.__u) {
          for (_2 = 0, p2 = a2.length;_2 < p2; )
            a2[y2 = _2 + p2 >> 1] < o2.__i ? _2 = y2 + 1 : p2 = y2;
          a2[_2] = o2.__i, s2[u2] = _2 + 1;
        }
      for (_2 = a2.length;u2--; )
        s2[u2] && (s2[u2] == _2 ? _2-- : k2[u2].__u |= 4);
    }
    if (d2)
      for (u2 = 0;u2 < v2; u2++)
        !(e2 = r2[u2]) || 2 & e2.__u || (e2.__e == i2 && (i2 = S(e2)), F(e2, e2));
    return i2;
  }
  function I(n2, t2, r2, i2) {
    var f2, u2, o2, e2, l2;
    if (typeof n2.type == "function") {
      if (n2.props.__P)
        return t2;
      if (f2 = n2.__k)
        for (u2 = 0;u2 < f2.length; u2++)
          (o2 = f2[u2]) && (o2.__ = n2, t2 = I(o2, t2, r2, false));
      return t2;
    }
    for (t2 && !t2.parentNode && (t2 = S(n2)) && !t2.parentNode && (t2 = null), e2 = n2.__e, l2 = t2;l2 && l2.nodeType == 8; )
      l2 = l2.nextSibling;
    for (e2 != l2 && (!i2 && r2.moveBefore && e2.parentNode ? r2.moveBefore(e2, t2) : r2.insertBefore(e2, t2 || null)), t2 = e2;(t2 = t2 && t2.nextSibling) && t2.nodeType == 8 && !t2.data.startsWith("$s"); )
      ;
    return t2;
  }
  function A(n2, t2, r2, i2) {
    var f2, u2 = n2.key, o2 = n2.type, e2 = t2[r2], l2 = e2 && !(2 & e2.__u);
    if (e2 === null && u2 == null || l2 && u2 == e2.key && o2 == e2.type)
      return r2;
    if (i2 > (l2 ? 1 : 0)) {
      for (f2 = r2 - 1;f2 >= 0; f2--)
        if ((e2 = t2[f2]) && !(2 & e2.__u) && u2 == e2.key && o2 == e2.type)
          return f2;
      for (f2 = r2 + 1;f2 < t2.length; f2++)
        if ((e2 = t2[f2]) && !(2 & e2.__u) && u2 == e2.key && o2 == e2.type)
          return f2;
    }
    return -1;
  }
  function O(n2, t2, r2) {
    r2 == null && (r2 = ""), t2[0] == "-" ? n2.setProperty(t2, r2) : n2[t2] = r2;
  }
  function P(n2, t2, r2, i2, f2) {
    var u2, o2;
    if (t2 == "style")
      if (typeof r2 == "string")
        n2.style.cssText = r2;
      else {
        if (typeof i2 == "string" && (n2.style.cssText = i2 = ""), i2)
          for (t2 in i2)
            r2 && t2 in r2 || O(n2.style, t2);
        if (r2)
          for (t2 in r2)
            i2 && r2[t2] === i2[t2] || O(n2.style, t2, r2[t2]);
      }
    else if (t2[0] == "o" && t2[1] == "n")
      typeof r2 != "function" && (r2 = null), (n2.__e || (n2.__e = {}))[t2] = r2, r2 && typeof i2 == "function" || (o2 = a[t2] || (a[t2] = T(t2)), (n2.__a || (n2.__a = {}))[t2] = c, u2 = t2 != (t2 = t2.replace(l, "$1")), (t2 = t2.slice(2))[0] < "a" && (t2 = t2.toLowerCase()), r2 ? n2.addEventListener(t2, o2, u2) : n2.removeEventListener(t2, o2, u2));
    else {
      if (f2 == "http://www.w3.org/2000/svg")
        t2 = t2.replace(/xlink(H|:h)/, "h").replace(/sName$/, "s");
      else if (t2 != "width" && t2 != "height" && t2 != "href" && t2 != "list" && t2 != "form" && t2 != "tabIndex" && t2 != "download" && t2 != "rowSpan" && t2 != "colSpan" && t2 != "role" && t2 != "popover" && t2 in n2)
        try {
          return void (n2[t2] = r2 == null ? "" : r2);
        } catch (n3) {}
      if (typeof r2 == "function")
        return;
      r2 == null || r2 === false && t2[4] != "-" ? n2.removeAttribute(t2) : n2.setAttribute(t2, t2 == "popover" && r2 == 1 ? "" : r2);
    }
  }
  function T(t2) {
    return function(r2) {
      var i2 = this.__e;
      if (i2) {
        if (i2 = i2[t2], r2[e] == null)
          r2[e] = c++;
        else if (r2[e] < this.__a[t2])
          return;
        return i2(n.event ? n.event(r2) : r2);
      }
    };
  }
  function N(t2, r2, i2, f2, u2, o2, e2, l2, c2, a2) {
    var s2, p2, v2, w2, d2, k2, b, m2, M, C2, j2, H2, I2, q, A2, O2, P2, T2, N2 = r2.type;
    if (r2.constructor !== h)
      return null;
    128 & i2.__u && (c2 = 32 & i2.__u, s2 = i2.__c.__z) && (r2.__u |= c2, p2 = o2 = [], s2.nodeType == 8 ? l2 = V(s2, o2) : o2.push(s2), l2 = o2[0] || l2), (s2 = n.__b) && s2(r2);
    n:
      if (typeof N2 == "function") {
        v2 = e2.length;
        try {
          if (m2 = r2.props, M = (s2 = N2.prototype) && s2.render, C2 = (s2 = N2.contextType) && f2[s2.__c], j2 = s2 ? C2 ? C2.props.value : s2.__ : f2, (w2 = i2.__c) ? (r2.__c = w2, 2 & w2.__g && (w2.__g |= 1)) : (M ? r2.__c = w2 = new N2(m2, j2) : (r2.__c = w2 = new x(m2, j2), w2.constructor = N2, w2.render = G), C2 && C2.sub(w2), w2.state || (w2.state = {}), w2.__n = f2, w2.__g |= 8, w2.__h = [], w2.__k = []), M && (w2.__s || (w2.__s = w2.state), N2.getDerivedStateFromProps && (w2.__s == w2.state && (w2.__s = _({}, w2.__s)), _(w2.__s, N2.getDerivedStateFromProps(m2, w2.__s)))), d2 = w2.props, k2 = w2.state, w2.__v = r2, i2.__c) {
            if (m2 !== d2 && M && !N2.getDerivedStateFromProps && w2.componentWillReceiveProps && w2.componentWillReceiveProps(m2, j2), r2.__v == i2.__v && !(8 & w2.__g) || !(4 & w2.__g) && w2.shouldComponentUpdate && w2.shouldComponentUpdate(m2, w2.__s, j2) === false) {
              r2.__v != i2.__v && (w2.props = m2, w2.state = w2.__s, w2.__g &= -9), r2.__e = i2.__e, r2.__k = i2.__k, r2.__k.some(function(n2) {
                n2 && (n2.__ = r2);
              }), y.push.apply(w2.__h, w2.__k), w2.__k = [], w2.__h.length && e2.push(w2), l2 = S(i2);
              break n;
            }
            w2.componentWillUpdate && w2.componentWillUpdate(m2, w2.__s, j2), M && w2.componentDidUpdate && w2.__h.push(function() {
              w2.componentDidUpdate(d2, k2, b);
            });
          } else
            M && !N2.getDerivedStateFromProps && w2.componentWillMount && w2.componentWillMount(), M && w2.componentDidMount && w2.__h.push(w2.componentDidMount);
          w2.context = j2, w2.props = m2, w2.__P = t2, w2.__g &= -5, H2 = n.__r, I2 = M ? 1 : 25;
          do {
            w2.__g &= -9, H2 && H2(r2), s2 = w2.render(w2.props, w2.state = w2.__s, w2.context);
          } while (8 & w2.__g && --I2);
          M && (y.push.apply(w2.__h, w2.__k), w2.__k = []), w2.state = w2.__s, w2.getChildContext && (f2 = _({}, f2, w2.getChildContext())), M && i2.__c && w2.getSnapshotBeforeUpdate && (b = w2.getSnapshotBeforeUpdate(d2, k2)), q = s2 && s2.type === $ && s2.key == null ? s2.props.children : s2, m2.__P && (s2 = l2, u2 = (t2 = m2.__P).namespaceURI, c2 = o2 = null, i2.props && i2.props.__P != t2 && (i2.__k.some(function(n2) {
            n2 && F(n2, n2);
          }), i2.__k = null), l2 = i2.__k && S(i2, 0)), l2 = L(t2, q, r2, i2, f2, u2, o2, e2, l2, c2, a2), m2.__P && (r2.__e = null, l2 = s2), r2.__u &= -161, p2 && p2.some(g), w2.__h.length && e2.push(w2), 1 & w2.__g && (w2.__g &= -4);
        } catch (t3) {
          if (e2.length = v2, r2.__v = null, c2 || o2)
            if (t3 && t3.then) {
              if (r2.__u |= 128 | c2, o2) {
                for (~(P2 = o2.indexOf(l2 || undefined)) || (P2 = o2.length);(T2 = o2[P2 - 1]) && T2.nodeType == 8; )
                  P2--;
                for (;P2 < o2.length; P2++)
                  if (T2 = o2[P2])
                    if (o2[P2] = null, A2) {
                      if (T2 == O2)
                        break;
                    } else {
                      if (T2.nodeType != 8)
                        break;
                      T2.data.startsWith("$s") && (O2 = V(A2 = T2));
                    }
              }
              if (!A2) {
                for (;l2 && l2.nodeType == 8 && l2.nextSibling; )
                  l2 = l2.nextSibling;
                A2 = l2;
              }
              (s2 = V(A2 = r2.__c.__z || (r2.__c.__z = A2))) ? (r2.__e = A2, l2 = s2) : r2.__e = l2, l2 = l2 && l2.nextSibling;
            } else
              o2 && o2.some(g);
          else
            r2.__e = i2.__e;
          r2.__k || (r2.__k = i2.__k || []), r2.__k.some(function(n2) {
            n2 && (n2.__ = r2);
          }), t3 && t3.then || z(r2), (s2 = i2.__c) && s2.__v != r2 && ((r2.__c = s2).__v = r2), n.__e(t3, r2, i2);
        }
      } else
        l2 = r2.__e = D(i2.__e, r2, i2, f2, u2, o2, e2, c2, a2, t2);
    return (s2 = n.diffed) && s2(r2), l2;
  }
  function V(n2, t2) {
    if (n2 && n2.nodeType == 8 && n2.data.startsWith("$s"))
      for (var r2 = 1;n2 = n2.nextSibling; ) {
        if (n2.nodeType == 8) {
          if (n2.data.startsWith("$s"))
            r2++;
          else if (n2.data.startsWith("/$s") && !--r2)
            return n2;
        }
        t2 && t2.push(n2);
      }
  }
  function z(n2) {
    n2 && (n2.__c && (n2.__c.__g |= 4), n2.__k && n2.__k.some(z));
  }
  function B(t2, r2, i2) {
    for (var f2 = 0;f2 < i2.length; )
      E(i2[f2++], i2[f2++], i2[f2++]);
    n.__c && n.__c(r2, t2), t2.some(function(r3) {
      try {
        t2 = r3.__h, r3.__h = [], t2.some(function(n2) {
          n2.call(r3);
        });
      } catch (t3) {
        n.__e(t3, r3.__v);
      }
    });
  }
  function D(t2, r2, i2, f2, u2, o2, e2, l2, c2, a2) {
    var s2, h2, y2, w2, _2, k2, b, m2, M = i2.props || p, $2 = r2.props, x2 = r2.type;
    if (x2 == "svg" ? u2 = "http://www.w3.org/2000/svg" : x2 == "math" ? u2 = "http://www.w3.org/1998/Math/MathML" : u2 || (u2 = "http://www.w3.org/1999/xhtml"), o2) {
      for (s2 = 0;s2 < o2.length; s2++)
        if ((_2 = o2[s2]) && (x2 ? _2.localName == x2 : _2.nodeType == 3)) {
          t2 = _2, o2[s2] = null;
          break;
        }
    }
    if (!t2) {
      if (m2 = a2.ownerDocument || document, !x2)
        return m2.createTextNode($2);
      t2 = m2.createElementNS(u2, x2, $2.is ? $2 : a2), l2 && (n.__m && n.__m(r2, o2), l2 = false), o2 = null;
    }
    if (x2) {
      if (a2 = x2 == "template" && t2.content || t2, o2 = x2 == "textarea" && $2.defaultValue != null ? null : o2 && d.call(a2.childNodes), !l2 && o2)
        for (M = {}, s2 = 0;s2 < t2.attributes.length; s2++)
          M[(_2 = t2.attributes[s2]).name] = _2.value;
      for (s2 in M)
        _2 = M[s2], s2 == "dangerouslySetInnerHTML" ? y2 = _2 : s2 == "children" || (s2 in $2) || s2 == "value" && ("defaultValue" in $2) || s2 == "checked" && ("defaultChecked" in $2) || P(t2, s2, null, _2, u2);
      for (s2 in $2)
        _2 = $2[s2], s2 == "children" ? w2 = _2 : s2 == "dangerouslySetInnerHTML" ? h2 = _2 : s2 == "value" ? k2 = _2 : s2 == "checked" ? b = _2 : l2 && typeof _2 != "function" || M[s2] === _2 || P(t2, s2, _2, M[s2], u2);
      h2 ? (l2 || y2 && (h2.__html == y2.__html || h2.__html == t2.innerHTML) || (t2.innerHTML = h2.__html), r2.__k = []) : (y2 && (t2.textContent = ""), (x2 == "foreignObject" || u2 == "http://www.w3.org/1998/Math/MathML" && v.test(x2)) && (u2 = "http://www.w3.org/1999/xhtml"), L(a2, w2, r2, i2, f2, u2, o2, e2, o2 ? o2[0] : i2.__k && S(i2, 0), l2, c2), o2 && o2.some(g)), l2 && x2 != "textarea" || (s2 = "value", x2 == "progress" && k2 == null ? t2.removeAttribute(s2) : k2 == null || k2 === t2[s2] && (x2 != "progress" || k2) || P(t2, s2, k2, M[s2], u2), s2 = "checked", b != null && b != t2[s2] && P(t2, s2, b, M[s2], u2));
    } else
      M === $2 || l2 && t2.data == $2 || (t2.data = $2);
    return t2;
  }
  function E(t2, r2, i2, f2) {
    try {
      typeof t2 == "function" ? r2 ? r2.__x = t2(r2) || 1 : f2 && (f2 = f2.__c || f2.__e) && (r2 = f2.__x) && (f2.__x = null, typeof r2 == "function" ? r2() : t2(null)) : t2.current = r2;
    } catch (t3) {
      n.__e(t3, i2);
    }
  }
  function F(t2, r2, i2) {
    var f2, u2, o2, e2;
    if (n.unmount && n.unmount(t2), !(f2 = t2.ref) || f2.current && f2.current != t2.__e || E(f2, null, r2, t2), f2 = t2.__c) {
      if (f2.componentWillUnmount)
        try {
          f2.componentWillUnmount();
        } catch (t3) {
          n.__e(t3, r2);
        }
      f2.__P = f2.__n = null;
    }
    if (f2 = t2.__k)
      for (e2 = 0;e2 < f2.length; e2++)
        f2[e2] && F(f2[e2], r2, typeof t2.type != "function" || i2 && !t2.props.__P);
    i2 || ((f2 = t2.__c) && (f2 = f2.__z) && (u2 = V(f2, o2 = [])) && (f2 == t2.__e && o2.some(g), g(u2), g(f2)), g(t2.__e)), t2.__e = t2.__c = t2.__ = null;
  }
  function G(n2, t2, r2) {
    return this.constructor(n2, r2);
  }
  function J(t2, r2) {
    var i2, f2, u2, o2;
    n.__ && n.__(t2, r2), r2.nodeType == 9 && (r2 = r2.documentElement), f2 = (i2 = t2 && 32 & t2.__u) ? null : r2.__k, r2.__k = m($, { children: [t2] }), u2 = [], o2 = [], N(r2, r2.__k, f2 || p, p, r2.namespaceURI, f2 ? null : r2.firstChild ? d.call(r2.childNodes) : null, u2, f2 ? f2.__e : r2.firstChild, i2, o2), B(u2, r2.__k, o2), r2.__k.props.children = null;
  }
  n = { __e: function(n2, t2, r2, i2) {
    for (var f2, o2, e2;t2 = t2.__; )
      if ((f2 = t2.__c) && (t2 = f2.__v) && !(1 & f2.__g)) {
        f2.__g |= 4;
        try {
          if ((e2 = (o2 = f2.constructor) && o2.getDerivedStateFromError) && f2.setState(o2.getDerivedStateFromError(n2)), f2.componentDidCatch && (f2.componentDidCatch(n2, i2 || {}), e2 = 1), e2 && 8 & f2.__g)
            return void (f2.__g |= 2);
        } catch (t3) {
          n2 = t3;
        }
      }
    throw u = 0, n2;
  } }, t = 0, r = function(n2) {
    return n2 != null && n2.constructor === h;
  }, x.prototype.setState = function(n2, t2) {
    var r2 = this.__s;
    r2 && r2 != this.state || (r2 = this.__s = _({}, this.state)), typeof n2 == "function" && (n2 = n2(_({}, r2), this.props)), n2 && (_(r2, n2), this.__v && (t2 && this.__k.push(t2), C(this)));
  }, x.prototype.forceUpdate = function(n2) {
    this.__v && (this.__g |= 4, n2 && this.__h.push(n2), C(this));
  }, x.prototype.render = $, i = [], u = 0, o = function(n2, t2) {
    return n2.__v.__b - t2.__v.__b;
  }, e = Symbol(), l = /(PointerCapture)$|Capture$/i, c = 0, a = {}, s = 0;
  // node_modules/.bun/preact@11.3.0/node_modules/preact/jsx-runtime/dist/jsxRuntime.mjs
  var f2 = Symbol.for("pv");
  var o2 = 0;
  function a2(t2, e2, n2, u2, a3, i2) {
    e2 || (e2 = {});
    var c2, l2, p2 = e2;
    if ("ref" in p2 && typeof t2 != "function")
      for (l2 in p2 = {}, e2)
        l2 == "ref" ? c2 = e2[l2] : p2[l2] = e2[l2];
    var s2 = { type: t2, props: p2, key: n2, ref: c2, __k: null, __: null, __b: 0, __e: null, __c: null, constructor: f2, __v: --o2, __i: -1, __u: 0 };
    return (a3 || i2) && (s2.__source = a3, s2.__self = i2), n.vnode && n.vnode(s2), s2;
  }

  // extensions/connect/client/userscript/src/app-settings.tsx
  var supportsInlineSettings = () => !!document.querySelector('meta[name="keewebx-connect-settings"][content="inline-v1"]');
  function mountAppSettings(controls, opened, closed) {
    const mounts = new WeakMap;
    let current;
    const mount = () => {
      const slot = document.getElementById(CONNECT_SETTINGS_ID) ?? undefined;
      if (slot === current)
        return;
      if (current) {
        controls.remove();
        current = undefined;
        if (!slot)
          closed();
      }
      if (!slot)
        return;
      let root = mounts.get(slot);
      if (!root) {
        try {
          root = slot.attachShadow({ mode: "closed" });
        } catch {
          return;
        }
        mounts.set(slot, root);
      }
      root.append(controls);
      current = slot;
      opened();
    };
    new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });
    mount();
  }
  var styles = `
    :host { display:block; padding:12px 16px; overflow-wrap:anywhere; }
    small, p { color:var(--kx-muted); font-size:13px; line-height:1.5; }
    strong { display:block; margin-top:4px; font-size:14px; }
    p { margin:6px 0 12px; }
    [role=alert] { color:var(--kx-error); }
    .actions { display:flex; gap:8px; flex-wrap:wrap; }
    button { font:inherit; font-weight:600; font-size:14px; cursor:pointer; min-height:44px;
        color:var(--kx-text); background:var(--kx-sub); border:none;
        border-radius:var(--kx-radius-control); padding:10px 16px; }
    .actions button:first-child { background:var(--kx-acc); color:var(--kx-acc-text); }
    button:disabled { opacity:0.65; cursor:default; }
    details { margin-top:12px; font-size:13px; }
    summary { cursor:pointer; padding:8px 0; }
    label { display:flex; gap:6px; align-items:center; }
    textarea { box-sizing:border-box; width:100%; margin-top:8px; background:var(--kx-sub); color:var(--kx-text); }
`;
  function AppSettings({ state, onAction, children }) {
    const button = (name) => /* @__PURE__ */ a2("button", {
      type: "button",
      "data-action": name,
      disabled: state.actions[name].disabled,
      onClick: (event) => onAction(name, event),
      children: state.actions[name].label
    });
    return /* @__PURE__ */ a2($, {
      children: [
        /* @__PURE__ */ a2("style", {
          children: styles
        }),
        /* @__PURE__ */ a2("small", {
          children: [
            "App server · ",
            state.version
          ]
        }),
        /* @__PURE__ */ a2("strong", {
          dir: "ltr",
          children: state.address
        }),
        /* @__PURE__ */ a2("p", {
          role: state.status === "Error" ? "alert" : "status",
          children: state.message
        }),
        /* @__PURE__ */ a2("div", {
          class: "actions",
          children: [
            button("authorize"),
            button("revoke")
          ]
        }),
        children
      ]
    });
  }

  // core/ui-kit/src/brand-mark.tsx
  function Mark({ size }) {
    return /* @__PURE__ */ a2("svg", {
      width: size,
      height: size,
      viewBox: "0 0 512 512",
      "aria-hidden": "true",
      focusable: "false",
      children: [
        /* @__PURE__ */ a2("path", {
          fill: "#0a6fe8",
          d: "M160 0H352C460 0 512 52 512 160V352C512 460 460 512 352 512H160C52 512 0 460 0 352V160C0 52 52 0 160 0Z"
        }),
        /* @__PURE__ */ a2("g", {
          transform: "translate(256 256) scale(0.88) translate(-256 -256)",
          children: [
            /* @__PURE__ */ a2("g", {
              fill: "#16181d",
              transform: "rotate(-40 256 262)",
              children: [
                /* @__PURE__ */ a2("rect", {
                  x: "234",
                  y: "78",
                  width: "44",
                  height: "140",
                  rx: "7"
                }),
                /* @__PURE__ */ a2("rect", {
                  x: "234",
                  y: "306",
                  width: "44",
                  height: "140",
                  rx: "7"
                })
              ]
            }),
            /* @__PURE__ */ a2("g", {
              fill: "none",
              stroke: "#fff",
              "stroke-linecap": "round",
              transform: "rotate(40 256 262)",
              children: [
                /* @__PURE__ */ a2("circle", {
                  cx: "256",
                  cy: "122",
                  r: "42.5",
                  "stroke-width": "39"
                }),
                /* @__PURE__ */ a2("path", {
                  d: "M256 192V420",
                  "stroke-width": "44"
                }),
                /* @__PURE__ */ a2("path", {
                  d: "M256 372H314",
                  "stroke-width": "42.5"
                })
              ]
            })
          ]
        })
      ]
    });
  }

  // core/ui-kit/src/connect/account-list.tsx
  function AccountList({ state, onAction, onSelectAccount }) {
    const action = state.actions.lookup;
    return /* @__PURE__ */ a2("div", {
      class: "kwx-connect__accounts",
      children: [
        /* @__PURE__ */ a2("div", {
          class: "kwx-connect__actions",
          children: /* @__PURE__ */ a2("button", {
            type: "button",
            class: `kwx-connect__button kwx-connect__button--${action.variant ?? "secondary"}`,
            "data-action": "lookup",
            hidden: action.hidden,
            disabled: action.disabled || state.preferencePending,
            onClick: (event) => onAction("lookup", event),
            children: action.label
          })
        }),
        /* @__PURE__ */ a2("div", {
          class: "kwx-connect__entries",
          "data-role": "entries",
          children: [
            state.accounts.map((account) => /* @__PURE__ */ a2("button", {
              type: "button",
              class: "kwx-connect__button kwx-connect__entry",
              "data-action": `entry-${account.id}`,
              disabled: state.busy,
              onClick: (event) => onSelectAccount(account.id, event),
              children: [
                /* @__PURE__ */ a2("strong", {
                  class: "kwx-connect__entry-title",
                  children: account.title || "Untitled account"
                }),
                /* @__PURE__ */ a2("span", {
                  class: "kwx-connect__entry-username",
                  children: account.username || "No username"
                })
              ]
            }, account.id)),
            state.accounts.length === 0 && state.emptyMessage && /* @__PURE__ */ a2("p", {
              class: "kwx-connect__empty",
              children: state.emptyMessage
            })
          ]
        }),
        /* @__PURE__ */ a2("p", {
          class: "kwx-connect__note",
          children: "Select an account to fill it. The login form will not be submitted automatically."
        })
      ]
    });
  }

  // core/ui-kit/src/connect/connection-settings.tsx
  function ConnectionSettings({
    state,
    idPrefix = "kwx-connect",
    onAction,
    onAddressInput,
    onAutoFillSingleChange
  }) {
    const actionButton = (name) => {
      const action = state.actions[name];
      return /* @__PURE__ */ a2("button", {
        type: "button",
        class: `kwx-connect__button kwx-connect__button--${action.variant ?? "secondary"}`,
        "data-action": name,
        hidden: action.hidden,
        disabled: action.disabled || name === "probe" && state.preferencePending,
        onClick: (event) => onAction(name, event),
        children: action.label
      }, name);
    };
    return /* @__PURE__ */ a2("div", {
      class: "kwx-connect__settings",
      children: [
        /* @__PURE__ */ a2("div", {
          class: "kwx-connect__pairing",
          hidden: state.pairingOrigin === undefined,
          role: "group",
          "aria-labelledby": `${idPrefix}-pairing-title`,
          "aria-describedby": `${idPrefix}-pairing-origin`,
          children: [
            /* @__PURE__ */ a2("h3", {
              class: "kwx-connect__pairing-title",
              id: `${idPrefix}-pairing-title`,
              children: "Website connection request"
            }),
            /* @__PURE__ */ a2("p", {
              class: "kwx-connect__note",
              children: "Connect this KeeWebX tab to:"
            }),
            /* @__PURE__ */ a2("p", {
              class: "kwx-connect__pairing-origin",
              id: `${idPrefix}-pairing-origin`,
              dir: "ltr",
              children: state.pairingOrigin
            }),
            /* @__PURE__ */ a2("div", {
              class: "kwx-connect__actions",
              children: ["pair", "decline"].map(actionButton)
            })
          ]
        }),
        /* @__PURE__ */ a2("label", {
          class: "kwx-connect__label",
          for: `${idPrefix}-address`,
          children: "KeeWebX address"
        }),
        /* @__PURE__ */ a2("input", {
          id: `${idPrefix}-address`,
          class: "kwx-connect__input",
          type: "url",
          inputMode: "url",
          autoComplete: "off",
          spellcheck: false,
          readOnly: state.mode === "app" || state.addressReadOnly,
          value: state.address,
          onInput: (event) => onAddressInput(event.currentTarget.value, event)
        }),
        /* @__PURE__ */ a2("div", {
          class: "kwx-connect__actions",
          children: ["save", "open", "authorize", "return", "revoke", "probe"].map(actionButton)
        }),
        /* @__PURE__ */ a2("div", {
          class: "kwx-connect__preference",
          hidden: state.mode !== "website",
          "aria-busy": state.preferencePending,
          children: [
            /* @__PURE__ */ a2("label", {
              class: "kwx-connect__check-label",
              for: `${idPrefix}-auto-fill-single`,
              children: [
                /* @__PURE__ */ a2("input", {
                  id: `${idPrefix}-auto-fill-single`,
                  class: "kwx-connect__checkbox",
                  type: "checkbox",
                  "data-action": "auto-fill-single",
                  checked: state.autoFillSingle,
                  disabled: state.preferencePending,
                  "aria-describedby": `${idPrefix}-auto-fill-hint${state.preferenceError ? ` ${idPrefix}-preference-error` : ""}`,
                  onChange: (event) => onAutoFillSingleChange(event.currentTarget.checked, event)
                }),
                /* @__PURE__ */ a2("span", {
                  children: "Fill a single matching account automatically"
                })
              ]
            }),
            /* @__PURE__ */ a2("p", {
              class: "kwx-connect__note kwx-connect__preference-hint",
              id: `${idPrefix}-auto-fill-hint`,
              children: "Only fills when exactly one account matches. The login form will not be submitted automatically."
            }),
            state.preferenceError && /* @__PURE__ */ a2("p", {
              class: "kwx-connect__error",
              id: `${idPrefix}-preference-error`,
              role: "alert",
              children: state.preferenceError
            })
          ]
        }),
        state.note && /* @__PURE__ */ a2("p", {
          class: "kwx-connect__note",
          children: state.note
        })
      ]
    });
  }

  // core/ui-kit/src/connect/connection-status.tsx
  function ConnectionStatus({ state, idPrefix = "kwx-connect" }) {
    return /* @__PURE__ */ a2("p", {
      class: "kwx-connect__status",
      id: `${idPrefix}-status`,
      role: "status",
      "aria-live": "polite",
      "aria-atomic": "true",
      children: [
        /* @__PURE__ */ a2("span", {
          class: "kwx-connect__indicator",
          "data-state": state.status,
          "aria-hidden": "true"
        }),
        /* @__PURE__ */ a2("span", {
          children: state.message
        })
      ]
    });
  }

  // core/ui-kit/src/connect/panel.tsx
  function ConnectPanel({
    state,
    idPrefix = "kwx-connect",
    panelStyle,
    panelRef,
    launcherRef,
    connectionExtra,
    ...callbacks
  }) {
    const accountsActive = state.mode === "website" && state.tab === "accounts";
    const relay = state.mode === "relay";
    const draggable = state.mode === "app" && !!launcherRef;
    return /* @__PURE__ */ a2("div", {
      class: "kwx-connect",
      "data-mode": state.mode,
      onKeyDown: callbacks.onPanelKeyDown,
      children: [
        /* @__PURE__ */ a2("section", {
          class: "kwx-connect__panel",
          id: `${idPrefix}-panel`,
          role: "dialog",
          "aria-labelledby": `${idPrefix}-title`,
          "aria-describedby": `${idPrefix}-status`,
          hidden: !state.open,
          style: panelStyle,
          ref: panelRef,
          children: [
            /* @__PURE__ */ a2("header", {
              class: "kwx-connect__header",
              children: [
                /* @__PURE__ */ a2("h2", {
                  class: "kwx-connect__title",
                  id: `${idPrefix}-title`,
                  children: [
                    /* @__PURE__ */ a2(Mark, {
                      size: 22
                    }),
                    /* @__PURE__ */ a2("span", {
                      children: "KeeWebX Connect"
                    })
                  ]
                }),
                /* @__PURE__ */ a2("button", {
                  type: "button",
                  class: "kwx-connect__button kwx-connect__close",
                  "data-action": "close",
                  hidden: relay,
                  "aria-label": "Close",
                  onClick: callbacks.onClose,
                  children: /* @__PURE__ */ a2("span", {
                    "aria-hidden": "true",
                    children: "×"
                  })
                })
              ]
            }),
            /* @__PURE__ */ a2("div", {
              class: "kwx-connect__tabs",
              role: "tablist",
              "aria-label": "KeeWebX Connect",
              hidden: relay,
              children: [
                /* @__PURE__ */ a2("button", {
                  type: "button",
                  class: "kwx-connect__button kwx-connect__tab",
                  id: `${idPrefix}-accounts-tab`,
                  "data-action": "accounts-tab",
                  role: "tab",
                  "aria-controls": `${idPrefix}-accounts`,
                  "aria-selected": accountsActive,
                  hidden: state.mode !== "website",
                  onClick: (event) => callbacks.onTab("accounts", event),
                  children: "Accounts"
                }),
                /* @__PURE__ */ a2("button", {
                  type: "button",
                  class: "kwx-connect__button kwx-connect__tab",
                  id: `${idPrefix}-config-tab`,
                  "data-action": "config-tab",
                  role: "tab",
                  "aria-controls": `${idPrefix}-config`,
                  "aria-selected": !accountsActive,
                  onClick: (event) => callbacks.onTab("config", event),
                  children: "Connection"
                })
              ]
            }),
            /* @__PURE__ */ a2(ConnectionStatus, {
              state,
              idPrefix
            }),
            /* @__PURE__ */ a2("section", {
              class: "kwx-connect__tab-panel",
              id: `${idPrefix}-accounts`,
              role: "tabpanel",
              "aria-labelledby": `${idPrefix}-accounts-tab`,
              hidden: !accountsActive,
              children: /* @__PURE__ */ a2(AccountList, {
                state,
                onAction: callbacks.onAction,
                onSelectAccount: callbacks.onSelectAccount
              })
            }),
            /* @__PURE__ */ a2("section", {
              class: "kwx-connect__tab-panel",
              id: `${idPrefix}-config`,
              role: relay ? undefined : "tabpanel",
              "aria-labelledby": relay ? `${idPrefix}-title` : `${idPrefix}-config-tab`,
              hidden: accountsActive,
              children: [
                /* @__PURE__ */ a2(ConnectionSettings, {
                  state,
                  idPrefix,
                  onAction: callbacks.onAction,
                  onAddressInput: callbacks.onAddressInput,
                  onAutoFillSingleChange: callbacks.onAutoFillSingleChange
                }),
                connectionExtra
              ]
            }),
            /* @__PURE__ */ a2("footer", {
              class: "kwx-connect__version",
              "data-role": "version",
              children: state.version
            })
          ]
        }),
        /* @__PURE__ */ a2("button", {
          type: "button",
          class: "kwx-connect__button kwx-connect__toggle",
          "data-action": "toggle",
          "data-draggable": draggable || undefined,
          hidden: relay || !state.launcherVisible,
          "aria-label": "KeeWebX Connect",
          "aria-controls": `${idPrefix}-panel`,
          "aria-expanded": state.open,
          "aria-haspopup": "dialog",
          "aria-describedby": draggable ? `${idPrefix}-move-hint` : undefined,
          title: draggable ? "Drag to move. Arrow keys move; Shift moves farther." : undefined,
          ref: draggable ? launcherRef : undefined,
          onClick: callbacks.onToggle,
          children: /* @__PURE__ */ a2(Mark, {
            size: 44
          })
        }),
        draggable && /* @__PURE__ */ a2("span", {
          class: "kwx-connect__move-hint",
          id: `${idPrefix}-move-hint`,
          children: "Drag to move. When focused, use arrow keys to move, or Shift and arrow keys to move farther. Enter or Space opens Connect."
        })
      ]
    });
  }
  // core/ui-kit/src/connect/styles.ts
  var connectStyles = `
.kwx-connect {
    all: initial;
    display: block;
    position: relative;
    direction: ltr;
    text-align: start;
    -webkit-text-size-adjust: 100%;
    text-size-adjust: 100%;
    color-scheme: light dark;
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: var(--kwx-connect-ink);
    --kwx-connect-bg: #fff;
    --kwx-connect-ink: #192337;
    --kwx-connect-muted: #63718a;
    --kwx-connect-line: #dee5ef;
    --kwx-connect-soft: #f3f6fb;
    --kwx-connect-accent: #1769e0;
    --kwx-connect-on-accent: #fff;
    --kwx-connect-danger: #b83038;
    --kwx-connect-shadow: 0 12px 44px #142b4b30;
}
.kwx-connect :where(div, section, header, footer, h2, h3, p, ul, li, details, summary, span, strong, label, button, input) {
    all: revert;
    color: inherit;
    font: inherit;
}
.kwx-connect, .kwx-connect * { box-sizing: border-box; }
.kwx-connect [hidden] { display: none !important; }
.kwx-connect .kwx-connect__panel {
    position: absolute;
    right: 0;
    bottom: 56px;
    width: min(348px, calc(100vw - 24px));
    max-height: calc(100vh - 92px);
    max-height: calc(100dvh - 92px);
    overflow: auto;
    overscroll-behavior: contain;
    background: var(--kwx-connect-bg);
    border: 1px solid var(--kwx-connect-line);
    border-radius: 18px;
    padding: 16px;
    box-shadow: var(--kwx-connect-shadow);
}
.kwx-connect .kwx-connect__button {
    appearance: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-width: 44px;
    min-height: 44px;
    margin: 0;
    border: 1px solid var(--kwx-connect-line);
    border-radius: 10px;
    padding: 9px 12px;
    background: var(--kwx-connect-soft);
    color: var(--kwx-connect-ink);
    font: inherit;
    font-weight: 550;
    line-height: 1.4;
    text-align: center;
    cursor: pointer;
    touch-action: manipulation;
    overflow-wrap: anywhere;
}
.kwx-connect .kwx-connect__button:disabled { opacity: .5; cursor: default; }
.kwx-connect .kwx-connect__button--primary { background: var(--kwx-connect-accent); border-color: var(--kwx-connect-accent); color: var(--kwx-connect-on-accent); }
.kwx-connect .kwx-connect__button--danger { color: var(--kwx-connect-danger); }
.kwx-connect .kwx-connect__button:focus-visible,
.kwx-connect .kwx-connect__input:focus-visible,
.kwx-connect .kwx-connect__checkbox:focus-visible { outline: 2px solid var(--kwx-connect-accent); outline-offset: 2px; }
.kwx-connect .kwx-connect__header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.kwx-connect .kwx-connect__title { display: flex; align-items: center; gap: 9px; margin: 0; font-size: 17px; font-weight: 650; line-height: 1.4; }
.kwx-connect :is(.kwx-connect__title, .kwx-connect__toggle) > svg { display: block; flex: 0 0 auto; pointer-events: none; }
.kwx-connect .kwx-connect__close { flex: 0 0 44px; width: 44px; padding: 0; border: 0; background: transparent; font-size: 25px; }
.kwx-connect .kwx-connect__tabs { display: flex; gap: 4px; margin: 12px 0; padding: 3px; border-radius: 12px; background: var(--kwx-connect-soft); }
.kwx-connect .kwx-connect__tab { flex: 1; border: 0; background: transparent; color: var(--kwx-connect-muted); }
.kwx-connect .kwx-connect__tab[aria-selected="true"] { background: var(--kwx-connect-bg); color: var(--kwx-connect-ink); box-shadow: 0 1px 4px #15274416; }
.kwx-connect .kwx-connect__status { display: flex; align-items: baseline; gap: 8px; margin: 12px 0; color: var(--kwx-connect-muted); font-size: 13px; overflow-wrap: anywhere; }
.kwx-connect .kwx-connect__indicator { flex: 0 0 7px; width: 7px; height: 7px; border-radius: 50%; background: #98a3b4; }
.kwx-connect .kwx-connect__indicator[data-state="Connected"] { background: #20a36b; }
.kwx-connect .kwx-connect__indicator[data-state="Connecting"] { background: #d49416; }
.kwx-connect .kwx-connect__indicator[data-state="Error"] { background: #d24d4d; }
.kwx-connect .kwx-connect__actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
.kwx-connect .kwx-connect__actions > .kwx-connect__button { flex: 1 1 120px; }
.kwx-connect .kwx-connect__actions > .kwx-connect__button--primary { flex-basis: 100%; }
.kwx-connect .kwx-connect__label { display: block; margin: 14px 0 7px; color: var(--kwx-connect-muted); font-size: 12px; }
.kwx-connect .kwx-connect__input { appearance: none; display: block; width: 100%; min-width: 0; min-height: 44px; margin: 0; border: 1px solid var(--kwx-connect-line); border-radius: 10px; padding: 9px 10px; background: var(--kwx-connect-soft); color: var(--kwx-connect-ink); font: inherit; font-size: 16px; }
.kwx-connect .kwx-connect__input[readonly] { color: var(--kwx-connect-muted); }
.kwx-connect .kwx-connect__note { margin: 10px 0; color: var(--kwx-connect-muted); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
.kwx-connect .kwx-connect__entry { display: block; width: 100%; margin-top: 8px; padding: 11px 12px; min-height: 60px; background: var(--kwx-connect-bg); text-align: start; }
.kwx-connect .kwx-connect__entry-title, .kwx-connect .kwx-connect__entry-username { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kwx-connect .kwx-connect__entry-title { font-weight: 600; }
.kwx-connect .kwx-connect__entry-username { margin-top: 3px; color: var(--kwx-connect-muted); font-size: 12px; font-weight: 400; }
.kwx-connect .kwx-connect__empty { margin: 0; padding: 12px 0; color: var(--kwx-connect-muted); font-size: 13px; overflow-wrap: anywhere; }
.kwx-connect .kwx-connect__pairing { margin: 12px 0; padding: 12px; border: 1px solid var(--kwx-connect-accent); border-radius: 12px; background: var(--kwx-connect-soft); }
.kwx-connect .kwx-connect__pairing-title { margin: 0; font-size: 14px; font-weight: 650; }
.kwx-connect .kwx-connect__pairing-origin { margin: 8px 0; font-weight: 600; overflow-wrap: anywhere; unicode-bidi: isolate; }
.kwx-connect .kwx-connect__preference { margin: 16px 0; padding-top: 8px; border-top: 1px solid var(--kwx-connect-line); }
.kwx-connect .kwx-connect__check-label { display: flex; align-items: center; gap: 10px; min-height: 44px; font-size: 13px; cursor: pointer; }
.kwx-connect .kwx-connect__check-label:has(.kwx-connect__checkbox:disabled) { opacity: .6; cursor: default; }
.kwx-connect .kwx-connect__checkbox { flex: 0 0 18px; width: 18px; height: 18px; margin: 0; accent-color: var(--kwx-connect-accent); }
.kwx-connect .kwx-connect__checkbox:disabled { cursor: default; }
.kwx-connect .kwx-connect__preference-hint { margin: 4px 0 0 28px; }
.kwx-connect .kwx-connect__local-log { margin-top: 14px; padding-top: 8px; border-top: 1px solid var(--kwx-connect-line); }
.kwx-connect .kwx-connect__local-log summary { cursor: pointer; padding: 10px 0; }
.kwx-connect .kwx-connect__log-text { width: 100%; margin-top: 8px; padding: 8px; color: var(--kwx-connect-ink); background: var(--kwx-connect-soft); border: 1px solid var(--kwx-connect-line); border-radius: 8px; font: 16px monospace; }
.kwx-connect .kwx-connect__error { margin: 8px 0; color: var(--kwx-connect-danger); font-size: 12px; overflow-wrap: anywhere; }
.kwx-connect .kwx-connect__version { margin-top: 12px; color: var(--kwx-connect-muted); font-size: 11px; text-align: end; overflow-wrap: anywhere; }
.kwx-connect .kwx-connect__toggle { width: 44px; height: 44px; padding: 0; border: 0; border-radius: 14px; background: transparent; box-shadow: 0 4px 14px #1769e033; }
.kwx-connect[data-mode="app"] .kwx-connect__toggle[data-draggable] { touch-action: none; user-select: none; -webkit-user-select: none; cursor: grab; }
.kwx-connect[data-mode="app"] .kwx-connect__toggle[data-dragging] { cursor: grabbing; }
.kwx-connect .kwx-connect__move-hint { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.kwx-connect[data-mode="relay"] .kwx-connect__panel { position: fixed; left: 50%; top: 50%; right: auto; bottom: auto; transform: translate(-50%, -50%); max-height: calc(100vh - 24px); max-height: calc(100dvh - 24px); }
@media (hover: hover) {
    .kwx-connect .kwx-connect__button:hover:not(:disabled) { filter: brightness(.97); }
}
@media (prefers-color-scheme: dark) {
    .kwx-connect { --kwx-connect-bg: #1e232c; --kwx-connect-ink: #f0f4fb; --kwx-connect-muted: #a4b1c5; --kwx-connect-line: #394250; --kwx-connect-soft: #292f3a; --kwx-connect-accent: #438df2; --kwx-connect-on-accent: #0c192c; --kwx-connect-danger: #ff9298; --kwx-connect-shadow: 0 12px 44px #0007; }
}
@media (max-width: 480px) {
    .kwx-connect .kwx-connect__input { font-size: 16px; }
}
`;
  // extensions/connect/client/userscript/src/connect-drag.ts
  var POSITION_KEY = "keewebx-connect-launcher-position-v1";
  var DRAG_THRESHOLD = 6;
  var MARGIN = 8;

  class ConnectLauncherDrag {
    host;
    moved;
    launcher;
    position;
    gesture;
    suppressClick = false;
    constructor(host, moved) {
      this.host = host;
      this.moved = moved;
      try {
        const value = JSON.parse(localStorage.getItem(POSITION_KEY) || "null");
        if (value && Number.isFinite(value.x) && Number.isFinite(value.y))
          this.position = { x: value.x, y: value.y };
      } catch {}
      addEventListener("resize", this.reposition);
      addEventListener("orientationchange", this.reposition);
      visualViewport?.addEventListener("resize", this.reposition);
      visualViewport?.addEventListener("scroll", this.reposition);
    }
    ref = (element) => {
      if (this.launcher === element)
        return;
      if (this.launcher) {
        this.launcher.removeEventListener("pointerdown", this.pointerDown);
        this.launcher.removeEventListener("pointermove", this.pointerMove);
        this.launcher.removeEventListener("pointerup", this.pointerEnd);
        this.launcher.removeEventListener("pointercancel", this.pointerEnd);
        this.launcher.removeEventListener("lostpointercapture", this.pointerEnd);
        this.launcher.removeEventListener("click", this.click, true);
        this.launcher.removeEventListener("keydown", this.keyDown);
      }
      this.launcher = element ?? undefined;
      this.gesture = undefined;
      element?.addEventListener("pointerdown", this.pointerDown);
      element?.addEventListener("pointermove", this.pointerMove);
      element?.addEventListener("pointerup", this.pointerEnd);
      element?.addEventListener("pointercancel", this.pointerEnd);
      element?.addEventListener("lostpointercapture", this.pointerEnd);
      element?.addEventListener("click", this.click, true);
      element?.addEventListener("keydown", this.keyDown);
    };
    reposition = () => {
      if (!this.launcher?.isConnected)
        return;
      const rect = this.launcher.getBoundingClientRect();
      this.move(this.position ?? { x: rect.left, y: rect.top });
    };
    move(point) {
      if (!this.launcher)
        return;
      const vx = visualViewport?.offsetLeft || 0, vy = visualViewport?.offsetTop || 0;
      const vw = visualViewport?.width || innerWidth, vh = visualViewport?.height || innerHeight;
      const rect = this.launcher.getBoundingClientRect();
      const clamp = (value, min, max) => Math.min(Math.max(value, min), Math.max(min, max));
      this.position = {
        x: clamp(point.x, vx + MARGIN, vx + vw - rect.width - MARGIN),
        y: clamp(point.y, vy + MARGIN, vy + vh - rect.height - MARGIN)
      };
      this.host.style.left = `${this.position.x}px`;
      this.host.style.top = `${this.position.y}px`;
      this.host.style.right = "auto";
      this.host.style.bottom = "auto";
      this.moved();
    }
    save() {
      try {
        localStorage.setItem(POSITION_KEY, JSON.stringify(this.position));
      } catch {}
    }
    pointerDown = (event) => {
      if (!event.isTrusted || !event.isPrimary || event.button !== 0 || this.gesture || !this.launcher)
        return;
      this.suppressClick = false;
      const rect = this.launcher.getBoundingClientRect();
      this.gesture = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        start: { x: rect.left, y: rect.top },
        dragging: false
      };
      this.launcher.setPointerCapture(event.pointerId);
      event.stopPropagation();
    };
    pointerMove = (event) => {
      const gesture = this.gesture;
      if (!event.isTrusted || !gesture || gesture.pointerId !== event.pointerId)
        return;
      const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
      if (!gesture.dragging && Math.hypot(dx, dy) < DRAG_THRESHOLD)
        return;
      gesture.dragging = true;
      this.suppressClick = true;
      this.launcher?.setAttribute("data-dragging", "true");
      event.preventDefault();
      event.stopPropagation();
      this.move({ x: gesture.start.x + dx, y: gesture.start.y + dy });
    };
    pointerEnd = (event) => {
      const gesture = this.gesture;
      if (!event.isTrusted || !gesture || gesture.pointerId !== event.pointerId)
        return;
      this.gesture = undefined;
      this.launcher?.removeAttribute("data-dragging");
      if (this.launcher?.hasPointerCapture(event.pointerId))
        this.launcher.releasePointerCapture(event.pointerId);
      if (gesture.dragging) {
        this.save();
        event.preventDefault();
        event.stopPropagation();
      }
    };
    click = (event) => {
      if (!this.suppressClick || event.detail === 0)
        return;
      this.suppressClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    keyDown = (event) => {
      if (!event.isTrusted || event.altKey || event.ctrlKey || event.metaKey || !this.launcher)
        return;
      const directions = {
        ArrowLeft: { x: -1, y: 0 },
        ArrowRight: { x: 1, y: 0 },
        ArrowUp: { x: 0, y: -1 },
        ArrowDown: { x: 0, y: 1 }
      };
      const direction = directions[event.key];
      if (!direction)
        return;
      event.preventDefault();
      event.stopPropagation();
      const rect = this.launcher.getBoundingClientRect(), step = event.shiftKey ? 50 : 10;
      this.move({ x: rect.left + direction.x * step, y: rect.top + direction.y * step });
      this.save();
    };
  }

  // node_modules/.bun/preact@11.3.0/node_modules/preact/hooks/dist/hooks.mjs
  var t2;
  var r2;
  var u2;
  var o3 = Object.is;
  var i2 = 0;
  var f3 = [];
  var c2 = [];
  var e2 = n;
  var a3 = e2.__r;
  var v2 = e2.diffed;
  var l2 = e2.__c;
  var h2 = e2.unmount;
  function m2(n2) {
    var u3 = t2++;
    e2.__h && e2.__h(r2, u3, i2 || n2), i2 = 0;
    var o4 = r2.__H || (r2.__H = { __: [], __h: [] });
    return o4.__[u3] || (o4.__[u3] = {});
  }
  function s2(n2) {
    return i2 = 1, p2(D2, n2);
  }
  function p2(n2, t3, u3) {
    var i3, f4 = m2(2);
    return f4.t = n2, f4.__c || (f4.__ = [u3 ? u3(t3) : D2(undefined, t3), function(n3) {
      var t4 = (f4.__N || f4.__)[0], r3 = f4.t(t4, n3);
      o3(t4, r3) || (f4.__N = [r3, f4.__[1]], f4.__c.setState({}));
    }], f4.__c = r2, r2.__f || (r2.__f = true, r2.shouldComponentUpdate = (i3 = r2.shouldComponentUpdate, function(n3, t4, r3) {
      var u4 = this.__H;
      if (!u4)
        return true;
      var f5 = false, c3 = this.props != n3;
      if (u4.__.some(function(n4) {
        n4.__N && (f5 = true, o3(n4.__[0], n4.__N[0]) || (c3 = true));
      }), i3) {
        var e3 = i3.call(this, n3, t4, r3);
        return f5 ? e3 || c3 : e3;
      }
      return !f5 || c3;
    }))), f4.__;
  }
  function y2(n2, t3) {
    var u3 = m2(3);
    !e2.__s && C2(u3.__H, t3) && (u3.__P = true, u3.__ = n2, u3.u = t3, r2.__H.__h.push(u3));
  }
  function _2(n2) {
    return i2 = 5, A2(function() {
      return { current: n2 };
    }, []);
  }
  function A2(n2, t3) {
    var r3 = m2(7);
    return C2(r3.__H, t3) && (r3.__ = n2(), r3.__H = t3), r3.__;
  }
  function x2(n2) {
    for (var t3, r3 = [], u3 = function() {
      try {
        z2(t3);
      } catch (u4) {
        n2 ? e2.__e(u4, { __: (t3 = t3.__P) && t3.__v }) : (t3.__c = function() {
          throw u4;
        }, r3.push(t3));
      }
    };t3 = c2.shift(); )
      u3();
    c2 = r3;
  }
  function O2() {
    var n2;
    do {
      for (x2(1);n2 = f3.shift(); ) {
        var t3 = n2.__H;
        if (n2.__P && t3)
          try {
            t3.__h.some(z2), t3.__h.some(B2), t3.__h = [];
          } catch (r3) {
            t3.__h = [], e2.__e(r3, n2.__v);
          }
      }
    } while (c2.length);
  }
  e2.__k = x2, e2.__r = function(n2) {
    a3 && a3(n2);
    var u3 = n2.__c, o4 = u3.__H;
    o4 && (r2 == u3 ? u3.__h = [] : (o4.__h.some(z2), o4.__h.some(B2)), o4.__h = [], o4.__.some(function(n3) {
      n3.__N && (n3.__ = n3.__N), n3.u = n3.__N = undefined;
    })), r2 = u3, t2 = 0;
  }, e2.diffed = function(n2) {
    v2 && v2(n2);
    var t3 = n2.__c;
    t3 && t3.__H && (t3.__H.__h.length && k2(f3.push(t3)), t3.__H.__.some(function(n3) {
      n3.u && (n3.__H = n3.u);
    })), r2 = null;
  }, e2.__c = function(n2, t3) {
    t3.some(function(n3) {
      try {
        n3.__h.some(z2), n3.__h = n3.__h.filter(function(n4) {
          return !n4.__ || B2(n4);
        });
      } catch (t4) {
        n3.__h = [function() {
          throw t4;
        }];
      }
    }), l2 && l2(n2, t3);
  }, e2.unmount = function(n2) {
    h2 && h2(n2);
    var t3, r3, u3 = n2.__c;
    u3 && u3.__H && (u3.__H.__.some(function(u4) {
      try {
        if (u4.__P && u4.__c) {
          if (r3 === undefined) {
            for (r3 = n2.__;r3 && (!r3.__c || !r3.__c.__P); )
              r3 = r3.__;
            r3 = r3 && r3.__c;
          }
          u4.__P = r3, k2(c2.push(u4));
        } else
          z2(u4);
      } catch (n3) {
        t3 = n3;
      }
    }), u3.__H = undefined, t3 && e2.__e(t3, u3.__v));
  };
  var P2 = typeof requestAnimationFrame == "function";
  function g2(n2) {
    var t3 = function() {
      clearTimeout(r3), P2 && cancelAnimationFrame(u3), setTimeout(n2);
    }, r3 = setTimeout(t3, 35), u3 = P2 && requestAnimationFrame(t3);
  }
  function k2(n2) {
    n2 != 1 && u2 == e2.requestAnimationFrame || ((u2 = e2.requestAnimationFrame) || g2)(O2);
  }
  function z2(n2) {
    var t3 = n2.__c;
    typeof t3 == "function" && (n2.__c = undefined, t3());
  }
  function B2(n2) {
    n2.__c = n2.__();
  }
  function C2(n2, t3) {
    return !n2 || n2.length != t3.length || t3.some(function(t4, r3) {
      return !o3(t4, n2[r3]);
    });
  }
  function D2(n2, t3) {
    return typeof t3 == "function" ? t3(n2) : t3;
  }

  // extensions/connect/client/userscript/src/local-log-preference.ts
  var KEY3 = "keewebx-userscript-local-log-enabled-v1";
  var writes = Promise.resolve();
  var localLogPreference = {
    async load() {
      try {
        await writes;
        return await GM.getValue(KEY3) === true;
      } catch {
        return false;
      }
    },
    save(enabled) {
      writes = writes.then(async () => {
        try {
          await GM.setValue(KEY3, enabled);
        } catch {}
      });
      return writes;
    }
  };

  // extensions/connect/client/userscript/src/app-receiver-log.ts
  var MARK2 = "keewebx-connect-observer-v1";
  var ATTRIBUTE = "data-kwx-connect-local-log";
  var UUID2 = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  var EVENTS = new Set(["main-discovery", "main-handoff", "main-enabled", "main-visible", "main-hidden", "main-page-show", "main-page-hide"]);
  var field2 = (value, key2) => {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(value, key2);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    } catch {
      return;
    }
  };
  function appLogRecording(enabled) {
    if (enabled)
      document.documentElement?.setAttribute(ATTRIBUTE, "true");
    else
      document.documentElement?.removeAttribute(ATTRIBUTE);
  }
  function mainReceiverLines(value) {
    if (!Array.isArray(value) || value.length > 100)
      return [];
    const lines = [];
    for (const item of value) {
      if (!item || typeof item !== "object")
        continue;
      const at = field2(item, "at"), event = field2(item, "event"), visible = field2(item, "visible");
      if (typeof at !== "number" || !Number.isFinite(at) || at < 0 || at > 8640000000000000 || typeof event !== "string" || !EVENTS.has(event) || typeof visible !== "boolean")
        continue;
      const safe = { event, visible };
      for (const key2 of ["traceId", "portId"]) {
        const id = field2(item, key2);
        if (typeof id === "string" && UUID2.test(id))
          safe[key2] = id;
      }
      const sentAt = field2(item, "sentAt");
      if (typeof sentAt === "number" && Number.isInteger(sentAt) && sentAt >= 0 && sentAt <= 8640000000000000)
        safe.sentAt = sentAt;
      const read = field2(item, "dataReadMs"), persisted = field2(item, "persisted");
      if (typeof read === "number" && Number.isFinite(read) && read >= 0 && read <= 3600000)
        safe.dataReadMs = read;
      if (typeof persisted === "boolean")
        safe.persisted = persisted;
      lines.push(`${new Date(at).toISOString().slice(11, 23)}Z ${JSON.stringify(safe)}`);
    }
    return lines;
  }
  function readMainReceiverLog() {
    if (document.documentElement?.getAttribute(ATTRIBUTE) !== "true")
      return Promise.resolve([]);
    const nonce = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (lines) => {
        clearTimeout(timer);
        window.removeEventListener("message", receive);
        resolve(lines);
      };
      const receive = (event) => {
        if (!event.isTrusted || !fromThisWindow(event) || event.origin !== location.origin || event.ports.length)
          return;
        const data = event.data;
        if (!data || data.marker !== MARK2 || data.kind !== "snapshot-reply" || data.nonce !== nonce)
          return;
        finish(mainReceiverLines(data.records));
      };
      const timer = setTimeout(() => finish([]), 300);
      window.addEventListener("message", receive);
      try {
        window.postMessage({ marker: MARK2, kind: "snapshot", nonce }, location.origin);
      } catch {
        finish([]);
      }
    });
  }

  // extensions/connect/client/userscript/src/local-connect-log.tsx
  var MAX_LINES = 300;
  function LocalConnectLog({ mode, snapshot }) {
    const [enabled, setEnabled] = s2(false);
    const [output, setOutput] = s2("");
    const [copied, setCopied] = s2(false);
    const lines = _2([]);
    const textarea = _2(null);
    const active = _2(false);
    const toggled = _2(false);
    y2(() => {
      let mounted = true;
      localLogPreference.load().then((saved) => {
        if (!mounted || toggled.current)
          return;
        active.current = saved;
        setEnabled(saved);
      });
      return () => {
        mounted = false;
        active.current = false;
      };
    }, []);
    y2(() => {
      if (mode !== "app")
        return;
      appLogRecording(enabled);
      return () => appLogRecording(false);
    }, [enabled, mode]);
    y2(() => {
      if (!enabled)
        return;
      const record = (data) => {
        if (!active.current)
          return;
        const safe = sanitizeData(data);
        if (!Object.keys(safe).length)
          return;
        lines.current.push(`${new Date().toISOString().slice(11, 23)}Z ${JSON.stringify(safe)}`);
        if (lines.current.length > MAX_LINES)
          lines.current.shift();
      };
      const visible = () => record({ ...snapshot(), visible: !document.hidden });
      const lifecycle = (event) => {
        const names = {
          focus: "page-focus",
          blur: "page-blur",
          pageshow: "page-show",
          pagehide: "page-hide",
          pointerdown: "page-interaction"
        };
        if (!event.isTrusted)
          return;
        record({
          ...snapshot(),
          event: names[event.type],
          visible: !document.hidden,
          ...event instanceof PageTransitionEvent ? { persisted: event.persisted } : {}
        });
      };
      visible();
      const stop = watchTransport(record);
      document.addEventListener("visibilitychange", visible);
      const events = ["focus", "blur", "pageshow", "pagehide", "pointerdown"];
      for (const event of events)
        window.addEventListener(event, lifecycle, true);
      return () => {
        stop();
        document.removeEventListener("visibilitychange", visible);
        for (const event of events)
          window.removeEventListener(event, lifecycle, true);
      };
    }, [enabled, snapshot]);
    const copy = async (event) => {
      if (!event.isTrusted || !active.current)
        return;
      const base = [
        `KeeWebX Connect ${CONNECT_VERSION} · ${mode} · local log`,
        `Current state ${JSON.stringify(sanitizeData({ ...snapshot(), visible: !document.hidden }))}`,
        ...lines.current
      ].join(`
`);
      const text = mode === "app" ? readMainReceiverLog().then((lines2) => base + `

App page receiver (local only)
` + (lines2.length ? lines2.join(`
`) : "No observer records available.")) : Promise.resolve(base);
      setOutput(base);
      setCopied(false);
      try {
        const copying = mode === "app" && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write ? navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((value2) => new Blob([value2], { type: "text/plain" })) })]) : navigator.clipboard.writeText(mode === "app" ? await text : base);
        const copied2 = copying.then(() => true, () => false);
        const value = await text;
        if (active.current)
          setOutput(value);
        if (!await copied2)
          throw new Error("Clipboard unavailable");
        if (active.current)
          setCopied(true);
      } catch {
        const value = await text;
        if (active.current) {
          setOutput(value);
          requestAnimationFrame(() => textarea.current?.select());
        }
      }
    };
    return /* @__PURE__ */ a2("details", {
      class: "kwx-connect__local-log",
      children: [
        /* @__PURE__ */ a2("summary", {
          children: "Connection log"
        }),
        /* @__PURE__ */ a2("label", {
          class: "kwx-connect__check-label",
          children: [
            /* @__PURE__ */ a2("input", {
              class: "kwx-connect__checkbox",
              type: "checkbox",
              checked: enabled,
              onChange: (event) => {
                if (!event.isTrusted)
                  return;
                toggled.current = true;
                active.current = event.currentTarget.checked;
                lines.current = [];
                setOutput("");
                setCopied(false);
                setEnabled(active.current);
                localLogPreference.save(active.current);
              }
            }),
            "Record local connection events"
          ]
        }),
        /* @__PURE__ */ a2("p", {
          class: "kwx-connect__note",
          children: "Your recording preference is saved for future tabs and reloads. This tab keeps the latest 300 events in memory until you turn logging off or reload. You can copy the log manually."
        }),
        enabled && /* @__PURE__ */ a2("button", {
          type: "button",
          class: "kwx-connect__button",
          onClick: copy,
          children: "Copy connection log"
        }),
        enabled && output && /* @__PURE__ */ a2($, {
          children: [
            /* @__PURE__ */ a2("p", {
              class: "kwx-connect__note",
              "aria-live": "polite",
              children: copied ? "Copied." : "You can also select and copy the text below."
            }),
            /* @__PURE__ */ a2("textarea", {
              class: "kwx-connect__log-text",
              "aria-label": "Local connection log",
              readOnly: true,
              rows: 5,
              ref: textarea,
              value: output
            })
          ]
        })
      ]
    });
  }

  // extensions/connect/client/userscript/src/connect-ui.ts
  function actionStates(mode) {
    return {
      save: { label: "Save address", hidden: mode !== "website" },
      open: { label: mode === "relay" ? "Open new KeeWebX" : "Reconnect to existing tab", hidden: mode === "app" },
      authorize: { label: "Authorize Connect", hidden: mode !== "app", variant: "primary" },
      return: { label: "Back to site", hidden: mode !== "relay", disabled: true, variant: "primary" },
      revoke: { label: mode === "relay" ? "Find app tabs again" : "Disconnect", hidden: mode === "website" },
      lookup: { label: "Find accounts", variant: "primary" },
      probe: { label: "Test connection", hidden: mode !== "website" },
      pair: { label: "Connect this tab", variant: "primary" },
      decline: { label: "Decline" }
    };
  }

  class ConnectUI {
    mode;
    host = document.createElement("div");
    shadow;
    view;
    settings;
    panel;
    panelStyle;
    appDrag;
    field;
    connectionPending = false;
    actions = new Map;
    selections = new Map;
    onClose = () => {};
    onSettingsOpen = () => {};
    onConfig = () => {};
    onOpen = (_event) => {};
    onAutoFillSingleChange = (_enabled) => {};
    connectionSnapshot = () => ({});
    constructor(mode, endpoint2) {
      this.mode = mode;
      this.host.id = "keewebx-userscript-connect";
      this.host.style.cssText = mode === "relay" ? "position:fixed;inset:0;display:grid;place-items:center;padding:16px;z-index:2147483647;" : "position:fixed;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));z-index:2147483647;";
      this.view = {
        mode,
        open: mode === "relay",
        launcherVisible: mode === "app",
        tab: mode === "website" ? "accounts" : "config",
        busy: false,
        status: "Initializing",
        message: "Not connected",
        address: endpoint2,
        addressReadOnly: mode !== "website",
        actions: actionStates(mode),
        accounts: [],
        version: `Connect ${CONNECT_VERSION}`,
        autoFillSingle: false,
        preferencePending: mode === "website",
        note: mode === "app" ? "Authorize this app once for all websites." : mode === "relay" ? "Confirm in the existing KeeWebX tab you want to use. No database is opened on this connection page." : "Keep your authorized KeeWebX tab open. If a temporary connection page opens, it closes automatically after connection."
      };
      if (mode === "app") {
        const inline = supportsInlineSettings();
        this.settings = document.createElement("div");
        mountAppSettings(this.settings, () => this.onSettingsOpen(), () => {
          if (inline)
            this.onClose();
        });
        if (inline) {
          this.paint();
          return;
        }
        this.appDrag = new ConnectLauncherDrag(this.host, () => this.place());
      }
      this.shadow = this.host.attachShadow({ mode: "closed" });
      if (mode === "relay")
        this.panelStyle = { position: "relative", inset: "auto", width: "min(420px,calc(100vw - 32px))", maxHeight: "calc(100dvh - 32px)", transform: "none" };
      document.body.append(this.host);
      this.paint();
      this.appDrag?.reposition();
      if (mode === "app" && this.panel)
        new ResizeObserver(() => this.place()).observe(this.panel);
      if (mode === "website") {
        const reposition = () => {
          if (this.field?.isConnected)
            this.place();
        };
        addEventListener("scroll", reposition, true);
        addEventListener("resize", reposition);
        visualViewport?.addEventListener("resize", reposition);
        visualViewport?.addEventListener("scroll", reposition);
        if (this.panel)
          new ResizeObserver(reposition).observe(this.panel);
      }
    }
    get address() {
      return this.view.address;
    }
    set address(address) {
      this.update({ address });
    }
    on(action, handler) {
      this.actions.set(action, handler);
    }
    action(action, patch) {
      this.update({ actions: { ...this.view.actions, [action]: { ...this.view.actions[action], ...patch } } });
    }
    isDisabled(action) {
      return !!this.view.actions[action].disabled || this.connectionPending && ["lookup", "probe", "open"].includes(action) || this.view.preferencePending && (action === "lookup" || action === "probe");
    }
    preparingConnection(pending) {
      if (pending === this.connectionPending)
        return;
      this.connectionPending = pending;
      this.paint();
    }
    preference(enabled, pending = false, error) {
      this.update({ autoFillSingle: enabled, preferencePending: pending, preferenceError: error });
    }
    show(tab = this.mode === "website" ? "accounts" : "config", open = true) {
      this.update({ tab, open });
      this.place();
    }
    hide() {
      this.update({ open: false });
      this.onClose();
    }
    pairing(origin) {
      this.update({ pairingOrigin: origin });
      if (origin !== undefined)
        this.show("config");
    }
    state(status, message2) {
      if (status !== this.view.status)
        transportEvent({ state: status });
      this.update({ status, message: message2 });
    }
    busy(busy) {
      this.update({ busy, actions: {
        ...this.view.actions,
        lookup: { ...this.view.actions.lookup, disabled: busy },
        probe: { ...this.view.actions.probe, disabled: busy }
      } });
    }
    clear() {
      this.selections.clear();
      this.update({ accounts: [], emptyMessage: undefined });
    }
    empty(message2) {
      this.selections.clear();
      this.update({ accounts: [], emptyMessage: message2 });
    }
    entry(index, title, username, select) {
      const id = String(index);
      this.selections.set(id, select);
      this.update({ accounts: [...this.view.accounts, { id, title, username }] });
    }
    anchor(field3) {
      if (this.mode !== "website")
        return;
      this.field = field3;
      this.update({ launcherVisible: !!field3 });
      if (!field3) {
        if (this.view.open) {
          transportEvent({ action: "anchor-lost" });
          this.hide();
        }
        return;
      }
      this.place();
    }
    update(patch) {
      this.view = { ...this.view, ...patch };
      this.paint();
    }
    dispatch = (action, event) => {
      if (!event.isTrusted || this.isDisabled(action))
        return;
      if (action !== "return" && action !== "pair" && action !== "decline")
        transportEvent({ action });
      this.actions.get(action)?.(event);
    };
    paint() {
      if (this.settings) {
        J(k(AppSettings, { state: this.view, onAction: this.dispatch }, !this.shadow && k(LocalConnectLog, { mode: "app", snapshot: this.readLogSnapshot })), this.settings);
      }
      if (!this.shadow)
        return;
      const state = this.connectionPending ? { ...this.view, busy: true, actions: {
        ...this.view.actions,
        lookup: { ...this.view.actions.lookup, disabled: true },
        probe: { ...this.view.actions.probe, disabled: true },
        open: { ...this.view.actions.open, disabled: true }
      } } : this.view;
      J(k($, null, k("style", null, connectStyles), k(ConnectPanel, {
        state,
        panelStyle: this.panelStyle,
        panelRef: this.panelRef,
        launcherRef: this.appDrag?.ref,
        connectionExtra: this.mode === "relay" ? undefined : k(LocalConnectLog, {
          mode: this.mode,
          snapshot: this.readLogSnapshot
        }),
        onAction: this.dispatch,
        onSelectAccount: (id, event) => {
          if (event.isTrusted && !this.view.busy && !this.connectionPending) {
            transportEvent({ action: "select-account" });
            this.selections.get(id)?.(event);
          }
        },
        onToggle: (event) => {
          if (!event.isTrusted)
            return;
          transportEvent({ action: this.view.open ? "panel-close" : "panel-open" });
          if (this.view.open)
            this.hide();
          else {
            this.show();
            this.onOpen(event);
          }
        },
        onClose: (event) => {
          if (event.isTrusted) {
            transportEvent({ action: "panel-close" });
            this.hide();
          }
        },
        onTab: (tab, event) => {
          if (event.isTrusted) {
            transportEvent({ action: tab });
            if (tab === "config")
              this.onConfig();
            this.show(tab);
          }
        },
        onAddressInput: (address, event) => {
          if (event.isTrusted)
            this.update({ address });
        },
        onAutoFillSingleChange: (enabled, event) => {
          if (event.isTrusted && !this.view.preferencePending) {
            transportEvent({ action: "preference" });
            this.onAutoFillSingleChange(enabled);
          }
        },
        onPanelKeyDown: (event) => {
          if (event.isTrusted && event.key === "Escape") {
            event.stopPropagation();
            transportEvent({ action: "escape" });
            this.hide();
          }
        }
      })), this.shadow);
    }
    readLogSnapshot = () => ({ ...this.connectionSnapshot(), state: this.view.status });
    panelRef = (element) => {
      this.panel = element ?? undefined;
    };
    place() {
      if (this.mode === "app") {
        if (!this.view.open)
          return;
        const rect2 = this.host.getBoundingClientRect();
        const vx2 = visualViewport?.offsetLeft || 0, vy2 = visualViewport?.offsetTop || 0;
        const vw2 = visualViewport?.width || innerWidth, vh2 = visualViewport?.height || innerHeight;
        const clamp2 = (n2, lo, hi) => Math.min(Math.max(n2, lo), Math.max(lo, hi));
        const width2 = Math.min(348, vw2 - 24);
        const desiredHeight = Math.max(this.panel?.offsetHeight || 0, (this.panel?.scrollHeight || 0) + 2, 310);
        const above = Math.max(0, rect2.top - vy2 - 24), below = Math.max(0, vy2 + vh2 - rect2.bottom - 24);
        const useAbove = above >= desiredHeight || above >= below;
        const maxHeight = useAbove ? above : below, height2 = Math.min(desiredHeight, maxHeight);
        const py2 = useAbove ? rect2.top - height2 - 12 : rect2.bottom + 12;
        const style2 = {
          position: "fixed",
          left: `${clamp2(rect2.right - width2, vx2 + 12, vx2 + vw2 - width2 - 12)}px`,
          top: `${clamp2(py2, vy2 + 12, vy2 + vh2 - height2 - 12)}px`,
          right: "auto",
          bottom: "auto",
          width: `${width2}px`,
          maxHeight: `${maxHeight}px`
        };
        if (JSON.stringify(style2) !== JSON.stringify(this.panelStyle)) {
          this.panelStyle = style2;
          this.paint();
        }
        return;
      }
      const field3 = this.field;
      if (this.mode !== "website" || !field3?.isConnected)
        return;
      const rect = field3.getBoundingClientRect();
      const vx = visualViewport?.offsetLeft || 0, vy = visualViewport?.offsetTop || 0;
      const vw = visualViewport?.width || innerWidth, vh = visualViewport?.height || innerHeight;
      const clamp = (n2, lo, hi) => Math.min(Math.max(n2, lo), Math.max(lo, hi));
      const x3 = clamp(rect.right + 50 <= vx + vw - 8 ? rect.right + 6 : rect.right - 46, vx + 8, vx + vw - 52);
      const y3 = clamp(rect.top + (rect.height - 44) / 2, vy + 8, vy + vh - 52);
      this.host.style.left = `${x3}px`;
      this.host.style.top = `${y3}px`;
      this.host.style.right = "auto";
      this.host.style.bottom = "auto";
      const width = Math.min(348, vw - 24), height = Math.min(this.panel?.offsetHeight || 310, vh - 24);
      const py = rect.bottom + 8 + height <= vy + vh - 8 ? rect.bottom + 8 : rect.top - height - 8;
      const style = {
        position: "fixed",
        left: `${clamp(rect.left, vx + 12, vx + vw - width - 12)}px`,
        top: `${clamp(py, vy + 12, vy + vh - height - 12)}px`,
        right: "auto",
        bottom: "auto",
        width: `${width}px`,
        maxHeight: `${Math.max(100, vh - 24)}px`
      };
      if (JSON.stringify(style) !== JSON.stringify(this.panelStyle)) {
        this.panelStyle = style;
        this.paint();
      }
    }
  }

  // extensions/connect/client/src/content/form-fill.ts
  function isVisible(el) {
    return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  }
  function findLoginInput() {
    const pass = [...document.querySelectorAll("input[type=password]")].find(isVisible);
    if (!pass) {
      return;
    }
    const inputs = [
      ...pass.form ? pass.form.querySelectorAll("input") : document.querySelectorAll("input")
    ];
    for (let ix = inputs.indexOf(pass) - 1;ix >= 0; ix--) {
      const candidate = inputs[ix];
      if (["text", "email", "tel", ""].includes(candidate.type) && isVisible(candidate)) {
        return candidate;
      }
    }
    return pass;
  }
  function setInputText(input, text) {
    const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (nativeValueSetter) {
      nativeValueSetter.call(input, text);
    } else {
      input.value = text;
    }
    input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: text, bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function getNextFormPasswordInput(input) {
    if (!input.form) {
      const inputs = [...document.querySelectorAll("input")];
      if (!inputs.includes(input)) {
        return;
      }
      for (let ix = inputs.indexOf(input) + 1;ix < inputs.length; ix++) {
        const nextInput = inputs[ix];
        if (nextInput.form) {
          return;
        }
        switch (nextInput.type) {
          case "password":
            return nextInput;
          case "checkbox":
          case "hidden":
            continue;
          default:
            return;
        }
      }
      return;
    }
    let found = false;
    for (const element of input.form.elements) {
      if (found) {
        if (element.tagName === "INPUT") {
          const inputEl = element;
          if (inputEl.type === "password") {
            return inputEl;
          }
        }
      }
      if (element === input) {
        found = true;
      }
    }
    return;
  }

  // extensions/connect/client/userscript/src/form-targets.ts
  function eligible(input) {
    return input instanceof HTMLInputElement && input.ownerDocument === document && input.isConnected && !input.matches(":disabled") && !input.readOnly && !input.closest('[inert],[aria-hidden="true"]') && isVisible(input) && ["password", "text", "email", "tel"].includes(input.type) && !/(?:^|\s)(?:new-password|one-time-code)(?:\s|$)/i.test(input.autocomplete);
  }
  function targets(anchor) {
    const input = eligible(anchor) ? anchor : findLoginInput();
    if (!eligible(input))
      throw new Error("Click a username or password field on this website first.");
    let user;
    let password;
    if (input.type === "password") {
      password = input;
      const fields = [...input.form ? input.form.querySelectorAll("input") : document.querySelectorAll("input")];
      user = fields.slice(0, fields.indexOf(input)).reverse().find((field3) => eligible(field3) && field3.type !== "password");
    } else {
      user = input;
      const next = getNextFormPasswordInput(input);
      if (next && !eligible(next))
        throw new Error("The password field in this form cannot be filled.");
      password = next;
      if (!password && input.type !== "email" && !/(?:^|\s)username(?:\s|$)/i.test(input.autocomplete)) {
        throw new Error("No login password field was found. Click the correct login field first.");
      }
    }
    return { href: location.href, user, password, userForm: user?.form, passwordForm: password?.form, userType: user?.type, passwordType: password?.type };
  }
  function assertTargets(target) {
    if (location.href !== target.href || target.user && (!eligible(target.user) || target.user.form !== target.userForm || target.user.type !== target.userType) || target.password && (!eligible(target.password) || target.password.form !== target.passwordForm || target.password.type !== target.passwordType)) {
      throw new Error("The login page or form changed. Select an account again.");
    }
  }
  function fill(target, values, assertLive = () => {}) {
    if (target.user && typeof values.user !== "string")
      throw new Error("KeeWebX did not return a username.");
    if (target.password && typeof values.password !== "string")
      throw new Error("KeeWebX did not return a password.");
    assertLive();
    assertTargets(target);
    if (target.user && typeof values.user === "string")
      setInputText(target.user, values.user);
    assertLive();
    assertTargets(target);
    if (target.password) {
      setInputText(target.password, values.password);
    }
  }

  // extensions/connect/client/userscript/src/login-fields.ts
  var username = /(?:^|\s)username(?:\s|$)/i;
  var loginContext = /(?:^|[^a-z])(?:log[\s_-]?in|sign[\s_-]?in|authenticate|authentication)(?:$|[^a-z])/i;
  var otherContext = /(?:^|[^a-z])(?:search|query|newsletter|subscribe|contact|otp|one[\s_-]?time[\s_-]?(?:code|password)|verification[\s_-]?code|sign[\s_-]?up|register|registration|create[\s_-]+(?:an?[\s_-]+)?account|(?:reset|forgot|new)[\s_-]?password)(?:$|[^a-z])/i;
  function visible(input) {
    if (input.closest("[hidden]"))
      return false;
    const rect = input.getBoundingClientRect();
    const viewport = window.visualViewport;
    let left = Math.max(rect.left, viewport?.offsetLeft ?? 0);
    let top = Math.max(rect.top, viewport?.offsetTop ?? 0);
    let right = Math.min(rect.right, (viewport?.offsetLeft ?? 0) + (viewport?.width ?? innerWidth));
    let bottom = Math.min(rect.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight));
    for (let element = input;element; element = element.parentElement) {
      const style = getComputedStyle(element);
      if (style.opacity === "0" || style.visibility === "collapse" || style.getPropertyValue("content-visibility") === "hidden")
        return false;
      if (element !== input && element !== document.body && element !== document.documentElement) {
        const clip = element.getBoundingClientRect();
        if (/^(?:auto|scroll|hidden|clip)$/.test(style.overflowX)) {
          left = Math.max(left, clip.left);
          right = Math.min(right, clip.right);
        }
        if (/^(?:auto|scroll|hidden|clip)$/.test(style.overflowY)) {
          top = Math.max(top, clip.top);
          bottom = Math.min(bottom, clip.bottom);
        }
      }
    }
    return right > left && bottom > top;
  }
  function context(element) {
    const attributes = ["id", "class", "name", "action", "aria-label"].map((name) => element.getAttribute(name) ?? "");
    for (const id of (element.getAttribute("aria-labelledby") ?? "").split(/\s+/)) {
      if (id)
        attributes.push(document.getElementById(id)?.textContent ?? "");
    }
    return attributes.join(" ").replace(/([a-z])([A-Z])/g, "$1 $2");
  }
  function emailLogin(input) {
    const scope = input.form ?? input.closest('section,dialog,[role="form"],[role="dialog"]') ?? input.parentElement;
    if (!scope || scope === document.body || scope === document.documentElement)
      return false;
    const hints = [context(input), context(scope), ...Array.from(input.labels ?? [], (label) => label.textContent ?? "")];
    for (const element of scope.querySelectorAll("h1,h2,h3,h4,h5,h6,legend,button")) {
      hints.push(element.textContent ?? "", context(element));
    }
    const text = hints.join(" ");
    return loginContext.test(text) && !otherContext.test(text);
  }
  function isLoginField(value) {
    if (!eligible(value) || !visible(value))
      return false;
    if (value.type === "password")
      return true;
    const scope = value.form ?? value.closest('section,dialog,[role="form"],[role="dialog"]') ?? value.parentElement;
    const hints = [context(value), ...Array.from(value.labels ?? [], (label) => label.textContent ?? "")].join(" ");
    if (otherContext.test(hints) || scope && scope !== document.body && scope !== document.documentElement && otherContext.test(context(scope)))
      return false;
    try {
      const target = targets(value);
      if (target.user !== value)
        return false;
      if (target.password) {
        return eligible(target.password) && visible(target.password) && targets(target.password).user === value;
      }
      return username.test(value.autocomplete) || value.type === "email" && emailLogin(value);
    } catch {
      return false;
    }
  }
  function watchLoginFields(onChange) {
    let selected;
    let geometry = "";
    let initialized = false;
    let stopped = false;
    let frame;
    const refresh = () => {
      frame = undefined;
      if (stopped)
        return;
      const focused = document.activeElement;
      const next = isLoginField(focused) ? focused : isLoginField(selected) ? selected : Array.from(document.querySelectorAll("input")).find(isLoginField);
      const rect = next?.getBoundingClientRect();
      const viewport2 = window.visualViewport;
      const position = rect ? [
        rect.left,
        rect.top,
        rect.width,
        rect.height,
        innerWidth,
        innerHeight,
        viewport2?.offsetLeft,
        viewport2?.offsetTop,
        viewport2?.width,
        viewport2?.height
      ].join(",") : "";
      if (!initialized || next !== selected || position !== geometry) {
        initialized = true;
        selected = next;
        geometry = position;
        onChange(next);
      }
    };
    const schedule = () => {
      if (!stopped && frame === undefined)
        frame = requestAnimationFrame(refresh);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const documentEvents = ["focusin", "focusout", "transitionend", "animationend", "load"];
    const windowEvents = ["resize", "scroll", "pageshow", "popstate", "hashchange"];
    for (const event of documentEvents)
      document.addEventListener(event, schedule, true);
    for (const event of windowEvents)
      window.addEventListener(event, schedule, true);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    const stop = () => {
      if (stopped)
        return;
      stopped = true;
      observer.disconnect();
      if (frame !== undefined)
        cancelAnimationFrame(frame);
      frame = undefined;
      for (const event of documentEvents)
        document.removeEventListener(event, schedule, true);
      for (const event of windowEvents)
        window.removeEventListener(event, schedule, true);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      selected = undefined;
    };
    try {
      refresh();
    } catch (error) {
      stop();
      throw error;
    }
    return stop;
  }

  // extensions/connect/client/src/common/connect-preferences.ts
  var defaultConnectPreferences = { autoFillSingle: false };
  function parseConnectPreferences(value) {
    const stored = value;
    return { autoFillSingle: stored?.autoFillSingle === true };
  }

  // extensions/connect/client/userscript/src/preferences.ts
  var KEY4 = "keewebx-userscript-connect-preferences-v1";
  var userscriptPreferences = {
    async load() {
      const stored = await managerCall(() => GM.getValue(KEY4), "Connect preferences");
      return parseConnectPreferences(stored ?? defaultConnectPreferences);
    },
    async save(preferences) {
      await managerCall(() => GM.setValue(KEY4, parseConnectPreferences(preferences)), "Saving Connect preferences");
    }
  };

  // extensions/connect/client/userscript/src/runtime-owner.ts
  var RUNTIME = Symbol.for("keewebx.connect.document-runtime.v1");
  function claimRuntime(scope, document2) {
    const current = scope[RUNTIME];
    if (current?.document === document2) {
      current.duplicate();
      return;
    }
    let handler = () => {};
    const owner = { document: document2, duplicate: () => handler() };
    Object.defineProperty(scope, RUNTIME, { value: owner, configurable: true });
    return { onDuplicate: (next) => {
      handler = next;
    } };
  }

  // extensions/connect/client/userscript/src/simple-connect.ts
  var VERSION = CONNECT_VERSION;
  var LOOKUP_BUDGET_MS = 30000;
  var runtime = { getVersion: () => VERSION, getMessage: (key2) => key2 === "errorAppReturnedError" ? "KeeWebX returned an error" : key2, allowDebug: false };
  var message2 = (error) => error instanceof Error ? error.message : String(error);
  var assertWebsiteScope = (features, origin) => {
    if (!features.features.includes("website-matching-v1") || features.websiteOrigin !== origin) {
      throw new Error("Save database changes and reload your existing KeeWebX tab to enable app-side account matching.");
    }
  };
  async function start() {
    if (window.top !== window || location.protocol !== "https:" || /\/connect-port(?:-poc)?\//.test(location.pathname))
      return;
    const owner = claimRuntime(globalThis, document);
    if (!owner)
      return;
    let endpoint2;
    try {
      endpoint2 = await managerCall(loadEndpoint);
    } catch {
      endpoint2 = new URL(DEFAULT_ENDPOINT);
    }
    if (location.origin === endpoint2.origin && location.pathname === new URL("connect.html", endpoint2).pathname && new URL(location.href).searchParams.get("kwx-native") === "1") {
      startConnector(endpoint2);
      return;
    }
    const app = resolveAppEndpoint(new URL(location.href), endpoint2);
    const ui = new ConnectUI(app ? "app" : "website", (app ?? endpoint2).href);
    if (app) {
      startAppAuthorization(ui, app, app.href === endpoint2.href, runtime);
      return;
    }
    let autoFillSingle = false;
    let connectionRevision = 0, pageAlive = true;
    let refreshing;
    let stopRouteWatching = () => {};
    const changeServer = (next) => {
      clean();
      forgetDirect(endpoint2);
      connector = undefined;
      endpoint2 = next;
      ui.address = next.href;
      watchRoute();
      register();
      ui.state("ReadyToConnect" /* ReadyToConnect */, "App server changed. Find accounts to continue.");
    };
    const refreshConnection = (force = false) => {
      if (refreshing && !force)
        return refreshing;
      const revision = ++connectionRevision;
      ui.preparingConnection(true);
      const work = (async () => {
        const saved = await managerCall(loadEndpoint);
        if (revision !== connectionRevision || !pageAlive)
          return;
        if (saved.href !== endpoint2.href)
          changeServer(saved);
        await prepareDirect(endpoint2);
      })().finally(() => {
        if (revision === connectionRevision && pageAlive) {
          refreshing = undefined;
          ui.preparingConnection(false);
        }
      });
      refreshing = work;
      return work;
    };
    const refreshForeground = () => {
      if (!pageAlive || document.hidden)
        return;
      refreshConnection(true).catch((error) => ui.state("Error" /* Error */, message2(error)));
    };
    const watchRoute = () => {
      stopRouteWatching();
      stopRouteWatching = watchApprovedRoute(endpoint2, () => {
        ++connectionRevision;
        refreshing = undefined;
        ui.preparingConnection(true);
        if (pageAlive && !document.hidden)
          refreshConnection(true).catch((error) => ui.state("Error" /* Error */, message2(error)));
      });
    };
    watchRoute();
    const stopServerWatching = watchEndpoint(refreshForeground);
    const preferencesReady = userscriptPreferences.load().then((preferences) => {
      autoFillSingle = preferences.autoFillSingle;
      ui.preference(autoFillSingle);
    }, () => ui.preference(false, false, "Preferences could not be loaded. Single-account fill is off."));
    ui.busy(true);
    ui.action("open", { disabled: true });
    ui.state("Connecting" /* Connecting */, "Loading saved Connect settings…");
    Promise.all([refreshConnection(), preferencesReady]).then(() => {
      ui.state("ReadyToConnect" /* ReadyToConnect */, "Ready. Find matching accounts or test the connection.");
    }, (error) => ui.state("Error" /* Error */, message2(error))).finally(() => {
      ui.busy(false);
      ui.action("open", { disabled: false });
    });
    addEventListener("focus", refreshForeground);
    let selected;
    let detected;
    let connector;
    let clientId;
    const register = () => {
      if (clientId)
        registerConnector(endpoint2, clientId, (peer) => {
          if (!connector || connector.closed) {
            connector = peer;
            ui.state("ReadyToConnect" /* ReadyToConnect */, "Connection page linked to this browser tab. Find accounts to continue.");
          }
        });
    };
    connectorTabId().then((id) => {
      clientId = id;
      register();
    }).catch((error) => ui.state("Error" /* Error */, message2(error)));
    let generation = 0, selecting = false;
    let operation;
    let pending;
    let current;
    const clean = () => {
      operation?.cancel();
      operation = undefined;
      generation++;
      pending?.dispose();
      pending = undefined;
      current?.rpc.dispose();
      current = undefined;
      selecting = false;
      ui.clear();
      ui.busy(false);
      ui.state("ReadyToConnect" /* ReadyToConnect */, "Connection test or lookup stopped. You can retry.");
    };
    const guard = (epoch) => {
      if (epoch !== generation)
        throw new Error("The operation was canceled. Find accounts again.");
    };
    const beginOperation = (stage, epoch) => {
      const active = new Operation(stage, LOOKUP_BUDGET_MS, (stage2) => {
        if (epoch === generation)
          ui.state("Connecting" /* Connecting */, stage2 + "…");
      }, (stage2) => {
        if (epoch !== generation)
          return;
        clean();
        ui.state("Error" /* Error */, `${stage2} timed out. Try Find accounts again.`);
      });
      operation = active;
      return active;
    };
    const wireTimeout = () => Math.min(15000, operation?.remainingMs ?? 15000);
    ui.onClose = clean;
    ui.onConfig = () => {
      if (pending)
        return;
      clean();
      ui.state("ReadyToConnect" /* ReadyToConnect */, "Your authorized KeeWebX tab is used on every website. Test the connection here.");
    };
    ui.on("save", async (event) => {
      if (!event.isTrusted)
        return;
      clean();
      const epoch = generation;
      try {
        const saved = await managerCall(() => saveEndpoint(ui.address));
        guard(epoch);
        if (saved.href !== endpoint2.href)
          changeServer(saved);
        const active = generation;
        await refreshConnection(true);
        guard(active);
        ui.state("ReadyToConnect" /* ReadyToConnect */, "Address saved. Authorize that KeeWebX tab once.");
      } catch (error) {
        if (epoch === generation)
          ui.state("Error" /* Error */, message2(error));
      }
    });
    ui.onAutoFillSingleChange = (enabled) => {
      clean();
      ui.preference(enabled, true);
      userscriptPreferences.save({ autoFillSingle: enabled }).then(() => {
        autoFillSingle = enabled;
        ui.preference(enabled);
      }, () => ui.preference(autoFillSingle, false, "Could not save this preference. Try again."));
    };
    ui.on("open", (event) => {
      if (event.isTrusted)
        testConnection(true);
    });
    const setup = () => {
      ui.show("config");
      ui.state("ReadyToConnect" /* ReadyToConnect */, "Authorize Connect once in your existing KeeWebX tab, then return here and find accounts.");
    };
    async function choose(entry, existingTask) {
      const active = current;
      if (!active || selecting)
        return;
      const epoch = generation;
      selecting = true;
      ui.busy(true);
      const task = existingTask ?? beginOperation("Checking account access", epoch);
      try {
        active.rpc.assertCurrent();
        assertTargets(active.target);
        await task.run("Checking account access", () => active.rpc.assertSelected());
        guard(epoch);
        if (location.origin !== active.origin)
          throw new Error("The website changed. Filling stopped.");
        const before = await task.run("Checking account access", () => active.protocol.features());
        guard(epoch);
        assertWebsiteScope(before, active.origin);
        if (before.locked || !before.canList || !before.paired)
          throw new Error("The database is locked or access was revoked. Unlock the existing KeeWebX tab.");
        const fields = [...active.target.user ? ["user"] : [], ...active.target.password ? ["password"] : []];
        const values = await task.run("Reading account details", () => active.protocol.getEntryFields(entry.handle, fields));
        guard(epoch);
        active.rpc.assertCurrent();
        assertTargets(active.target);
        const features = await task.run("Checking access before filling", () => active.protocol.features());
        guard(epoch);
        assertWebsiteScope(features, active.origin);
        if (current !== active || features.locked || !features.canList || !features.paired)
          throw new Error("The database or authorization changed. Filling stopped.");
        active.rpc.assertCurrent();
        assertTargets(active.target);
        await task.run("Checking access before filling", () => active.rpc.assertSelected());
        guard(epoch);
        task.assert();
        fill(active.target, values, () => {
          guard(epoch);
          active.rpc.assertCurrent();
          if (current !== active)
            throw new Error("The account selection is no longer valid.");
        });
        ui.hide();
        ui.state("Connected" /* Connected */, "Filled the account details. The form was not submitted.");
      } catch (error) {
        if (epoch === generation) {
          clean();
          ui.state("Error" /* Error */, `${task.stage}: ${message2(error)}`);
        }
      } finally {
        task.cancel();
        if (operation === task)
          operation = undefined;
        if (epoch === generation) {
          selecting = false;
          ui.busy(false);
        }
      }
    }
    const lookup = async (event) => {
      if (!event.isTrusted || ui.isDisabled("lookup") || selecting)
        return;
      clean();
      ui.busy(true);
      ui.state("Connecting" /* Connecting */, "Finding accounts in your authorized KeeWebX tab...");
      const epoch = generation;
      const task = beginOperation("Connecting to KeeWebX", epoch);
      let rpc;
      try {
        const anchor = isLoginField(selected) ? selected : isLoginField(detected) ? detected : undefined;
        if (!anchor)
          throw new Error("This login form changed. Focus its username or password field and try again.");
        const target = targets(anchor), origin = location.origin;
        const direct = openDirect(endpoint2, true);
        rpc = new NativeRpc(endpoint2, () => connector, (stage) => {
          if (epoch === generation)
            ui.state("Connecting" /* Connecting */, stage + "…");
        });
        pending = rpc;
        if (!direct && !await approvedRoute(endpoint2)) {
          guard(epoch);
          setup();
          return;
        }
        const keys = directCredentials(endpoint2) || await managerCall(() => identity());
        guard(epoch);
        let waitingForApp = false;
        await task.run("Connecting to KeeWebX", () => rpc.connect(task.deadline, (budgetMs) => {
          waitingForApp = true;
          return task.resetBudget(budgetMs);
        }, { waitForWebsite: isIOSUserscripts() }));
        guard(epoch);
        if (waitingForApp)
          task.resetBudget(LOOKUP_BUDGET_MS);
        const protocol = new ConnectProtocol({ request: (request) => rpc.call("wire", request, wireTimeout()) }, runtime);
        await task.run("Connecting to KeeWebX", () => protocol.ping());
        await task.run("Connecting to KeeWebX", () => protocol.changePublicKeys());
        if (!await task.run("Checking account access", () => protocol.pair(keys)))
          throw new Error("Authorize Connect once in your KeeWebX tab.");
        guard(epoch);
        const features = await task.run("Checking account access", () => protocol.features());
        guard(epoch);
        assertWebsiteScope(features, origin);
        if (features.locked)
          throw new Error("The database is locked. Unlock the existing KeeWebX tab.");
        if (!features.canList || !features.paired)
          throw new Error("Connect access was revoked. Authorize it again in KeeWebX.");
        const list = await task.run("Finding matching accounts", () => protocol.getEntries(undefined, undefined));
        guard(epoch);
        rpc.assertCurrent();
        assertTargets(target);
        if (list.locked)
          throw new Error("The database is locked.");
        const entries = list.suggested.slice(0, 10);
        current = { rpc, protocol, target, origin };
        pending = undefined;
        ui.clear();
        if (autoFillSingle && list.suggested.length === 1) {
          await choose(entries[0], task);
          return;
        }
        if (!entries.length)
          ui.empty("No matching accounts for this website.");
        entries.forEach((entry, index) => ui.entry(index, entry.title, entry.user, () => {
          choose(entry);
        }));
        ui.state("Connected" /* Connected */, entries.length ? `Found ${entries.length} matching account(s). Select one to fill.` : "Connected. No matching accounts found.");
        ui.show("accounts");
      } catch (error) {
        rpc?.dispose();
        if (epoch === generation) {
          clean();
          ui.state("Error" /* Error */, `${task.stage}: ${message2(error)}`);
        }
      } finally {
        task.cancel();
        if (operation === task)
          operation = undefined;
        if (epoch === generation)
          ui.busy(false);
      }
    };
    ui.on("lookup", lookup);
    ui.onOpen = (event) => {
      if (!event.isTrusted)
        return;
      if (isLoginField(selected) || isIOSUserscripts() && isLoginField(detected)) {
        lookup(event);
      } else if (isLoginField(detected) && !ui.isDisabled("probe")) {
        testConnection();
      }
    };
    const testConnection = async (recovery = false) => {
      clean();
      const epoch = generation;
      ui.busy(true);
      let stage = "Starting the connection test";
      let rpc;
      const startedAt = Date.now();
      let deadline = startedAt + 35000, waitingForApp = false;
      const progress = () => {
        if (epoch !== generation) {
          clearInterval(timer);
          return;
        }
        const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        if (Date.now() >= deadline) {
          clearInterval(timer);
          clean();
          ui.state("Error" /* Error */, `${stage} timed out. You can retry.`);
        } else
          ui.state("Connecting" /* Connecting */, `${stage}… (${elapsed}s)`);
      };
      const timer = setInterval(progress, 250);
      addEventListener("pageshow", progress);
      addEventListener("focus", progress);
      progress();
      try {
        const direct = openDirect(endpoint2, true, recovery);
        if (recovery && !direct) {
          if (!clientId)
            throw new Error("Connection settings are not ready. Reopen the panel and retry.");
          connector = openConnector(endpoint2, clientId, connector);
        }
        rpc = new NativeRpc(endpoint2, () => connector, (value) => {
          guard(epoch);
          stage = value;
          progress();
        }, recovery ? 5000 : 2000);
        pending = rpc;
        const started = performance.now();
        await rpc.connect(deadline, (budgetMs) => {
          guard(epoch);
          waitingForApp = true;
          return deadline = Date.now() + budgetMs;
        });
        guard(epoch);
        if (waitingForApp)
          deadline = Date.now() + 5000;
        stage = "Checking the KeeWebX reply";
        progress();
        guard(epoch);
        const result = await rpc.call("probe", undefined, 5000);
        guard(epoch);
        ui.state("Connected" /* Connected */, `Connected to the authorized KeeWebX tab (${Math.round(performance.now() - started)} ms; ${result.visibility}).`);
      } catch (error) {
        if (epoch === generation)
          ui.state("Error" /* Error */, message2(error));
      } finally {
        clearInterval(timer);
        removeEventListener("pageshow", progress);
        removeEventListener("focus", progress);
        rpc?.dispose();
        if (pending === rpc)
          pending = undefined;
        if (epoch === generation)
          ui.busy(false);
      }
    };
    ui.on("probe", (event) => {
      if (!event.isTrusted)
        return;
      testConnection();
    });
    document.addEventListener("focusin", (event) => {
      if (!event.isTrusted)
        return;
      const field3 = event.composedPath()[0];
      if (isLoginField(field3)) {
        selected = field3;
        ui.anchor(field3);
      }
    }, true);
    const observeFields = (field3) => {
      detected = field3;
      if (!isLoginField(selected))
        selected = undefined;
      ui.anchor(field3);
    };
    let stopWatching = watchLoginFields(observeFields);
    const invalidated = () => {
      if (current?.rpc.href !== undefined && current.rpc.href !== location.href || pending && pending.href !== location.href)
        clean();
    };
    addEventListener("popstate", invalidated);
    addEventListener("hashchange", invalidated);
    addEventListener("pagehide", (event) => {
      pageAlive = false;
      ++connectionRevision;
      refreshing = undefined;
      clean();
      stopWatching();
      if (!event.persisted) {
        stopRouteWatching();
        stopServerWatching();
      }
    });
    addEventListener("visibilitychange", () => {
      if (document.hidden && (!pending || selecting)) {
        clean();
        ui.state("ReadyToConnect" /* ReadyToConnect */, "Find accounts again when you return.");
      }
      if (!document.hidden)
        refreshForeground();
    });
    addEventListener("pageshow", (event) => {
      if (event.persisted) {
        pageAlive = true;
        clean();
        stopWatching = watchLoginFields(observeFields);
        refreshForeground();
      }
    });
  }
  start().catch((error) => console.warn("KeeWebX Connect initialization failed.", error instanceof Error ? error.name : "InitializationError"));
})();
