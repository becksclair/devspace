import { expect, test } from "bun:test";
import { buildUpdate, skillFiles } from "./package.mjs";

const binding = JSON.stringify({ apps: { "dev-example": { id: "asdk_app_example" } } });
const legacy = {
  name: "dev-example",
  version: "1.0.0",
  description: "Test workspaces",
  author: { name: "App developer" },
  apps: "./.app.json",
  interface: { displayName: "DevSpace Gateway", defaultPrompt: null, capabilities: [] },
};
const base = { ".app.json": binding, ".codex-plugin/plugin.json": JSON.stringify(legacy) };

test("app update preserves binding and presentation and ships only workflows and manifests", async () => {
  const skills = skillFiles();
  const bytes = await buildUpdate(base, skills);
  const files = await new Bun.Archive(bytes).files();
  expect([...files.keys()].sort()).toEqual([...Object.keys(base), "plugin.json", ...Object.keys(skills)].sort());
  for (const [path, content] of Object.entries(skills)) expect(await files.get(path).text()).toBe(content);
  expect(await files.get(".app.json").text()).toBe(binding);

  const root = JSON.parse(await files.get("plugin.json").text());
  expect(root.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  expect(root.name).toBe(legacy.name);
  expect(root.version).toBe("1.0.1");
  expect(root.extensions["com.openai"]).toEqual({ apps: legacy.apps, interface: legacy.interface });
  expect(JSON.parse(await files.get(".codex-plugin/plugin.json").text())).toEqual({ ...legacy, version: root.version });
});

test("reject an unexpected app or diverging portable manifest", async () => {
  const skills = skillFiles();
  const otherApp = binding.replace("dev-example", "dev-other");
  await expect(buildUpdate({ ...base, ".app.json": otherApp }, skills)).rejects.toThrow();
  await expect(buildUpdate({ ...base, "plugin.json": "{}" }, skills)).rejects.toThrow();
});

test("reject incomplete skills, renamed skills and missing or escaping references", async () => {
  const skills = skillFiles();
  const path = "skills/devspace/SKILL.md";
  const changed = (text) => buildUpdate(base, { ...skills, [path]: text });
  await expect(changed(skills[path].replace("name: devspace", "name: wrong"))).rejects.toThrow("devspace");
  await expect(changed(skills[path] + "[missing](references/missing.md)")).rejects.toThrow("missing.md");
  await expect(changed(skills[path] + "[outside](../../.app.json)")).rejects.toThrow(".app.json");
  delete skills["skills/monitor/SKILL.md"];
  await expect(buildUpdate(base, skills)).rejects.toThrow("monitor");
});
