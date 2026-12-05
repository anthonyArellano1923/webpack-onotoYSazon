/**
 * @fileoverview Subscribes a component to a CSS media query (no dependencies).
 * @module hooks/useMediaQuery
 */
import { useEffect, useState } from 'react';

/**
 * Reads a media query synchronously (so the first render already matches the
 * viewport, without flashing the other layout) and keeps it in sync on resize.
 *
 * @param {string} query CSS media query, e.g. "(max-width: 767.98px)".
 * @returns {boolean} Whether the query currently matches.
 */
export default function useMediaQuery(query) {
  const read = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(query).matches
    : false);
  const [matches, setMatches] = useState(read);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange(); // the query may have changed between render and effect
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [query]);

  return matches;
}
