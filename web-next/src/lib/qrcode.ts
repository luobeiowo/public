// 纯本地 ISO/IEC 18004 QR Code 生成器（Byte Mode + EC Level L，Version 1..10）
// 绝不向任何外部接口发送口令或局域网 URL。

interface VersionSpec {
  version: number
  ecBytesPerBlock: number
  g1Blocks: number
  g1DataBytes: number
  g2Blocks: number
  g2DataBytes: number
  alignments: number[]
  versionBits: number | null
}

const VERSION_SPECS: VersionSpec[] = [
  { version: 1, ecBytesPerBlock: 7, g1Blocks: 1, g1DataBytes: 19, g2Blocks: 0, g2DataBytes: 0, alignments: [], versionBits: null },
  { version: 2, ecBytesPerBlock: 10, g1Blocks: 1, g1DataBytes: 34, g2Blocks: 0, g2DataBytes: 0, alignments: [6, 18], versionBits: null },
  { version: 3, ecBytesPerBlock: 15, g1Blocks: 1, g1DataBytes: 55, g2Blocks: 0, g2DataBytes: 0, alignments: [6, 22], versionBits: null },
  { version: 4, ecBytesPerBlock: 20, g1Blocks: 1, g1DataBytes: 80, g2Blocks: 0, g2DataBytes: 0, alignments: [6, 26], versionBits: null },
  { version: 5, ecBytesPerBlock: 26, g1Blocks: 1, g1DataBytes: 108, g2Blocks: 0, g2DataBytes: 0, alignments: [6, 30], versionBits: null },
  { version: 6, ecBytesPerBlock: 18, g1Blocks: 2, g1DataBytes: 68, g2Blocks: 0, g2DataBytes: 0, alignments: [6, 34], versionBits: null },
  { version: 7, ecBytesPerBlock: 20, g1Blocks: 2, g1DataBytes: 78, g2Blocks: 0, g2DataBytes: 0, alignments: [6, 22, 38], versionBits: 0x07c94 },
  { version: 8, ecBytesPerBlock: 24, g1Blocks: 2, g1DataBytes: 97, g2Blocks: 0, g2DataBytes: 0, alignments: [6, 24, 42], versionBits: 0x085bc },
  { version: 9, ecBytesPerBlock: 30, g1Blocks: 2, g1DataBytes: 116, g2Blocks: 0, g2DataBytes: 0, alignments: [6, 26, 46], versionBits: 0x09a99 },
  { version: 10, ecBytesPerBlock: 18, g1Blocks: 2, g1DataBytes: 68, g2Blocks: 2, g2DataBytes: 69, alignments: [6, 28, 50], versionBits: 0x0a4d3 },
]

// EC Level L + Mask 0..7 对应的 15-bit Format Info
const FORMAT_INFO_L = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function buildGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function computeEcBytes(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = buildGeneratorPoly(ecCount)
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    rem.copyWithin(0, 1)
    rem[ecCount - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor)
      }
    }
  }
  return rem
}

function encodeDataBits(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalDataBytes = spec.g1Blocks * spec.g1DataBytes + spec.g2Blocks * spec.g2DataBytes
  const countBits = spec.version >= 10 ? 16 : 8
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >> i) & 1)
    }
  }

  pushBits(0b0100, 4) // Byte mode
  pushBits(bytes.length, countBits)
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8)
  }

  const maxBits = totalDataBytes * 8
  const terminator = Math.min(4, maxBits - bits.length)
  for (let i = 0; i < terminator; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(totalDataBytes)
  for (let i = 0; i < bits.length / 8; i++) {
    let b = 0
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bits[i * 8 + j]
    }
    out[i] = b
  }
  let padIdx = 0
  for (let i = bits.length / 8; i < totalDataBytes; i++) {
    out[i] = padIdx % 2 === 0 ? 0xec : 0x11
    padIdx += 1
  }
  return out
}

function interleaveCodewords(dataBytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0

  for (let b = 0; b < spec.g1Blocks; b++) {
    const slice = dataBytes.subarray(offset, offset + spec.g1DataBytes)
    dataBlocks.push(slice)
    ecBlocks.push(computeEcBytes(slice, spec.ecBytesPerBlock))
    offset += spec.g1DataBytes
  }
  for (let b = 0; b < spec.g2Blocks; b++) {
    const slice = dataBytes.subarray(offset, offset + spec.g2DataBytes)
    dataBlocks.push(slice)
    ecBlocks.push(computeEcBytes(slice, spec.ecBytesPerBlock))
    offset += spec.g2DataBytes
  }

  const maxDataLen = Math.max(spec.g1DataBytes, spec.g2DataBytes)
  const totalBytes = dataBytes.length + (spec.g1Blocks + spec.g2Blocks) * spec.ecBytesPerBlock
  const result = new Uint8Array(totalBytes)
  let ptr = 0

  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) result[ptr++] = blk[i]
    }
  }
  for (let i = 0; i < spec.ecBytesPerBlock; i++) {
    for (const ec of ecBlocks) {
      result[ptr++] = ec[i]
    }
  }
  return result
}

