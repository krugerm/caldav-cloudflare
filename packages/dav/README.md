# @krugerm/dav

WebDAV helpers shared by caldav-cloudflare and nextcloud-cloudflare. The package ships TypeScript source (`exports` points at `./src/index.ts`); the consumer's bundler compiles it.

- `xml.ts`: namespace-aware parser (`parseXml`, `child`, `children`, Clark notation) and serialiser (`serialize`, `writeElement`, `serializeFragment`). The caller passes a `PrefixMap` (namespace to prefix) as `known`; every namespace in use is declared on the root. `DEFAULT_PREFIXES` knows only `DAV:` as `d`. Unregistered namespaces get `x0`, `x1`, and so on.
- `multistatus.ts`: `propResponse` (property lookup through a callback), `propstats`, `statusResponse`, `multistatus`, `multistatusResponse` and the pull-based `streamMultistatus`.
- `href.ts`: `encodeSegment` (option `{ lowercaseHex: true }` for `%c3%bc`, as stock Nextcloud writes it), `decodeSegment` (throws `BadHref`) and `pathOf`.
- `requests.ts`: `parsePropfind` (`PropfindRequest`), `parseProppatch` (`ProppatchOp[]`, document order), `parseDepth`, `parseDestination(header, base)` and `parseOverwrite`. Body parsers throw `XmlParseError`.
- `preconditions.ts`: `parseIf(header, base)` (RFC 4918 §10.4, throws `IfSyntaxError`), `evaluateIf` (no locks, so a state token never holds), `ifMatch` and `ifNoneMatch`. Etags are the quoted wire form.

Example prefix map for a Nextcloud server:

```ts
const known = { "DAV:": "d", "http://owncloud.org/ns": "oc", "http://nextcloud.org/ns": "nc" };
const res = multistatusResponse(multistatus(responses), { known });
```
