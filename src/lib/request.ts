import { GM_xmlhttpRequest } from "$";

/** The server answered, but not with a 2xx status. */
export class HttpError extends Error {
	constructor(
		readonly status: number,
		url: string,
	) {
		super(`${status} ${url}`);
	}
}

/** Cross-origin GET that ignores CORS. The host must be listed in `connect` in vite.config.ts. */
export function gmGetText(
	url: string,
	headers: Record<string, string> = {},
	timeout = 15_000,
): Promise<string> {
	return new Promise((resolve, reject) => {
		GM_xmlhttpRequest({
			method: "GET",
			url,
			headers,
			timeout,
			onload: (res) => {
				if (res.status >= 200 && res.status < 300) resolve(res.responseText);
				else reject(new HttpError(res.status, url));
			},
			onerror: () => reject(new Error(`request failed: ${url}`)),
			ontimeout: () => reject(new Error(`request timed out: ${url}`)),
		});
	});
}

export async function gmGetJson<T>(url: string, timeout?: number): Promise<T> {
	const headers = { Accept: "application/json" };
	return JSON.parse(await gmGetText(url, headers, timeout)) as T;
}
