// Mirrors DSH's structural Zstandard frame scan so tests can assert frame boundaries.
export function splitZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== 0xFD2FB528) {
      throw new Error(`invalid zstd frame magic at byte ${offset}`)
    }
    offset += 4
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error('reserved frame header bit')
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    for (;;) {
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      if (((blockHeader >>> 1) & 3) === 3) throw new Error('reserved block type')
      offset += ((blockHeader >>> 1) & 3) === 1 ? 1 : blockHeader >>> 3
      if ((blockHeader & 1) !== 0) break
    }
    if (checksum) offset += 4
    if (offset > buffer.length) throw new Error('truncated frame')
    frames.push(buffer.subarray(start, offset))
  }
  return frames
}
