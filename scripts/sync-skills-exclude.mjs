#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolvePluginDataDir } from "./lib/config.mjs";

function parseArgs(argv) {
  const opts = {
    mode: "dry-run",
    keep: ["using-agent-skills"],
    skillsDir: join(homedir(), ".agents", "skills"),
    skillsJsonPath: join(homedir(), ".gemini", "config", "skills.json"),
    lazyDir: join(homedir(), ".gemini", "lazy-skills"),
    backupPath: join(resolvePluginDataDir(process.env), "skills-exclude-backup.json"),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") opts.mode = "apply";
    else if (arg === "--dry-run") opts.mode = "dry-run";
    else if (arg === "--rollback") opts.mode = "rollback";
    else if (arg === "--keep" && argv[i + 1]) {
      opts.keep = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--skills-dir" && argv[i + 1]) {
      opts.skillsDir = argv[++i];
    } else if (arg === "--skills-json" && argv[i + 1]) {
      opts.skillsJsonPath = argv[++i];
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "Usage: node scripts/sync-skills-exclude.mjs [--dry-run | --apply | --rollback] [--keep name1,name2]",
          "",
          "Hides non-core skills in ~/.agents/skills from Antigravity startup preloading via ~/.gemini/config/skills.json",
          "without moving or modifying any skill files on disk.",
        ].join("\n"),
      );
      process.exit(0);
    }
  }
  return opts;
}

async function listSkillFolders(dirPath) {
  if (!existsSync(dirPath)) return [];
  const entries = await readdir(dirPath, { withFileTypes: true });
  const names = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(dirPath, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = (await stat(full)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (isDir && existsSync(join(full, "SKILL.md"))) {
      names.push(entry.name);
    }
  }
  return names.sort((a, b) => a.localeCompare(b));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.mode === "rollback") {
    if (!existsSync(opts.backupPath)) {
      console.log(`No backup found at ${opts.backupPath}. Nothing to rollback.`);
      return;
    }
    const backup = JSON.parse(await readFile(opts.backupPath, "utf8"));
    if (backup.existed) {
      await writeFile(opts.skillsJsonPath, backup.rawContent, "utf8");
      console.log(`Restored previous ${opts.skillsJsonPath} from backup (${backup.savedAt}).`);
    } else {
      await rm(opts.skillsJsonPath, { force: true });
      console.log(`Removed generated ${opts.skillsJsonPath} (did not exist before sync).`);
    }
    return;
  }

  const allSkills = await listSkillFolders(opts.skillsDir);
  const keepSet = new Set(opts.keep);
  const toExclude = allSkills.filter((name) => !keepSet.has(name));
  const kept = allSkills.filter((name) => keepSet.has(name));

  let existingObj = {};
  let existed = false;
  let rawExisting = "";
  if (existsSync(opts.skillsJsonPath)) {
    existed = true;
    rawExisting = await readFile(opts.skillsJsonPath, "utf8");
    existingObj = JSON.parse(rawExisting.replace(/^\uFEFF/, ""));
  }

  const mergedExclude = [...new Set([...(Array.isArray(existingObj.exclude) ? existingObj.exclude : []), ...toExclude])]
    .filter((name) => !keepSet.has(name))
    .sort((a, b) => a.localeCompare(b));

  const nextObj = {
    ...existingObj,
    exclude: mergedExclude,
  };

  console.log(`Scanned: ${opts.skillsDir} (${allSkills.length} skills)`);
  console.log(`Kept eager (${kept.length}): ${kept.join(", ") || "(none)"}`);
  console.log(`Excluded from startup (${mergedExclude.length}): ${mergedExclude.slice(0, 10).join(", ")}${mergedExclude.length > 10 ? ` ... (+${mergedExclude.length - 10} more)` : ""}`);

  if (opts.mode === "dry-run") {
    console.log(`\n[dry-run] Target file: ${opts.skillsJsonPath}`);
    console.log("Run with --apply to write changes (an automatic backup is saved for --rollback).");
    return;
  }

  await mkdir(join(opts.backupPath, ".."), { recursive: true });
  if (!existsSync(opts.backupPath)) {
    await writeFile(
      opts.backupPath,
      JSON.stringify({ savedAt: new Date().toISOString(), existed, rawContent: rawExisting }, null, 2),
      "utf8",
    );
  }
  await mkdir(opts.lazyDir, { recursive: true });
  await mkdir(join(opts.skillsJsonPath, ".."), { recursive: true });
  await writeFile(opts.skillsJsonPath, `${JSON.stringify(nextObj, null, 2)}\n`, "utf8");
  console.log(`\nApplied exclude list to ${opts.skillsJsonPath}`);
  console.log(`Ensured lazy skills dir exists: ${opts.lazyDir}`);
  console.log(`Backup saved to: ${opts.backupPath}`);
}

main().catch((err) => {
  console.error(`sync-skills-exclude failed: ${err.message}`);
  process.exit(1);
});
