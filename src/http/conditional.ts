// If-Match / If-None-Match evaluation (RFC 9110 §13.1).

import { ifMatch, ifNoneMatch } from "@krugerm/dav";

export interface Preconditions {
  ifMatch: string | null;
  ifNoneMatch: string | null;
}

export const preconditionsOf = (request: Request): Preconditions => ({
  ifMatch: request.headers.get("If-Match"),
  ifNoneMatch: request.headers.get("If-None-Match"),
});

export const hasPreconditions = (p: Preconditions) => p.ifMatch !== null || p.ifNoneMatch !== null;

/** If-Match uses strong comparison; a weak tag never matches. */
export const ifMatchHolds = (header: string, current: string | null): boolean => ifMatch(header, current);

/** If-None-Match uses weak comparison. */
export const ifNoneMatchHolds = (header: string, current: string | null): boolean => ifNoneMatch(header, current);

/** True when the request's preconditions allow a state-changing method to proceed. */
export function writePreconditionsHold(p: Preconditions, currentEtag: string | null): boolean {
  if (p.ifMatch !== null && !ifMatchHolds(p.ifMatch, currentEtag)) return false;
  if (p.ifNoneMatch !== null && !ifNoneMatchHolds(p.ifNoneMatch, currentEtag)) return false;
  return true;
}
