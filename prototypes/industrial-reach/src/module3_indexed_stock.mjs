/** Decode the binary PLY written by workplan_stock_mesh.indexed_stock_ply. */
const HEADER = /^ply\nformat binary_little_endian 1\.0\nelement vertex ([1-9]\d*)\nproperty double x\nproperty double y\nproperty double z\nelement face ([1-9]\d*)\nproperty list uchar uint vertex_indices\nend_header\n/;
const MAX_HEADER_BYTES = 256;
const VERTEX_BYTES = 3 * Float64Array.BYTES_PER_ELEMENT;
const FACE_BYTES = 1 + 3 * Uint32Array.BYTES_PER_ELEMENT;

export function decodeIndexedStockPly(input) {
  const bytes = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
  const header = HEADER.exec(new TextDecoder().decode(bytes.subarray(0, MAX_HEADER_BYTES)));
  if (!header) {
    throw new Error("Unsupported indexed stock PLY header");
  }
  const headerBytes = header[0].length;
  const vertexCount = Number(header[1]);
  const faceCount = Number(header[2]);
  const expectedBytes = headerBytes + vertexCount * VERTEX_BYTES + faceCount * FACE_BYTES;
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes !== bytes.byteLength) {
    throw new Error("Indexed stock PLY byte length does not match its element counts");
  }

  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const positions = new Float64Array(3 * vertexCount);
  let offset = headerBytes;
  for (let i = 0; i < positions.length; i++) {
    const value = data.getFloat64(offset, true);
    if (!Number.isFinite(value)) {
      throw new Error("Indexed stock PLY contains a non-finite coordinate");
    }
    positions[i] = value;
    offset += Float64Array.BYTES_PER_ELEMENT;
  }

  const indices = new Uint32Array(3 * faceCount);
  for (let i = 0; i < indices.length; i += 3) {
    if (data.getUint8(offset) !== 3) {
      throw new Error("Indexed stock PLY face must contain three indices for a triangle");
    }
    const a = data.getUint32(offset + 1, true);
    const b = data.getUint32(offset + 5, true);
    const c = data.getUint32(offset + 9, true);
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) {
      throw new Error("Indexed stock PLY face index is outside the vertex array");
    }
    if (a === b || b === c || c === a) {
      throw new Error("Indexed stock PLY face has a repeated index");
    }
    indices[i] = a;
    indices[i + 1] = b;
    indices[i + 2] = c;
    offset += FACE_BYTES;
  }
  return { positions, indices };
}

/**
 * Adapt a decoded mesh for ShadowView.View.updateBrep. Normals come from the
 * original winding. The float32 arrays are display buffers. Rounding can
 * collapse small edges, so keep the decoded mesh for topology and evidence.
 */
export function toShadowViewTriangles({ positions: source, indices }) {
  const positions = new Float32Array(indices.length * 3);
  const normals = new Float32Array(positions.length);
  for (let face = 0; face < indices.length; face += 3) {
    const a = 3 * indices[face];
    const b = 3 * indices[face + 1];
    const c = 3 * indices[face + 2];
    const abX = source[b] - source[a];
    const abY = source[b + 1] - source[a + 1];
    const abZ = source[b + 2] - source[a + 2];
    const acX = source[c] - source[a];
    const acY = source[c + 1] - source[a + 1];
    const acZ = source[c + 2] - source[a + 2];
    const nx = abY * acZ - abZ * acY;
    const ny = abZ * acX - abX * acZ;
    const nz = abX * acY - abY * acX;
    const length = Math.hypot(nx, ny, nz);
    if (!(length > 0) || !Number.isFinite(length)) {
      throw new Error(`Indexed stock PLY contains a degenerate triangle at face ${face / 3}`);
    }
    for (let corner = face; corner < face + 3; corner++) {
      const input = 3 * indices[corner];
      const output = 3 * corner;
      positions[output] = source[input];
      positions[output + 1] = source[input + 1];
      positions[output + 2] = source[input + 2];
      normals[output] = nx / length;
      normals[output + 1] = ny / length;
      normals[output + 2] = nz / length;
    }
  }
  return { positions, normals, indexed: { positions: source, indices } };
}
