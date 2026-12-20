// Spreading a whole array into String.fromCharCode exceeds the engine's
// argument limit (about 120k in V8), so large MIDI files are converted in chunks.
const CHUNK_SIZE = 0x8000

/**
 * Converts a Uint8Array to a base64 encoded string
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binaryString = ""
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binaryString += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE))
  }
  return btoa(binaryString)
}

/**
 * Converts a base64 encoded string back to a Uint8Array
 */
export function base64ToUint8Array(base64: string): Uint8Array {
  const binaryString = atob(base64)
  const bytes = new Uint8Array(binaryString.length)
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i)
  }
  return bytes
}
