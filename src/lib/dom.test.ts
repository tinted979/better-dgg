import { afterEach, describe, expect, it } from "vitest";
import { observeElements, waitForElement } from "./dom";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
	document.body.innerHTML = "";
});

describe("observeElements", () => {
	it("visits existing and later-added matches, including nested ones", async () => {
		document.body.innerHTML = `<div class="msg">a</div>`;
		const seen: string[] = [];
		const stop = observeElements(document.body, ".msg", (el) =>
			seen.push(el.textContent ?? ""),
		);

		const wrapper = document.createElement("div");
		wrapper.innerHTML = `<div class="msg">b</div>`;
		document.body.append(wrapper);
		await flush();

		stop();
		document.body.insertAdjacentHTML("beforeend", `<div class="msg">c</div>`);
		await flush();

		expect(seen).toEqual(["a", "b"]);
	});
});

describe("waitForElement", () => {
	it("resolves once the element is added", async () => {
		const promise = waitForElement("#late");
		document.body.insertAdjacentHTML("beforeend", `<span id="late"></span>`);
		await expect(promise).resolves.toBeInstanceOf(HTMLSpanElement);
	});
});
