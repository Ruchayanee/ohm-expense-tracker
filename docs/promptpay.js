// PromptPay QR for the pay button: builds the Thai QR Payment (EMVCo) text and draws it as a QR code,
// all in the browser with no network. The text follows the cafe POS (domain-core PromptPay.kt) so both
// produce the same QR for the same PromptPay ID and amount.
// The QR only fills in payee and amount in the banking app. It does not tell this app that money arrived:
// the transfer is recorded when the slip is attached.
(function (global) {
  "use strict";

  // ---- PromptPay payload (same rules as PromptPay.kt) ----

  function tlv(id, value) {
    return id + String(value.length).padStart(2, "0") + value;
  }

  // CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF), as EMVCo tag 63 requires.
  function crc16(text) {
    let crc = 0xffff;
    for (let i = 0; i < text.length; i += 1) {
      crc ^= (text.charCodeAt(i) & 0xff) << 8;
      for (let bit = 0; bit < 8; bit += 1) {
        crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
        crc &= 0xffff;
      }
    }
    return crc;
  }

  // Digits of a Thai mobile number (10 digits starting with 0) or a 13-digit national/tax ID, else null.
  function normalisePromptPayId(raw) {
    const digits = String(raw || "").replace(/\D/g, "");
    return (digits.length === 10 && digits.startsWith("0")) || digits.length === 13 ? digits : null;
  }

  function promptPayPayload(promptPayId, amountSatang) {
    const id = normalisePromptPayId(promptPayId);
    if (!id) throw new Error("PromptPay ID ต้องเป็นเบอร์มือถือ 10 หลัก หรือเลข 13 หลัก");
    const hasAmount = amountSatang !== null && amountSatang !== undefined;
    if (hasAmount && !(Number.isInteger(amountSatang) && amountSatang >= 1 && amountSatang <= 9999999999)) {
      throw new Error("amount out of range");
    }
    const account = id.length === 10 ? tlv("01", "0066" + id.slice(1)) : tlv("02", id);
    const amountText = hasAmount ? `${Math.floor(amountSatang / 100)}.${String(amountSatang % 100).padStart(2, "0")}` : "";
    const body = tlv("00", "01")
      + tlv("01", hasAmount ? "12" : "11")
      + tlv("29", tlv("00", "A000000677010111") + account)
      + tlv("58", "TH")
      + tlv("53", "764")
      + (hasAmount ? tlv("54", amountText) : "")
      + "6304";
    return body + crc16(body).toString(16).toUpperCase().padStart(4, "0");
  }

  // ---- QR code encoder: byte mode, error correction level M, versions 1-10 ----
  // Follows ISO/IEC 18004. Enough for a PromptPay payload (about 80 characters, version 5).

  const ECC_PER_BLOCK_M = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
  const BLOCKS_M = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  const MAX_VERSION = 10;

  function rawDataModules(version) {
    let result = (16 * version + 128) * version + 64;
    if (version >= 2) {
      const numAlign = Math.floor(version / 7) + 2;
      result -= (25 * numAlign - 10) * numAlign - 55;
      if (version >= 7) result -= 36;
    }
    return result;
  }

  function dataCodewords(version) {
    return Math.floor(rawDataModules(version) / 8) - ECC_PER_BLOCK_M[version] * BLOCKS_M[version];
  }

  function gfMultiply(x, y) {
    let z = 0;
    for (let i = 7; i >= 0; i -= 1) {
      z = (z << 1) ^ ((z >>> 7) * 0x11d);
      z ^= ((y >>> i) & 1) * x;
    }
    return z & 0xff;
  }

  function rsDivisor(degree) {
    const result = new Array(degree).fill(0);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i += 1) {
      for (let j = 0; j < result.length; j += 1) {
        result[j] = gfMultiply(result[j], root);
        if (j + 1 < result.length) result[j] ^= result[j + 1];
      }
      root = gfMultiply(root, 0x02);
    }
    return result;
  }

  function rsRemainder(data, divisor) {
    const result = divisor.map(() => 0);
    for (const byte of data) {
      const factor = byte ^ result.shift();
      result.push(0);
      divisor.forEach((coef, i) => {
        result[i] ^= gfMultiply(coef, factor);
      });
    }
    return result;
  }

  function utf8Bytes(text) {
    return Array.from(new TextEncoder().encode(text));
  }

  function encodeData(bytes) {
    for (let version = 1; version <= MAX_VERSION; version += 1) {
      const countBits = version <= 9 ? 8 : 16;
      const capacityBits = dataCodewords(version) * 8;
      if (4 + countBits + bytes.length * 8 > capacityBits) continue;

      const bits = [];
      const push = (value, length) => {
        for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
      };
      push(0b0100, 4);
      push(bytes.length, countBits);
      bytes.forEach((b) => push(b, 8));
      push(0, Math.min(4, capacityBits - bits.length));
      push(0, (8 - (bits.length % 8)) % 8);
      for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) push(pad, 8);

      const codewords = [];
      for (let i = 0; i < bits.length; i += 8) {
        codewords.push(bits.slice(i, i + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
      }
      return { version, codewords };
    }
    throw new Error("ข้อมูลยาวเกินกว่าจะสร้าง QR ได้");
  }

  function addEccAndInterleave(version, data) {
    const numBlocks = BLOCKS_M[version];
    const blockEccLen = ECC_PER_BLOCK_M[version];
    const rawCodewords = Math.floor(rawDataModules(version) / 8);
    const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
    const shortBlockLen = Math.floor(rawCodewords / numBlocks);
    const divisor = rsDivisor(blockEccLen);

    const blocks = [];
    for (let i = 0, k = 0; i < numBlocks; i += 1) {
      const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
      k += dat.length;
      const ecc = rsRemainder(dat, divisor);
      if (i < numShortBlocks) dat.push(0);
      blocks.push(dat.concat(ecc));
    }

    const result = [];
    for (let i = 0; i < blocks[0].length; i += 1) {
      blocks.forEach((block, j) => {
        if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) result.push(block[i]);
      });
    }
    return result;
  }

  function alignmentPositions(version) {
    if (version === 1) return [];
    const size = version * 4 + 17;
    const numAlign = Math.floor(version / 7) + 2;
    const step = Math.floor((version * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2;
    const result = [6];
    for (let pos = size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
    return result;
  }

  function getBit(value, i) {
    return ((value >>> i) & 1) !== 0;
  }

  const MASKS = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
  ];

  function buildMatrix(version, codewords, mask) {
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Array(size).fill(false));
    const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));
    const setFunction = (x, y, dark) => {
      modules[y][x] = dark;
      isFunction[y][x] = true;
    };

    for (let i = 0; i < size; i += 1) {
      setFunction(6, i, i % 2 === 0);
      setFunction(i, 6, i % 2 === 0);
    }

    const finder = (cx, cy) => {
      for (let dy = -4; dy <= 4; dy += 1) {
        for (let dx = -4; dx <= 4; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          const x = cx + dx;
          const y = cy + dy;
          if (x >= 0 && x < size && y >= 0 && y < size) setFunction(x, y, dist !== 2 && dist !== 4);
        }
      }
    };
    finder(3, 3);
    finder(size - 4, 3);
    finder(3, size - 4);

    const align = alignmentPositions(version);
    const last = align.length - 1;
    align.forEach((ay, i) => {
      align.forEach((ax, j) => {
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
        for (let dy = -2; dy <= 2; dy += 1) {
          for (let dx = -2; dx <= 2; dx += 1) setFunction(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      });
    });

    const drawFormat = (maskId) => {
      const data = (0 << 3) | maskId; // level M has format bits 00
      let rem = data;
      for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      const bits = ((data << 10) | rem) ^ 0x5412;
      for (let i = 0; i <= 5; i += 1) setFunction(8, i, getBit(bits, i));
      setFunction(8, 7, getBit(bits, 6));
      setFunction(8, 8, getBit(bits, 7));
      setFunction(7, 8, getBit(bits, 8));
      for (let i = 9; i < 15; i += 1) setFunction(14 - i, 8, getBit(bits, i));
      for (let i = 0; i < 8; i += 1) setFunction(size - 1 - i, 8, getBit(bits, i));
      for (let i = 8; i < 15; i += 1) setFunction(8, size - 15 + i, getBit(bits, i));
      setFunction(8, size - 8, true);
    };
    drawFormat(0); // reserve the format area before placing data

    if (version >= 7) {
      let rem = version;
      for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
      const bits = (version << 12) | rem;
      for (let i = 0; i < 18; i += 1) {
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setFunction(a, b, getBit(bits, i));
        setFunction(b, a, getBit(bits, i));
      }
    }

    let bitIndex = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert += 1) {
        for (let j = 0; j < 2; j += 1) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vert : vert;
          if (!isFunction[y][x] && bitIndex < codewords.length * 8) {
            modules[y][x] = getBit(codewords[bitIndex >>> 3], 7 - (bitIndex & 7));
            bitIndex += 1;
          }
        }
      }
    }

    const maskFn = MASKS[mask];
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (!isFunction[y][x] && maskFn(x, y)) modules[y][x] = !modules[y][x];
      }
    }
    drawFormat(mask);
    return modules;
  }

  // Simplified penalty (runs, 2x2 blocks, dark balance) to pick a mask that scans easily.
  // Any mask gives a valid QR; this only prefers a cleaner-looking one.
  function penalty(modules) {
    const size = modules.length;
    let score = 0;
    const runs = (get) => {
      for (let a = 0; a < size; a += 1) {
        let run = 1;
        for (let b = 1; b <= size; b += 1) {
          if (b < size && get(a, b) === get(a, b - 1)) {
            run += 1;
          } else {
            if (run >= 5) score += run - 2;
            run = 1;
          }
        }
      }
    };
    runs((y, x) => modules[y][x]);
    runs((x, y) => modules[y][x]);
    let dark = 0;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (modules[y][x]) dark += 1;
        if (x < size - 1 && y < size - 1) {
          const c = modules[y][x];
          if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) score += 3;
        }
      }
    }
    const total = size * size;
    score += Math.ceil(Math.abs(dark * 20 - total * 10) / total - 1) * 10;
    return score;
  }

  function encodeQr(text) {
    const { version, codewords } = encodeData(utf8Bytes(text));
    const all = addEccAndInterleave(version, codewords);
    let best = null;
    for (let mask = 0; mask < 8; mask += 1) {
      const modules = buildMatrix(version, all, mask);
      const score = penalty(modules);
      if (!best || score < best.score) best = { modules, score, mask };
    }
    return { version, mask: best.mask, size: best.modules.length, modules: best.modules };
  }

  // PNG data URL, black on white with the standard 4-module quiet zone, so it can be saved and scanned.
  function qrDataUrl(text, scale = 8) {
    const { size, modules } = encodeQr(text);
    const border = 4;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = (size + border * 2) * scale;
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#000000";
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (modules[y][x]) context.fillRect((x + border) * scale, (y + border) * scale, scale, scale);
      }
    }
    return canvas.toDataURL("image/png");
  }

  const api = { crc16, normalisePromptPayId, promptPayPayload, encodeQr, qrDataUrl };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.OhmPromptPay = api;
})(typeof window !== "undefined" ? window : globalThis);
