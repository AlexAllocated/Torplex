/** Provider searches are keyword intersections, not natural-language requests.
 * Keep alternate season spellings in separate queries. A series premiere year
 * belongs in identity/ranking metadata, not every season's release-name query.
 */
export function seriesSearchQueries(title: string, seasonNumber?: number) {
  if (seasonNumber !== undefined) {
    return {
      primary: `${title} S${String(seasonNumber).padStart(2, "0")}`,
      fallback: `${title} Season ${seasonNumber}`,
    };
  }
  return { primary: `${title} complete`, fallback: title };
}
