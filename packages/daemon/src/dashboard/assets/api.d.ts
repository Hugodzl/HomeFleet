/** Types for api.js (plain JS so the browser loads it unmodified). */
export function assertPostPath(path: string): void;
export function getJson(path: string): Promise<unknown>;
export function postJson(path: string, body: unknown): Promise<unknown>;
