// MapLibre's worker module as text; build.mjs resolves it to maplibre-gl/dist/maplibre-gl-worker.mjs.
declare module "maplibre-worker-source" {
  const source: string;
  export default source;
}
