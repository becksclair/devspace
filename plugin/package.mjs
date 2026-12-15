import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { inc } from "semver";
import { parse } from "yaml";

const workflows = ["computer-use", "devspace", "monitor", "ship", "t3-orchestration"];
const legacyPath = ".codex-plugin/plugin.json";
const schema = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

export function skillFiles() {
  const root = join(import.meta.dirname, "skills");
  const files = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;

    const path = join(entry.parentPath, entry.name);
    assert.ok(entry.isFile(), path);

    files["skills/" + posix.relative(root, path)] = readFileSync(path, "utf8");
  }

  return files;
}

function validateSkills(files) {
  const referenced = new Set();
  for (const name of workflows) {
    const path = `skills/${name}/SKILL.md`;
    const content = files[path];
    assert.ok(content && Buffer.byteLength(content) <= 1024 * 1024, path);

    const match = /^---\n([\s\S]+?)\n---\n([\s\S]+)$/.exec(content);
    assert.ok(match?.[2].trim(), path);

    const metadata = parse(match[1]);
    assert.equal(metadata.name, name, path);
    assert.ok(typeof metadata.description === "string" && metadata.description.trim(), path);

    referenced.add(path);
  }

  for (const [path, content] of Object.entries(files)) {
    for (const [, target] of content.matchAll(/\]\(([^)]*)\)/g)) {
      const file = posix.join(posix.dirname(path), target);
      assert.ok(/^references\/[a-z0-9-]+\.md$/.test(target) && files[file]?.trim(), `${path} links to ${target}`);

      referenced.add(file);
    }
  }
  assert.deepEqual(Object.keys(files).sort(), [...referenced].sort(), "Unexpected skill files");
}

// Use the current private release as input. Never store account IDs or re-declare the remote MCP.
export async function buildUpdate(base, skills) {
  validateSkills(skills);

  const legacy = JSON.parse(base[legacyPath]);
  // ChatGPT adds these defaults to the compatibility manifest after the first skill upload.
  const { apps, interface: presentation, skills: skillPath = "./skills", keywords = [], ...metadata } = legacy;
  assert.equal(skillPath, "./skills");
  assert.deepEqual(keywords, []);
  assert.equal(apps, "./.app.json");
  assert.equal(presentation.displayName, "DevSpace Gateway");
  assert.deepEqual(Object.keys(metadata).sort(), ["author", "description", "name", "version"]);

  const bindings = JSON.parse(base[".app.json"]).apps;
  assert.deepEqual(Object.keys(bindings), [legacy.name]);
  assert.match(bindings[legacy.name].id, /^asdk_app_[a-zA-Z0-9_-]+$/);

  const root = { $schema: schema, ...metadata, extensions: { "com.openai": { apps, interface: presentation } } };
  if (base["plugin.json"]) assert.deepEqual(JSON.parse(base["plugin.json"]), root);

  const version = inc(legacy.version, "patch");
  assert.ok(version);

  const archive = new Bun.Archive(
    {
      "plugin.json": JSON.stringify({ ...root, version }, null, 2),
      [legacyPath]: JSON.stringify({ ...legacy, version }, null, 2),
      ".app.json": base[".app.json"],
      ...skills,
    },
    { compress: "gzip" },
  );

  return archive.bytes();
}

if (import.meta.main) {
  const [input, output] = process.argv.slice(2);
  assert.ok(input && output, "Usage: bun run package:plugin <current release contents.json> <update.tar.gz>");

  const bytes = await buildUpdate(await Bun.file(input).json(), skillFiles());
  await Bun.write(output, bytes);
}
