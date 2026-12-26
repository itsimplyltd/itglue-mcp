/** Unit tests for Select option parsing and validation. Values are made up. */
import { describe, it, expect } from "vitest";
import {
  parseSelectOptions,
  selectOptionsFromAttributes,
  checkSelectOption,
  unvalidatedSelect,
  type FieldDef,
} from "../flexible-asset-update";

const sel = (options: string[]): FieldDef => ({
  id: "7001", nameKey: "tier", kind: "Select", required: false, useForTitle: false, label: "Tier", order: null, options, tagType: null,
});

describe("selectOptionsFromAttributes", () => {
  it("reads default-value: CRLF, blank lines and surrounding spaces", () => {
    expect(selectOptionsFromAttributes({ "default-value": "  Gold \r\n\nSilver\n   \n Bronze  \n" })).toEqual(["Gold", "Silver", "Bronze"]);
  });
  it("prefers default-value over options", () => {
    expect(selectOptionsFromAttributes({ "default-value": "A\nB", options: "X\nY" })).toEqual(["A", "B"]);
  });
  it("falls back to options when default-value yields nothing", () => {
    expect(selectOptionsFromAttributes({ "default-value": "  \n", options: "X\r\nY" })).toEqual(["X", "Y"]);
    expect(selectOptionsFromAttributes({ options: "X" })).toEqual(["X"]);
  });
  it("returns [] when neither attribute is readable", () => {
    expect(selectOptionsFromAttributes({})).toEqual([]);
    expect(selectOptionsFromAttributes(undefined)).toEqual([]);
    expect(selectOptionsFromAttributes({ "default-value": null, options: 5 })).toEqual([]);
    expect(parseSelectOptions(undefined)).toEqual([]);
  });
});

describe("checkSelectOption", () => {
  it("rejects a value not in the list and accepts an exact match", () => {
    expect(checkSelectOption(sel(["Yes", "No"]), "Maybe")).toMatch(/not one of its options/);
    expect(checkSelectOption(sel(["Yes", "No"]), "yes")).not.toBeNull();
    expect(checkSelectOption(sel(["Yes", "No"]), "Yes")).toBeNull();
  });
  it("fails open when no options could be read", () => {
    expect(checkSelectOption(sel([]), "anything")).toBeNull();
  });
});

describe("unvalidatedSelect", () => {
  it("is true for any string, empty included, on a Select with no readable options", () => {
    expect(unvalidatedSelect(sel([]), "anything")).toBe(true);
    expect(unvalidatedSelect(sel([]), "")).toBe(true);
    expect(unvalidatedSelect(sel([]), 5)).toBe(false);
    expect(unvalidatedSelect(sel(["Yes"]), "Yes")).toBe(false);
    expect(unvalidatedSelect({ ...sel([]), kind: "Text" }, "x")).toBe(false);
  });
});
