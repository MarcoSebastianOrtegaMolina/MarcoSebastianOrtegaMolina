#!/usr/bin/env node
// Publishes the README's images on GitHub Pages and checks them there. Used by the daily workflow
// (.github/workflows/actualizar-readme.yml) and by the check of each pull request
// (.github/workflows/comprobar-imagenes.yml). Node 20 or later, git, no dependencies.
//
//   node generador/publicar.mjs --stage DIR --list FILE   copy to DIR/assets every image the site must
//                                             have, and write to FILE the name and sha256 of each one
//   node generador/publicar.mjs --readme      every image the READMEs ask the site for is there
//   node generador/publicar.mjs --site FILE   every image of that list is there
//   node generador/publicar.mjs --failed      the site was not published: exits 1 if the READMEs need it
//   ... --wait SECONDS                        keep asking that long for what does not answer well yet
//
// "There" means: status 200, no redirect, type image/svg+xml and the same bytes as in this repository.
// --site reads the list of what was published instead of gathering the images again: a branch pushed
// while the workflow runs has images that this run did not publish.
//
// The rule all of this protects: main never has a README that asks for an image that is not published.
// So the site has more than today's images:
//   1. assets/ of the working tree, what the README is about to ask for;
//   2. the images of the version before the last change, because saved copies of the page still ask for
//      them (they leave the site with the next change);
//   3. the images of every branch not merged yet, so a change made by hand is already published when its
//      pull request is merged. Run the workflow once with the branch pushed, and merge when its check
//      is green.
// File names carry a hash of their content: the same name is always the same image, in any version. A
// file whose content does not match its name is never published.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { README_FILE } from "./construir.mjs";
import { PAGES_URL, MAX_SVG, MAX_SITE, CHECK_TIMEOUT_MS, CHECK_AT_ONCE, CHECK_WAIT_S } from "./constantes.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (content) => crypto.createHash("sha256").update(content).digest("hex");
const NAME = /^(?:en|es)-[a-z0-9-]+-([0-9a-f]{8})\.svg$/;

// Why a file cannot be published, or null.
export function problemOf(name, content) {
  const m = NAME.exec(name);
  if (!m) return "not the name of a generated image";
  if (content.length > MAX_SVG) return `${content.length} bytes, the cap is ${MAX_SVG}`;
  if (sha256(content).slice(0, 8) !== m[1]) return "its content does not match the hash in its name";
  return null;
}

