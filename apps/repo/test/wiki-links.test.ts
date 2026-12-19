// A wiki's pages by name (wiki-links.ts): the rules githost/wiki's pages read them by (program#395).
import { describe, expect, it } from "vitest";
import {
  nameOfFile,
  nameOfTitle,
  resolveLink,
  titleOf,
  WikiIndex,
} from "../src/wiki/wiki-links.ts";

const index = new WikiIndex([
  "Home.md",
  "Principles.md",
  "_Sidebar.md",
  "product/Product-Status.md",
  "product/Product-Plan.md",
  "design/notebooks/The-walk.md",
  "design/shot.png",
  "archive/Principles.md",
  "product/_Footer.md",
]);

describe("wiki links (program#395)", () => {
  it("names a page by its file, without folder or .md; titles read hyphens as spaces", () => {
    expect(nameOfFile("product/Product-Status.md")).toBe("Product-Status");
    expect(nameOfFile("design/shot.png")).toBeUndefined();
    expect(nameOfFile("_Sidebar.md")).toBeUndefined();
    expect(nameOfTitle("Mapping draft")).toBe("Mapping-draft");
    expect(nameOfTitle("product/Product-Status.md")).toBe("Product-Status");
    expect(titleOf("Product-Status")).toBe("Product Status");
  });

  it("finds pages by name wherever their files are; the one nearer the root wins a shared name", () => {
    expect(index.fileOf("Product-Status")).toBe("product/Product-Status.md");
    expect(index.fileOf("Principles")).toBe("Principles.md");
    expect(index.fileOf("Not-yet")).toBe("Not-yet.md");
    expect(index.own.get("_Sidebar")).toBe("_Sidebar.md");
    expect(index.own.get("_Footer")).toBe("product/_Footer.md");
    expect(index.names.sort()).toEqual([
      "Home",
      "Principles",
      "Product-Plan",
      "Product-Status",
      "The-walk",
    ]);
  });

  it("resolves [[links]] by name as GitHub's do: exactly, then any case with spaces as hyphens", () => {
    expect(resolveLink("Product Status", index)).toEqual({
      name: "Product-Status",
    });
    expect(resolveLink("the walk", index)).toEqual({ name: "The-walk" });
    expect(resolveLink("Mapping draft", index)).toEqual({
      missing: "Mapping-draft",
    });
    expect(resolveLink("", index)).toEqual({ name: "Home" });
  });
});
