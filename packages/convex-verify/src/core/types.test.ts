import { describe, it, expect } from "vitest";
import { normalizeIndexConfigEntry, UniqueRowConfigOptions } from "./types";

describe("normalizeIndexConfigEntry", () => {
	it("normalizes string shorthand to an object", () => {
		expect(normalizeIndexConfigEntry("by_email")).toEqual({ index: "by_email" });
	});

	it("keeps an object entry's index", () => {
		expect(normalizeIndexConfigEntry({ index: "by_username" })).toEqual({ index: "by_username" });
	});

	it("preserves options from an object entry", () => {
		const result = normalizeIndexConfigEntry<UniqueRowConfigOptions>({
			index: "by_author_slug",
			queryExistingWithNullish: true,
		});
		expect(result).toEqual({
			index: "by_author_slug",
			queryExistingWithNullish: true,
		});
	});
});
