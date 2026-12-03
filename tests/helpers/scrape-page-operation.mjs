/** Invoke structured scraping through the mandatory fixed page-operation port. */
export async function scrapePageOperation(provider, session, request, signal) {
  const result = await provider.pageOperation(session, { operation: 'scrape', ...request }, signal)
  if (!result.ok) throw new Error(result.exception)
  return result.value
}
