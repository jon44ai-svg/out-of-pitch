// CI guard: fail if code changed but package.json version did not (Jon 2026-12-23).
import { readFileSync } from "node:fs";
const repo = process.env.GITHUB_REPOSITORY, sha = process.env.GITHUB_SHA;
const token = process.env.GITHUB_TOKEN;
const headers = token ? { Authorization: `Bearer ${token}` } : {};
const api = async (path) => {
  const r = await fetch(`https://api.github.com/repos/${repo}${path}`, { headers });
  if (!r.ok) throw new Error(`GitHub API ${path}: ${r.status}`);
  return r.json();
};
const commit = await api(`/commits/${sha}`);
const parent = commit.parents?.[0]?.sha;
if (!parent) { console.log("no parent, skip"); process.exit(0); }
const compare = await api(`/compare/${parent}...${sha}`);
const codeChanged = compare.files?.some(f => /^(src|companion|public|android)\//.test(f.filename));
const cur = JSON.parse(readFileSync("package.json", "utf8")).version;
const prevFile = await api(`/contents/package.json?ref=${parent}`);
const prev = JSON.parse(Buffer.from(prevFile.content, "base64").toString()).version;
console.log(`version ${prev} -> ${cur}, codeChanged=${codeChanged}`);
if (codeChanged && cur === prev) {
  console.error(`::error::Code changed but version stayed ${cur}. Bump package.json version before push.`);
  process.exit(1);
}
