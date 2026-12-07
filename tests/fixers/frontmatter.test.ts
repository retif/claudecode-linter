import { describe, it, expect } from "vitest";
import { parse as parseYaml } from "yaml";
import { frontmatterFixer } from "../../src/fixers/frontmatter.js";

const CONFIG = { rules: {} };

function fix(content: string) {
  return frontmatterFixer.fix("SKILL.md", content, CONFIG);
}

describe("frontmatter fixer", () => {
  it("normalizes name to kebab-case", async () => {
    const input = "---\nname: My Skill Name\ndescription: A skill\n---\n\nBody text\n";
    const result = await fix(input);
    expect(result).toContain("name: my-skill-name");
  });

  it("strips trailing whitespace", async () => {
    const input = "---\nname: test  \n---\n\nBody   \n";
    const result = await fix(input);
    expect(result).not.toMatch(/[ \t]+$/m);
  });

  it("ensures trailing newline", async () => {
    const input = "---\nname: test\n---\n\nBody";
    const result = await fix(input);
    expect(result.endsWith("\n")).toBe(true);
  });

  it("leaves already kebab-case names unchanged", async () => {
    const input = "---\nname: my-skill\ndescription: desc\n---\n\nBody\n";
    const result = await fix(input);
    expect(result).toContain("name: my-skill");
  });

  it("returns content without frontmatter unchanged (except whitespace fixes)", async () => {
    const input = "No frontmatter here\n";
    const result = await fix(input);
    expect(result).toContain("No frontmatter here");
  });

  it("pre-parse fixes unquoted values with colons", async () => {
    const input = '---\nname: my-skill\ndescription: Use when the user asks to "do X", "do Y": handles both cases.\n---\n\nBody\n';
    const result = await fix(input);
    // Should not throw, and should produce valid output with the description preserved
    expect(result).toContain("name: my-skill");
    expect(result).toContain("do X");
    expect(result).toContain("do Y");
  });

  it("pre-parse fixes values containing hash characters", async () => {
    const input = "---\nname: my-skill\ndescription: Use C# and F# languages\n---\n\nBody\n";
    const result = await fix(input);
    expect(result).toContain("C#");
    expect(result).toContain("F#");
  });

  it("does not double-quote already quoted values", async () => {
    const input = '---\nname: my-skill\ndescription: "Already quoted: value"\n---\n\nBody\n';
    const result = await fix(input);
    // Should not produce nested quotes
    expect(result).not.toContain('""');
  });

  // oleks/claudecode-linter#59: a flow collection is a list/object, not a
  // string with a stray bracket. Quoting it changed what Claude Code sees.
  describe("flow collections (#59)", () => {
    function frontmatterOf(out: string): Record<string, unknown> {
      const fm = out.split("---\n")[1];
      return parseYaml(fm) as Record<string, unknown>;
    }

    it("keeps a flow sequence a list", async () => {
      const input = "---\nname: reviewer\nskills: [deploy, rollback]\ntools: [Read, Grep]\n---\n\nBody\n";
      const fm = frontmatterOf(await fix(input));
      expect(fm.skills).toEqual(["deploy", "rollback"]);
      expect(fm.tools).toEqual(["Read", "Grep"]);
    });

    it("keeps a flow mapping an object", async () => {
      const input = "---\nname: x\nmetadata: {owner: ops, tier: 1}\n---\n\nBody\n";
      const fm = frontmatterOf(await fix(input));
      expect(fm.metadata).toEqual({ owner: "ops", tier: 1 });
    });

    it("still quotes a bracket that is not valid flow YAML", async () => {
      const input = "---\nname: x\ndescription: [WIP] deploys things\n---\n\nBody\n";
      const fm = frontmatterOf(await fix(input));
      expect(fm.description).toBe("[WIP] deploys things");
    });
  });
});
