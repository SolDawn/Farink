export interface DirectoryPlaces {
  favorites: string[];
  recent: string[];
}

const RECENT_LIMIT = 12;
const storageKey = (connectionId: string) => `farink.directory.places.${connectionId}`;

function paths(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((path): path is string =>
        typeof path === "string" && path.length > 0 && !path.includes("\0")
      ))]
    : [];
}

export function readDirectoryPlaces(connectionId: string): DirectoryPlaces {
  try {
    const stored: Partial<DirectoryPlaces> | null = JSON.parse(localStorage.getItem(storageKey(connectionId)) ?? "null");
    return { favorites: paths(stored?.favorites), recent: paths(stored?.recent).slice(0, RECENT_LIMIT) };
  } catch {
    return { favorites: [], recent: [] };
  }
}

export function writeDirectoryPlaces(connectionId: string, places: DirectoryPlaces) {
  localStorage.setItem(storageKey(connectionId), JSON.stringify(places));
}

export function rememberDirectory(places: DirectoryPlaces, path: string): DirectoryPlaces {
  if (places.recent[0] === path) return places;
  return {
    ...places,
    recent: [path, ...places.recent.filter((entry) => entry !== path)].slice(0, RECENT_LIMIT),
  };
}

export function moveDirectoryPlace(places: DirectoryPlaces, source: string, target?: string): DirectoryPlaces {
  const prefix = source + "/";
  const update = (entries: string[]) => {
    if (!entries.some((entry) => entry === source || entry.startsWith(prefix))) return entries;
    return [...new Set(entries.flatMap((entry) => {
      if (entry !== source && !entry.startsWith(prefix)) return [entry];
      return target === undefined ? [] : [target + entry.slice(source.length)];
    }))];
  };
  const favorites = update(places.favorites);
  const recent = update(places.recent);
  return favorites === places.favorites && recent === places.recent ? places : { favorites, recent };
}
