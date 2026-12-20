import type { PageContext } from "../context";

export interface Feature {
	/** Stable id; used in storage keys, so don't rename once released. */
	id: string;
	name: string;
	contexts: PageContext[];
	defaultEnabled: boolean;
	/** Runs when the feature is enabled. Return a cleanup function that fully undoes it. */
	init(): (() => void) | undefined;
	/** Optional "Configure…" menu command, shown in the top frame. */
	configure?(): void;
}
