import { GM_xmlhttpRequest } from "$";

/** Cross-origin GET that ignores CORS. The host must be listed in `connect` in vite.config.ts. */
export function gmGetText(
	url: string,
	headers: Record<string, string> = {},
): Promise<string> {
	return new Promise((resolve, reject) => {
		GM_xmlhttpRequest({
			method: "GET",
			url,
			headers,
			timeout: 15_000,
			onload: (res) => {
				if (res.status >= 200 && res.status < 300) resolve(res.responseText);
				else reject(new Error(`${res.status} ${url}`));
			},
			onerror: () => reject(new Error(`request failed: ${url}`)),
			ontimeout: () => reject(new Error(`request timed out: ${url}`)),
		});
	});
}

export async function gmGetJson<T>(url: string): Promise<T> {
	return JSON.parse(await gmGetText(url, { Accept: "application/json" })) as T;
}
