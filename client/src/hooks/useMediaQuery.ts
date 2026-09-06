import { useEffect, useState } from 'react';

// Live media-query state, so layout decisions made in JS follow window resizes
// and orientation changes and use the same breakpoints as the CSS. Reading
// window.innerWidth once per render only updated when something else
// happened to re-render the component.
export function useMediaQuery(query: string): boolean {
  const get = () => typeof window !== 'undefined' && window.matchMedia(query).matches;
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const update = () => setMatches(mql.matches);
    update();
    mql.addEventListener('change', update);
    return () => mql.removeEventListener('change', update);
  }, [query]);
  return matches;
}
