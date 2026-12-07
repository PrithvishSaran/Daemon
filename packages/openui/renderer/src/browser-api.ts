// The three server routes of open-intelligent-ui (src/app/api/{wiki,image-search,street-route}), answered
// in the browser instead: the renderer runs in a sandboxed iframe with an opaque origin, so it cannot
// reach dsh's authenticated host. Wikipedia, Wikimedia Commons and the OSRM demo server all answer
// cross-origin requests (`origin=*` on the MediaWiki action API). Results are cached per page.

type Handler = (params: URLSearchParams, signal: AbortSignal | undefined) => Promise<Response>;

const json = (body: unknown, status = 200) => Response.json(body, { status });

function cached<T>(limit: number) {
  const map = new Map<string, T>();
  return {
    get: (key: string) => map.get(key),
    set(key: string, value: T) {
      if (map.size >= limit) map.delete(map.keys().next().value!);
      map.set(key, value);
    },
  };
}

function timeout(ms: number, signal: AbortSignal | undefined): AbortSignal {
  const own = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([own, signal]) : own;
}

// --- /api/wiki: the lead photos (and coordinates) of the article titled like the query

type WikiSummary = { thumbnail?: { source?: string }; coordinates?: { lat?: number; lon?: number } };
type WikiMedia = { items?: { type?: string; srcset?: { src: string }[] }[] };
type WikiInfo = { lat?: number; lng?: number; photos: string[] };
const wikiCache = cached<WikiInfo>(500);

async function wikiGet(url: string, signal: AbortSignal | undefined) {
  const response = await fetchFn(url, { signal: timeout(8000, signal) });
  if (response.status === 404) return {};
  if (!response.ok) throw new Error(`Wikipedia ${response.status}`);
  return response.json();
}

const wiki: Handler = async (params, signal) => {
  const title = params.get("title")?.trim();
  if (!title || title.length > 200) return json({ error: { message: "title is required" } }, 400);
  let info = wikiCache.get(title);
  if (!info) {
    const t = encodeURIComponent(title.replace(/ /g, "_"));
    try {
      const [summary, media]: [WikiSummary, WikiMedia] = await Promise.all([
        wikiGet(`https://en.wikipedia.org/api/rest_v1/page/summary/${t}`, signal),
        wikiGet(`https://en.wikipedia.org/api/rest_v1/page/media-list/${t}`, signal),
      ]);
      const photos: string[] = [];
      const key = (u: string) => decodeURIComponent(u.split("?")[0].split("/").slice(-1)[0]).replace(/^\d+px-/, "");
      if (summary?.thumbnail?.source) photos.push(summary.thumbnail.source);
      for (const item of media?.items ?? []) {
        if (item.type !== "image" || !item.srcset?.length) continue;
        const src = item.srcset[0].src;
        if (/\.svg|icon|logo|map|flag|seal/i.test(src)) continue;
        const url = src.startsWith("//") ? `https:${src}` : src;
        if (!photos.some((p) => key(p) === key(url))) photos.push(url);
        if (photos.length >= 3) break;
      }
      info = { lat: summary?.coordinates?.lat, lng: summary?.coordinates?.lon, photos };
      wikiCache.set(title, info);
    } catch {
      return json({ error: { message: "Wikipedia unavailable" } }, 502);
    }
  }
  return json(info);
};

// --- /api/image-search: Wikipedia lead images for matching articles, then Commons files

const SKIP = /\.svg|icon|logo|map|flag|seal|coat_of_arms|signature|diagram/i;
const WIDTH = 960;
type Page = { index?: number; title?: string; thumbnail?: { source?: string }; imageinfo?: { thumburl?: string; url?: string; mime?: string }[] };
const imageCache = cached<string[]>(500);

async function query(host: string, params: Record<string, string>, signal: AbortSignal | undefined): Promise<Page[]> {
  const search = new URLSearchParams({ action: "query", format: "json", formatversion: "2", origin: "*", ...params });
  const response = await fetchFn(`https://${host}/w/api.php?${search}`, { signal: timeout(8000, signal) });
  if (!response.ok) throw new Error(`${host} ${response.status}`);
  const data: { error?: unknown; query?: { pages?: Page[] } } = await response.json();
  if (data.error) throw new Error(`${host} error`);
  return (data.query?.pages ?? []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
}

const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3);

