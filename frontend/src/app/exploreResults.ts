import type { searchLibrary, sourceSearch } from '../api';
import type { LibraryItem, SearchSourceError, TitleSummary, YouTubeSearchResult } from '../types';

// Explore asks for one page, then "More results" asks once for the server maximum.
export const EXPLORE_PAGE = 12, EXPLORE_MAX = 24;
export type ExploreResults = { localKey?: string; items: YouTubeSearchResult[]; errors: SearchSourceError[]; library: LibraryItem[]; titles: TitleSummary[]; limit: number };
export const NO_EXPLORE_RESULTS: ExploreResults = { items: [], errors: [], library: [], titles: [], limit: EXPLORE_PAGE };

export function collectExploreResults(
  remote: PromiseSettledResult<Awaited<ReturnType<typeof sourceSearch>>>,
  local: PromiseSettledResult<Awaited<ReturnType<typeof searchLibrary>> | null>,
  localKey: string, reuse: boolean, exploreResults: ExploreResults, limit: number,
): ExploreResults {
  const listing = local.status === 'fulfilled' ? local.value : null;
  return {
    items: remote.status === 'fulfilled' ? remote.value.items || [] : [],
    errors: remote.status === 'fulfilled' ? remote.value.errors || [] : [],
    localKey: local.status === 'fulfilled' ? localKey : undefined,
    library: listing ? listing.items.filter((item) => item.status !== 'missing') : reuse ? exploreResults.library : [],
    titles: listing ? (listing.matches ?? []).flatMap((match) => (match.kind === 'title' && match.media_title ? [match.media_title] : [])) : reuse ? exploreResults.titles : [],
    limit,
  };
}
