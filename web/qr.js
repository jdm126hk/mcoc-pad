/**
 * Lightweight, zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte mode, EC Level L, Versions 1-6).
 * Handles local LAN URLs up to 134 UTF-8 bytes completely offline.
 */
window.MCOCQR = (() => {
  "use strict";

  // Version parameters for EC Level L (single block for V1-V5, 2 blocks for V6)
  const VERSIONS = [
    null,
    { size: 21, dataBytes: 19, ecPerBlock: 7,  blocks: 1, align: [] },
    { size: 25, dataBytes: 34, ecPerBlock: 10, blocks: 1, align: [6, 18] },
    { size: 29, dataBytes: 55, ecPerBlock: 15, blocks: 1, align: [6, 22] },
    { size: 33, dataBytes: 80, ecPerBlock: 20, blocks: 1, align: [6, 26] },
    { size: 37, dataBytes: 108, ecPerBlock: 26, blocks: 1, align: [6, 30] },
    { size: 41, dataBytes: 136, ecPerBlock: 18, blocks: 2, align: [6, 34] },
  ];

  // GF(256) with primitive polynomial 0x11d
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) {
      GF_EXP[i] = GF_EXP[i - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      rem.copyWithin(0, 1);
      rem[ecLen - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecLen; j++) {
          rem[j] ^= gfMul(gen[j + 1], factor);
        }
      }
    }
    return rem;
  }

  function encodeCodewords(text) {
    const bytes = new TextEncoder().encode(text);
    let ver = 0;
    for (let v = 1; v < VERSIONS.length; v++) {
      if (bytes.length + 2 <= VERSIONS[v].dataBytes) {
        ver = v;
        break;
      }
    }
    if (!ver) throw new Error("URL too long for QR V1-6");

    const spec = VERSIONS[ver];
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };

    // Byte mode indicator (0100) + 8-bit char count (valid for V1-V9)
    pushBits(0b0100, 4);
    pushBits(bytes.length, 8);
    for (const b of bytes) pushBits(b, 8);

    // Terminator (up to 4 zeros)
    const maxBits = spec.dataBytes * 8;
    const termLen = Math.min(4, maxBits - bits.length);
    pushBits(0, termLen);

    // Pad to byte boundary
    while (bits.length % 8 !== 0) bits.push(0);

    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      data.push(byte);
    }

    // Pad bytes 0xEC, 0x11 alternating
    const pads = [0xec, 0x11];
    let p = 0;
    while (data.length < spec.dataBytes) {
      data.push(pads[p & 1]);
      p++;
    }

    // Split into blocks & compute Reed-Solomon EC
    const blockSize = Math.floor(spec.dataBytes / spec.blocks);
    const dataBlocks = [];
    const ecBlocks = [];
    for (let b = 0; b < spec.blocks; b++) {
      const slice = data.slice(b * blockSize, (b + 1) * blockSize);
      dataBlocks.push(slice);
      ecBlocks.push(rsEncode(slice, spec.ecPerBlock));
    }

    const codewords = [];
    for (let i = 0; i < blockSize; i++) {
      for (let b = 0; b < spec.blocks; b++) codewords.push(dataBlocks[b][i]);
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
      for (let b = 0; b < spec.blocks; b++) codewords.push(ecBlocks[b][i]);
    }
    return { ver, spec, codewords };
  }

  function buildMatrix(text) {
    const { spec, codewords } = encodeCodewords(text);
    const n = spec.size;
    // -1 = empty, 0 = white, 1 = black
    const grid = Array.from({ length: n }, () => new Int8Array(n).fill(-1));
    const isFunc = Array.from({ length: n }, () => new Uint8Array(n));

    const setFunc = (r, c, val) => {
      if (r >= 0 && r < n && c >= 0 && c < n) {
        grid[r][c] = val;
        isFunc[r][c] = 1;
      }
    };

    // Finder patterns + separators
    const placeFinder = (row, col) => {
      for (let r = -1; r <= 7; r++) {
        for (let c = -1; c <= 7; c++) {
          const rr = row + r;
          const cc = col + c;
          if (rr < 0 || rr >= n || cc < 0 || cc >= n) continue;
          const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
          const dark = inside && (
            r === 0 || r === 6 || c === 0 || c === 6 ||
            (r >= 2 && r <= 4 && c >= 2 && c <= 4)
          );
          setFunc(rr, cc, dark ? 1 : 0);
        }
      }
    };

    placeFinder(0, 0);
    placeFinder(0, n - 7);
    placeFinder(n - 7, 0);

    // Alignment patterns
    for (const r of spec.align) {
      for (const c of spec.align) {
        if (isFunc[r][c]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setFunc(r + dr, c + dc, dark ? 1 : 0);
          }
        }
      }
    }

    // Timing patterns
    for (let i = 8; i < n - 8; i++) {
      const bit = (i & 1) === 0 ? 1 : 0;
      if (!isFunc[6][i]) setFunc(6, i, bit);
      if (!isFunc[i][6]) setFunc(i, 6, bit);
    }

    // Dark module + reserve format info areas
    setFunc(n - 8, 8, 1);
    for (let i = 0; i < 9; i++) {
      if (!isFunc[8][i]) setFunc(8, i, 0);
      if (!isFunc[i][8]) setFunc(i, 8, 0);
    }
    for (let i = 0; i < 8; i++) {
      if (!isFunc[8][n - 1 - i]) setFunc(8, n - 1 - i, 0);
      if (!isFunc[n - 1 - i][8]) setFunc(n - 1 - i, 8, 0);
    }

    // Place data bits in zig-zag columns
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;

    for (let col = n - 1; col >= 1; col -= 2) {
      if (col === 6) col--;
      for (let i = 0; i < n; i++) {
        const row = upward ? n - 1 - i : i;
        for (let dx = 0; dx < 2; dx++) {
          const cc = col - dx;
          if (!isFunc[row][cc]) {
            let bit = 0;
            if (bitIdx < totalBits) {
              bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
              bitIdx++;
            }
            // Apply mask pattern 0: (row + col) % 2 === 0
            if (((row + cc) & 1) === 0) bit ^= 1;
            grid[row][cc] = bit;
          }
        }
      }
      upward = !upward;
    }

    // Format info for EC Level L (01) + Mask 0 (000) -> 15-bit BCH + XOR mask 0x5412 = 0x77C4
    // Bits MSB->LSB (bit 14 down to bit 0): 111011111000100
    const formatBits = 0b111011111000100;
    const fBit = (i) => (formatBits >>> i) & 1;

    // Copy 1 (around top-left)
    const coords1 = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const [r, c] = coords1[i];
      grid[r][c] = fBit(14 - i);
    }

    // Copy 2 (bottom-left vertical + top-right horizontal)
    for (let i = 0; i < 7; i++) {
      grid[n - 1 - i][8] = fBit(14 - i);
    }
    for (let i = 7; i < 15; i++) {
      grid[8][n - 15 + i] = fBit(14 - i);
    }

    return grid;
  }

  function renderSVG(text, quietZone = 4) {
    const grid = buildMatrix(text);
    const n = grid.length;
    const total = n + quietZone * 2;
    let d = "";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (grid[r][c] === 1) {
          d += `M${c + quietZone},${r + quietZone}h1v1h-1z`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR Code for ${text}"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${d}" fill="#0e1014"/></svg>`;
  }

  return { renderSVG, buildMatrix };
})();
