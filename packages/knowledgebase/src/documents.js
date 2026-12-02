/**
 * Rules for preserved source documents, shared by staff uploads (API) and
 * automated retrieval (ingestion worker).
 */

/** Media types accepted for preserved source documents. `inline`: safe to display in the browser (sandboxed). */
export const DOCUMENT_TYPES = Object.freeze({
  'application/pdf': { inline: true },
  'text/plain': { inline: true },
  'application/json': { inline: true },
  'text/csv': { inline: true },
  'text/html': { inline: false },
  'application/xml': { inline: false },
  'text/xml': { inline: false },
  'application/msword': { inline: false },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { inline: false },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { inline: false },
});

/** Lower-cased media type without parameters, e.g. "Text/HTML; charset=utf-8" → "text/html". */
export function parseMediaType(header) {
  return String(header ?? '').split(';')[0].trim().toLowerCase();
}

/**
 * Check that bytes plausibly match their declared type. Returns an error
 * message, or null when acceptable.
 */
export function checkDocumentBytes(mediaType, buffer) {
  if (buffer.length === 0) return 'The document is empty.';
  if (mediaType === 'application/pdf' && buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return 'The file is not a PDF document.';
  }
  if (mediaType === 'application/json') {
    try {
      JSON.parse(buffer.toString('utf8'));
    } catch {
      return 'The document is not valid JSON.';
    }
  }
  return null;
}
