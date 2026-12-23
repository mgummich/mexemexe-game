import { MAX_NAME_LENGTH } from '../src/net/protocol';

/**
 * The same shape the client's input sanitizer accepts: letters, digits and single spaces.
 * Duplicated on the server because a hostile client can skip the client entirely; control
 * characters, bidi overrides, zero-width joiners and markup have no place in a seat row
 * (THREAT_MODEL.md TM-20). NFC first, so a combining sequence is composed before it is measured
 * and cut. Empty after sanitizing falls back to the seat's own label.
 */
export function displayName(name: string, seat: number): string {
  // Code points, not UTF-16 units: an astral letter must not be cut into a lone surrogate.
  const sanitized = Array.from(
    name
      .normalize('NFC')
      .replace(/[^\p{L}\p{N} ]/gu, '')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, MAX_NAME_LENGTH)
    .join('');
  return sanitized || `Player ${seat + 1}`;
}