function createFunctionGrid(spec: VersionSpec) {
  const size = spec.version * 4 + 17
  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false))

  const setFunc = (r: number, c: number, val: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r][c] = val
      isFunc[r][c] = true
    }
  }

  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr
        const c = left + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFunc(r, c, inOuter && (onBorder || inCore))
      }
    }
  }

  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  for (const ar of spec.alignments) {
    for (const ac of spec.alignments) {
      const overlapsFinder =
        (ar <= 8 && ac <= 8) || (ar <= 8 && ac >= size - 9) || (ar >= size - 9 && ac <= 8)
      if (overlapsFinder) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const val = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
          setFunc(ar + dr, ac + dc, val)
        }
      }
    }
  }

  setFunc(size - 8, 8, true)

  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      isFunc[8][i] = true
      isFunc[i][8] = true
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = true
    if (i < 7) isFunc[size - 1 - i][8] = true
  }

  if (spec.versionBits !== null) {
    for (let i = 0; i < 18; i++) {
      const bit = ((spec.versionBits >> i) & 1) === 1
      const a = Math.floor(i / 3)
      const b = size - 11 + (i % 3)
      setFunc(a, b, bit)
      setFunc(b, a, bit)
    }
  }

  return { size, modules, isFunc }
}

function applyFormatInfo(modules: boolean[][], size: number, maskIdx: number) {
  const bits = FORMAT_INFO_L[maskIdx]
  for (let i = 0; i < 15; i++) {
    const val = ((bits >> i) & 1) === 1
    if (i < 6) modules[i][8] = val
    else if (i < 8) modules[i + 1][8] = val
    else modules[size - 15 + i][8] = val

    if (i < 8) modules[8][size - 1 - i] = val
    else if (i < 9) modules[8][15 - i] = val
    else modules[8][14 - i] = val
  }
}

function maskBit(maskIdx: number, r: number, c: number): boolean {
  switch (maskIdx) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function computePenalty(modules: boolean[][], size: number): number {
  let penalty = 0
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0]
    let runLen = 1
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen += 1
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5)
        runColor = modules[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5)
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c]
    let runLen = 1
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen += 1
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5)
        runColor = modules[r][c]
        runLen = 1
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5)
  }
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c]
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3
      }
    }
  }
  let dark = 0
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) dark += 1
    }
  }
  const pct = (dark * 100) / (size * size)
  penalty += Math.floor(Math.abs(pct - 50) / 5) * 10
  return penalty
}

export function generateQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const spec = VERSION_SPECS.find((s) => {
    const cap = s.g1Blocks * s.g1DataBytes + s.g2Blocks * s.g2DataBytes
    const headerBits = 4 + (s.version >= 10 ? 16 : 8)
    return Math.ceil((headerBits + bytes.length * 8) / 8) <= cap
  })
  if (!spec) {
    throw new Error('二维码内容过长，超出 Version 10-L 容量')
  }

  const dataBytes = encodeDataBits(bytes, spec)
  const codewords = interleaveCodewords(dataBytes, spec)
  const { size, modules: baseModules, isFunc } = createFunctionGrid(spec)

  let bitIdx = 0
  const totalBits = codewords.length * 8
  let dirUp = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step++) {
      const r = dirUp ? size - 1 - step : step
      for (let colOffset = 0; colOffset < 2; colOffset++) {
        const c = right - colOffset
        if (!isFunc[r][c]) {
          let bit = false
          if (bitIdx < totalBits) {
            bit = ((codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) === 1
            bitIdx += 1
          }
          baseModules[r][c] = bit
        }
      }
    }
    dirUp = !dirUp
  }

  let bestMask = 0
  let bestPenalty = Number.POSITIVE_INFINITY
  let bestGrid = baseModules
  for (let m = 0; m < 8; m++) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) => (isFunc[r][c] ? val : val !== maskBit(m, r, c)))
    )
    applyFormatInfo(candidate, size, m)
    const p = computePenalty(candidate, size)
    if (p < bestPenalty) {
      bestPenalty = p
      bestMask = m
      bestGrid = candidate
    }
  }
  applyFormatInfo(bestGrid, size, bestMask)
  return bestGrid
}

export function qrMatrixToSvgPath(matrix: boolean[][], quietZone = 2): { size: number; path: string } {
  const n = matrix.length
  const size = n + quietZone * 2
  const parts: string[] = []
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`)
      }
    }
  }
  return { size, path: parts.join('') }
}
