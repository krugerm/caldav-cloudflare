import { DEFAULT_PREFIXES, NS, XML_DECLARATION, d, declarations, namespacePrefixes, parseClark, serialize, writeElement, type PrefixMap, type XNode } from "./xml";

const STATUS_TEXT: Record<number, string> = {
  200: "OK",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  412: "Precondition Failed",
  424: "Failed Dependency",
  507: "Insufficient Storage",
};

export const statusLine = (code: number) => `HTTP/1.1 ${code} ${STATUS_TEXT[code] ?? ""}`.trimEnd();

/** A property's value: child elements, text, or (for a dead property) the stored element itself. */
export type PropValue = XNode[] | string | XNode;

export type PropResult = { key: string; value: PropValue } | { key: string; missing: true };

/** The <prop> child for one property: its value, or an empty element when reporting a name or status only. */
export function propNode(key: string, value?: PropValue): XNode {
  const { ns, name } = parseClark(key);
  if (value === undefined) return { ns, name };
  if (typeof value === "string") return { ns, name, text: value };
  if (Array.isArray(value)) return { ns, name, children: value };
  // a dead property: the stored fragment is the whole property element
  return value.raw !== undefined ? value : { ns, name, children: [value] };
}

/** Group property results into propstat elements: found (200) and missing (404). */
export function propstats(results: PropResult[]): XNode[] {
  const found = results.filter((r): r is Extract<PropResult, { value: unknown }> => "value" in r);
  const missing = results.filter((r) => "missing" in r);
  const out: XNode[] = [];
  if (found.length) out.push(d("propstat", [d("prop", found.map((r) => propNode(r.key, r.value))), d("status", statusLine(200))]));
  if (missing.length) out.push(d("propstat", [d("prop", missing.map((r) => propNode(r.key))), d("status", statusLine(404))]));
  // RFC 4918 §14.24: a response carries a status or at least one propstat, even when no properties were asked for
  if (out.length === 0) out.push(d("propstat", [d("prop"), d("status", statusLine(200))]));
  return out;
}

/** A <response> for `href` holding the outcome of `lookup` for each key, then `extra`. */
export async function propResponse(
  href: string,
  keys: string[],
  lookup: (key: string) => PropResult | Promise<PropResult>,
  extra: PropResult[] = [],
): Promise<XNode> {
  const results = [...(await Promise.all(keys.map((k) => lookup(k)))), ...extra];
  return d("response", [d("href", href), ...propstats(results)]);
}

export const statusResponse = (href: string, code: number) => d("response", [d("href", href), d("status", statusLine(code))]);

export const multistatus = (responses: XNode[], extra: XNode[] = []): XNode => ({ ns: NS.DAV, name: "multistatus", children: [...responses, ...extra] });

/** An XML response (207 unless `status` says otherwise) for `root`, serialised with the `known` prefixes. */
export function multistatusResponse(
  root: XNode,
  opts: { status?: number; headers?: Record<string, string>; known?: PrefixMap } = {},
): Response {
  return new Response(serialize(root, opts.known ?? DEFAULT_PREFIXES), {
    status: opts.status ?? 207,
    headers: { "Content-Type": "application/xml; charset=utf-8", ...opts.headers },
  });
}

/** Text is handed to the stream in pieces of about this many characters. */
const STREAM_PIECE = 64 * 1024;

/**
 * A 207 multistatus of `head`, then `parts`, then `tail`, written as the
 * client reads it: the stream is pull-based, so a slow client holds back the
 * producer and no output queues up in memory (D-025). The bytes equal
 * `serialize(multistatus([...head, ...parts], tail))` as long as every
 * namespace appears in the head, the parts up to and including the first one
 * with a propstat, or the tail. A namespace first used later is declared on
 * the element that uses it.
 *
 * The parts up to the first one with a propstat are produced before the
 * response exists, so an error there is an ordinary HTTP error. A later error
 * can only abort the stream.
 */
export async function streamMultistatus(
  head: XNode[],
  parts: AsyncIterable<XNode>,
  tail: XNode[] = [],
  known: PrefixMap = DEFAULT_PREFIXES,
): Promise<Response> {
  const it = parts[Symbol.asyncIterator]();
  // Status-only responses (404s) carry only DAV:, so hold them back until the first
  // response with a propstat, which names every requested property's namespace.
  const leading: XNode[] = [];
  for (;;) {
    const next = await it.next();
    if (next.done) return multistatusResponse(multistatus([...head, ...leading], tail), { known });
    leading.push(next.value);
    if (next.value.children?.some((ch) => ch.ns === NS.DAV && ch.name === "propstat")) break;
  }

  const prefixes = namespacePrefixes(multistatus([...head, ...leading], tail), known);
  const tag = `${prefixes.get(NS.DAV)}:multistatus`;
  const encoder = new TextEncoder();
  let pending: string | null = `${XML_DECLARATION}<${tag}${declarations(prefixes)}>${[...head, ...leading].map((n) => writeElement(n, prefixes, known)).join("")}`;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          let out = pending ?? "";
          pending = null;
          while (out.length < STREAM_PIECE) {
            const next = await it.next();
            if (next.done) {
              controller.enqueue(encoder.encode(`${out}${tail.map((n) => writeElement(n, prefixes, known)).join("")}</${tag}>`));
              controller.close();
              return;
            }
            out += writeElement(next.value, prefixes, known);
          }
          controller.enqueue(encoder.encode(out));
        } catch (e) {
          console.error("multistatus: response stream failed after the status was sent", e);
          controller.error(e);
        }
      },
      async cancel() {
        await it.return?.();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: 207, headers: { "Content-Type": "application/xml; charset=utf-8" } });
}
