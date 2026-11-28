# @krugerm/dav

WebDAV helpers shared by caldav-cloudflare and nextcloud-cloudflare. The package ships TypeScript source (`exports` points at `./src/index.ts`); the consumer's bundler compiles it.

- `xml.ts`: namespace-aware parser (`parseXml`, `child`, `children`, Clark notation) and serialiser (`serialize`, `writeElement`, `serializeFragment`). The caller passes a `PrefixMap` (namespace to prefix) as `known`; every namespace in use is declared on the root. `DEFAULT_PREFIXES` knows only `DAV:` as `d`. Unregistered namespaces get `x0`, `x1`, and so on.
- `multistatus.ts`: `propResponse` (property lookup through a callback), `propstats`, `statusResponse`, `multistatus`, `multistatusResponse` and the pull-based `streamMultistatus`.
- `href.ts`: `encodeSegment`, `decodeSegment` (throws `BadHref`) and `pathOf`.

Example prefix map for a Nextcloud server:

```ts
const known = { "DAV:": "d", "http://owncloud.org/ns": "oc", "http://nextcloud.org/ns": "nc" };
const res = multistatusResponse(multistatus(responses), { known });
```