async function searchImages(q: string, signal: AbortSignal | undefined): Promise<string[]> {
  const images: string[] = [];
  const add = (url: string | undefined) => {
    if (url && url.startsWith("https://") && !SKIP.test(url) && !images.includes(url)) images.push(url);
  };
  const wanted = new Set(words(q));
  const articles = await query("en.wikipedia.org", { generator: "search", gsrsearch: q, gsrlimit: "6", prop: "pageimages", piprop: "thumbnail", pithumbsize: String(WIDTH) }, signal);
  articles.filter((page) => words(page.title ?? "").some((w) => wanted.has(w))).forEach((page) => add(page.thumbnail?.source));
  const terms = q.split(/\s+/);
  const tries = [...new Set([terms.join(" "), terms.slice(0, 3).join(" "), terms.slice(0, 2).join(" ")])];
  for (const t of tries) {
    if (images.length >= 3) break;
    const files = await query("commons.wikimedia.org", { generator: "search", gsrsearch: `${t} filetype:bitmap`, gsrnamespace: "6", gsrlimit: "6", prop: "imageinfo", iiprop: "url|mime", iiurlwidth: String(WIDTH) }, signal);
    files.forEach((page) => {
      const info = page.imageinfo?.[0];
      if (info?.mime?.startsWith("image/")) add(info.thumburl ?? info.url);
    });
  }
  return images.slice(0, 4);
}

const imageSearch: Handler = async (params, signal) => {
  const q = params.get("q")?.replace(/\s+/g, " ").trim();
  if (!q || q.length < 2 || q.length > 200) return json({ error: { message: "q must be 2 to 200 characters" } }, 400);
  let images = imageCache.get(q);
  if (!images) {
    try {
      images = await searchImages(q, signal);
    } catch {
      return json({ error: { message: "Image search unavailable" } }, 502);
    }
    imageCache.set(q, images);
  }
  return json({ images });
};

// --- /api/street-route: street geometry between stops from the public OSRM demo server

const MAX_STOPS = 25;
const routeCache = cached<[number, number][]>(200);

const streetRoute: Handler = async (params, signal) => {
  const points = (params.get("coords") ?? "").split(";").map((pair) => pair.split(",").map(Number));
  const valid = points.length >= 2 && points.length <= MAX_STOPS
    && points.every(([lng, lat, ...rest]) => !rest.length && Math.abs(lng) <= 180 && Math.abs(lat) <= 90);
  if (!valid) return json({ error: { message: `coords must be 2–${MAX_STOPS} lng,lat pairs` } }, 400);
  const key = points.map((p) => p.join(",")).join(";");
  let route = routeCache.get(key);
  if (!route) {
    try {
      const response = await fetchFn(`https://router.project-osrm.org/route/v1/driving/${key}?overview=full&geometries=geojson&steps=false`, { signal: timeout(10000, signal) });
      if (!response.ok) throw new Error(`OSRM ${response.status}`);
      const data: { code?: string; routes?: { geometry?: { coordinates?: [number, number][] } }[] } = await response.json();
      const coordinates = data.routes?.[0]?.geometry?.coordinates ?? [];
      if (data.code !== "Ok" || coordinates.length < 2) throw new Error("No street route");
      route = coordinates.map(([lng, lat]) => [lat, lng]);
      routeCache.set(key, route);
    } catch {
      return json({ error: { message: "Street routing unavailable" } }, 502);
    }
  }
  return json({ points: route });
};

const routes: Record<string, Handler> = { "/api/wiki": wiki, "/api/image-search": imageSearch, "/api/street-route": streetRoute };

let fetchFn: typeof fetch = (...args) => fetch(...args);

/** Answer the library's `/api/*` requests here; every other request goes to the real fetch. */
export function installApiShim(): void {
  const real = window.fetch.bind(window);
  fetchFn = real;
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("/api/")) {
      const parsed = new URL(url, "https://renderer.invalid");
      const handler = routes[parsed.pathname];
      if (handler) return handler(parsed.searchParams, init?.signal ?? undefined);
    }
    return real(input, init);
  };
}
