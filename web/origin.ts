// Only carry controls owned by the view that linked to this check.
export function viewFilters(params: URLSearchParams, from?: string | null) {
  const keys =
    from === "sources"
      ? ["q", "source", "status"]
      : from === "resources"
        ? ["metric", "q", "resource", "scope", "sort", "window"]
        : ["by", "group", "q", "sort", "status"];
  const filters = new URLSearchParams();
  for (const key of keys) {
    const value = params.get(key);
    if (value) filters.set(key, value);
  }
  return filters;
}
