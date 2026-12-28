/**
 * Generates an RFC 4122 v4 UUID safely across both secure contexts (HTTPS/localhost)
 * and plain-HTTP intranet deployments where `crypto.randomUUID` is unavailable.
 */
export function createClientUuid(): string {
  const cryptoObj = globalThis.crypto;
  if (typeof cryptoObj?.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  if (typeof cryptoObj?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    let hex = '';
    for (let index = 0; index < bytes.length; index += 1) {
      hex += bytes[index]!.toString(16).padStart(2, '0');
    }
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, char => {
    const randomNibble = Math.floor(Math.random() * 16);
    const nibble = char === 'x' ? randomNibble : (randomNibble & 0x3) | 0x8;
    return nibble.toString(16);
  });
}
