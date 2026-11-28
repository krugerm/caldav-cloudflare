/** Raised by `decodeSegment` for a malformed percent-escape. */
export class BadHref extends Error {}

/**
 * Percent-encode a path segment, leaving the characters RFC 3986 allows in a
 * segment (pchar) as they are, so a client that PUT "abc@host.ics" sees the
 * same name back in every href. Escapes use uppercase hex; `lowercaseHex`
 * writes them in lowercase (`%c3%bc`) as stock Nextcloud does.
 */
export function encodeSegment(s: string, options: { lowercaseHex?: boolean } = {}): string {
  const encoded = encodeURIComponent(s).replace(/%(40|3A|2B|21|24|26|27|28|29|2A|2C|3B|3D)/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  return options.lowercaseHex ? encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()) : encoded;
}

/** Percent-decode one path segment; throws `BadHref` on a malformed escape. */
export function decodeSegment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new BadHref("bad percent-encoding");
  }
}

/**
 * The percent-decoded pathname of an href from a request body (absolute URL
 * or absolute path), or null when it can't be parsed or names another origin
 * than `base`.
 */
export function pathOf(value: string, base: string): string | null {
  let url: URL;
  let baseUrl: URL;
  try {
    baseUrl = new URL(base);
    url = new URL(value.trim(), baseUrl);
  } catch {
    return null;
  }
  if (url.origin !== baseUrl.origin) return null;
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
}
