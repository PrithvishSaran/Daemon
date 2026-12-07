// In daemon the renderer runs in a sandboxed iframe inside dsh's chat, and its three `/api/*` calls are
// answered in the browser by `../browser-api.ts`, so there is no base path.
export const BASE_PATH = "";

export const withBase = (path: string) => `${BASE_PATH}${path}`;