function git(...args) {
  const r = spawnSync("git", args, { cwd: root, maxBuffer: MAX_SITE });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]}: ${r.error ? r.error.message : r.stderr.toString().trim()}`);
  return r.stdout;
}
const lines = (buf) => buf.toString("utf8").split("\n").filter(Boolean);
// Names of the files of assets/ in a commit.
const namesIn = (commit) => lines(git("ls-tree", "--name-only", commit, "assets/")).map((f) => f.slice("assets/".length));

// Every image the site must have: a map of name to content. `skipped` lists the files of unmerged
// branches left out; a bad file in the working tree or in main is an error instead.
export function siteImages() {
  const images = new Map(), skipped = [];
  const add = (name, read, from, optional) => {
    if (images.has(name)) return;
    const content = NAME.test(name) || !optional ? read() : Buffer.alloc(0);
    const problem = problemOf(name, content);
    if (!problem) images.set(name, content);
    else if (optional) skipped.push(`${from}: ${name}: ${problem}`);
    else throw new Error(`${from}: ${name}: ${problem}`);
  };
  const addCommit = (commit, from, optional) => { for (const name of namesIn(commit)) add(name, () => git("cat-file", "blob", `${commit}:assets/${name}`), from, optional); };
  if (git("rev-parse", "--is-shallow-repository").toString().trim() === "true") throw new Error("this checkout has no history, and the images of the previous version come from it (use fetch-depth: 0)");
  // 1. The working tree.
  const now = fs.readdirSync(path.join(root, "assets")).sort();
  if (!now.length) throw new Error("assets/ is empty");
  for (const name of now) add(name, () => fs.readFileSync(path.join(root, "assets", name)), "assets/", false);
  // 2. The version before the last change: the last commit if the working tree changes the images, or
  // else the one before the commit that changed them.
  const last = namesIn("HEAD").sort();
  let previous = null;
  if (last.join() !== now.join()) previous = "HEAD";
  else {
    const [commit] = lines(git("log", "-1", "--first-parent", "--format=%H", "--", "assets/"));
    if (commit && lines(git("rev-list", "--parents", "-1", commit))[0].includes(" ")) previous = `${commit}^1`;
  }
  if (previous) addCommit(previous, `the version before (${previous.slice(0, 9)})`, true);
  // 3. Branches of this repository that are not merged yet.
  for (const ref of lines(git("for-each-ref", "--format=%(refname)", "--no-merged=HEAD", "refs/remotes/origin"))) addCommit(ref, ref.replace("refs/remotes/origin/", "branch "), true);
  const bytes = [...images.values()].reduce((s, c) => s + c.length, 0);
  if (bytes > MAX_SITE) throw new Error(`the site would be ${bytes} bytes, the cap is ${MAX_SITE}: merge or delete old branches that carry images`);
  return { images, skipped, bytes, now: now.length };
}

// The images a README asks the site for (none while its addresses are relative).
export const imagesOnSite = (readme) => [...new Set([...readme.matchAll(/(?:src|srcset)="([^"]+)"/g)].map((m) => m[1]).filter((u) => /^https?:/.test(u)))];
const readmeImages = () => [...new Set(Object.values(README_FILE).flatMap((f) => imagesOnSite(fs.readFileSync(path.join(root, f), "utf8"))))];

// Asks for one image; returns what is wrong with the answer, or null.
async function ask(url, hash) {
  let res, body;
  try {
    res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS), headers: { accept: "image/svg+xml" } });
    body = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    return e && e.name === "TimeoutError" ? `no answer in ${CHECK_TIMEOUT_MS / 1000} s` : `could not download (${(e && e.cause && e.cause.code) || (e && e.message) || e})`;
  }
  if (res.status !== 200) return `answered ${res.status}`;
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "image/svg+xml") return `content type "${type}", expected "image/svg+xml"`;
  return sha256(body) === hash ? null : "different bytes from the ones in this repository";
}

// Asks for every image of `wanted` (address to sha256), again and again until all answer well or the
// time is up; the last time is when it is up. Returns the ones that do not, with why.
export async function check(wanted, waitS) {
  const end = Date.now() + waitS * 1000;
  let left = [...wanted], pause = 2000;
  for (;;) {
    const failed = [], queue = [...left];
    await Promise.all(Array.from({ length: CHECK_AT_ONCE }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) { const why = await ask(item[0], item[1]); if (why) failed.push([...item, why]); }
    }));
    const remaining = end - Date.now();
    if (!failed.length || remaining <= 0) return failed.map(([url, , why]) => ({ url, why }));
    await new Promise((r) => setTimeout(r, Math.min(pause, remaining)));
    pause = Math.min(pause * 2, 30000);
    left = failed.map(([url, hash]) => [url, hash]);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const mode = ["--stage", "--readme", "--site", "--failed"].filter((m) => args.includes(m));
  if (mode.length !== 1) throw new Error("say one of --stage DIR, --readme, --site or --failed");
  const w = args.indexOf("--wait"), wait = w < 0 ? CHECK_WAIT_S : Number(args[w + 1]);
  if (!Number.isFinite(wait) || wait < 0) throw new Error("--wait: expected a number of seconds");
  const asked = readmeImages();
  if (mode[0] === "--failed") {
    if (asked.length) throw new Error(`GitHub Pages did not publish the images and the README asks for them there: the README stays as it was. The reason is in the "publish" job of this run`);
    console.log("GitHub Pages did not publish the images, but the README takes them from this repository: it does not need the site");
    return;
  }
  if (mode[0] === "--readme" && !asked.length) { console.log("the README takes its images from this repository: it does not need the site"); return; }
  const value = (name, what) => { const v = args[args.indexOf(name) + 1]; if (!args.includes(name) || !v || v.startsWith("--")) throw new Error(`${name}: say the ${what}`); return v; };
  if (mode[0] === "--stage") {
    const dir = value("--stage", "folder"), list = value("--list", "file");
    const { images, skipped, bytes, now } = siteImages();
    if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`--stage: ${dir} is not empty`);
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    for (const [name, content] of images) fs.writeFileSync(path.join(dir, "assets", name), content);
    fs.writeFileSync(list, [...images].map(([name, content]) => `${sha256(content)}  ${name}\n`).join(""));
    for (const s of skipped) console.log(`left out, ${s}`);
    console.log(`${images.size} images to publish, ${(bytes / 1048576).toFixed(1)} MB: ${now} of today and ${images.size - now} of the version before or of branches not merged yet`);
    return;
  }
  const address = (name) => `${PAGES_URL}assets/${name}`;
  let wanted;
  if (mode[0] === "--site") {
    const rows = fs.readFileSync(value("--site", "list of what was published"), "utf8").split("\n").filter(Boolean).map((l) => /^([0-9a-f]{64})  (\S+)$/.exec(l));
    if (!rows.length || rows.some((m) => !m || !NAME.test(m[2]))) throw new Error("--site: that file is not a list of published images");
    wanted = new Map(rows.map(([, hash, name]) => [address(name), hash]));
  } else {
    const assets = path.join(root, "assets");
    const today = new Map(fs.readdirSync(assets).map((name) => [address(name), name]));
    wanted = new Map(asked.map((url) => {
      if (!today.has(url)) throw new Error(`the README asks for ${url}, which is not an image of this repository on its site`);
      const name = today.get(url), content = fs.readFileSync(path.join(assets, name)), problem = problemOf(name, content);
      if (problem) throw new Error(`assets/: ${name}: ${problem}`);
      return [url, sha256(content)];
    }));
  }
  const failed = await check(wanted, wait);
  if (failed.length) throw new Error(`${failed.length} of ${wanted.size} images are not on ${PAGES_URL} as they should:\n${failed.slice(0, 10).map((f) => `  ${f.url}: ${f.why}`).join("\n")}${failed.length > 10 ? `\n  and ${failed.length - 10} more` : ""}`);
  console.log(`${wanted.size} of ${wanted.size} images answer 200, image/svg+xml and the same bytes on ${PAGES_URL}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`publicar: ${e.message}`); process.exit(1); });
}
