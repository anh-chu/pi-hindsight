/**
 * Hindsight Self-Hosted Extension for Pi
 * Fully autonomous memory via lifecycle hooks.
 */
import { Text } from "@mariozechner/pi-tui";
import { existsSync, readFileSync, appendFileSync, mkdirSync, writeFileSync, statSync, rmSync, renameSync, openSync, readSync, closeSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { homedir, userInfo } from "node:os";
import { execFileSync } from "node:child_process";
import { Type } from "@sinclair/typebox";
// ---------------------------------------------------------------------------
// Debug Logging
// ---------------------------------------------------------------------------
const DEBUG = process.env.HINDSIGHT_DEBUG === "1";
const LOG_PATH = join(homedir(), ".hindsight", "debug.log");
let sessionCwd = process.cwd();
// ---------------------------------------------------------------------------
// JSONL Diagnostics (MEMORY_PIPELINE_PLAN.md WS-P5)
// ---------------------------------------------------------------------------
// The durable record of what the memory pipeline did. Every outcome is
// recorded so a memory-less session is distinguishable from a healthy one:
// a failed reflect, an empty recall, a dropped retain each get a line here
// even when the extension fails open and the agent keeps working.
// Append-only JSONL at ~/.hindsight/diagnostics.log (HINDSIGHT_DIAG_FILE
// override), rotated to `.1` at ~1MB. Sync writes like the debug log —
// diagnostics must never reorder, and must never break the extension.
const DIAG_ROTATE_BYTES = 1_000_000;
const DIAG_MAX_FIELD_CHARS = 2_000;
const DIAG_PREVIEW_CHARS = 120;
/** Resolve the diagnostics file path (HINDSIGHT_DIAG_FILE wins). */
export function diagFilePath() {
    const fromEnv = process.env.HINDSIGHT_DIAG_FILE?.trim();
    return fromEnv || join(homedir(), ".hindsight", "diagnostics.log");
}
/** Clip a string for a diag field. */
export function diagPreview(text, chars = DIAG_PREVIEW_CHARS) {
    const compact = text.replace(/\s+/g, " ").trim();
    return compact.length > chars ? `${compact.slice(0, chars)}…` : compact;
}
function diagSanitizeFields(fields) {
    const out = {};
    for (const [key, value] of Object.entries(fields)) {
        if (value === undefined)
            continue;
        if (typeof value === "string")
            out[key] = diagClip(value);
        else if (value instanceof Error)
            out[key] = diagClip(`${value.name}: ${value.message}`);
        else if (typeof value === "object" && value !== null) {
            try {
                out[key] = diagClip(JSON.stringify(value));
            }
            catch {
                out[key] = "[unserializable]";
            }
        }
        else
            out[key] = value;
    }
    return out;
}
function diagClip(text) {
    return text.length > DIAG_MAX_FIELD_CHARS ? `${text.slice(0, DIAG_MAX_FIELD_CHARS)}…` : text;
}
let diagSizeChecked = false;
/** Record one diagnostics event. Never throws, never blocks. */
export function diag(event, fields = {}) {
    if (process.env.HINDSIGHT_DIAG === "0")
        return; // hard off-switch
    let line;
    try {
        line = JSON.stringify({ t: new Date().toISOString(), event, ...diagSanitizeFields(fields) });
    }
    catch {
        return;
    }
    try {
        const path = diagFilePath();
        if (!diagSizeChecked) {
            diagSizeChecked = true;
            try {
                const size = statSync(path).size;
                if (size > DIAG_ROTATE_BYTES) {
                    rmSync(`${path}.1`, { force: true });
                    renameSync(path, `${path}.1`);
                }
            }
            catch {
                // no file yet — the append creates it
            }
        }
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, `${line}\n`, "utf8");
    }
    catch {
        // Unwritable path, disk full — drop the line.
    }
}
function log(msg) {
    if (!DEBUG)
        return;
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    try {
        mkdirSync(join(homedir(), ".hindsight"), { recursive: true });
        appendFileSync(LOG_PATH, line);
    }
    catch (_) { }
}
/** Format the frozen core-memory section. Undefined when there is no core. */
export function formatCoreSection(core) {
    if (!core.length)
        return undefined;
    return ("[core] Stable preferences and conventions " +
        "(prioritize recent when conflicting; ignore what is not useful):\n" +
        core.map((m) => `- ${m.text}`).join("\n"));
}
/** Format the once-per-session context section header around a frozen body. */
export function formatContextSection(body, goalExcerpt) {
    const goal = goalExcerpt ? ` Recalled for "${goalExcerpt}".` : "";
    return `[context]${goal}\n${body.trim()}`;
}
/** Assemble the injected memory block. Undefined when no section has content. */
export function buildMemoryBlock(sections) {
    const parts = [sections.core, sections.context, sections.global].filter(Boolean);
    if (!parts.length)
        return undefined;
    return (`<hindsight_memories>\n` +
        parts.join("\n\n") +
        `\nFor deeper lookups, call hindsight_recall or hindsight_reflect.` +
        `\n</hindsight_memories>`);
}
const GOAL_EXCERPT_CHARS = 80;
function goalExcerptOf(prompt) {
    const compact = prompt.replace(/\s+/g, " ").trim();
    return compact.length > GOAL_EXCERPT_CHARS ? `${compact.slice(0, GOAL_EXCERPT_CHARS)}…` : compact;
}
/**
 * Cheap stable fingerprint of one retained turn (djb2 over prompt + transcript
 * bytes). Used by the write-back growth gate (WS-P4): agent_end can re-fire
 * for one logical turn when pi retries a run or continues with queued
 * messages, and the duplicate signal must not double-retain.
 */
export function fingerprintTurn(prompt, transcript) {
    let hash = 5381;
    const part = `${prompt}\u0000${transcript}`;
    for (let i = 0; i < part.length; i++) {
        hash = ((hash << 5) + hash + part.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(16);
}
function parseConfigFile(filePath) {
    const raw = readFileSync(filePath, "utf-8");
    const config = {};
    for (const line of raw.split("\n")) {
        const match = line.match(/^\s*([a-zA-Z0-9_]+)\s*=\s*["']?(.*?)["']?\s*$/);
        if (match)
            config[match[1]] = match[2];
    }
    return config;
}
/**
 * API key from the OS keyring, for processes not started from a login shell (e.g. desktop
 * apps that never see ~/.zshrc). macOS: Keychain item service "hindsight", account = OS
 * user, read from the login keychain by path (SSH sessions don't search it by default).
 * Linux: libsecret item `service=hindsight` (store with `secret-tool store --label
 * Hindsight service hindsight`). Cached per process; empty when absent.
 */
let keychainApiKey;
function readKeychainApiKey() {
    if (keychainApiKey !== undefined)
        return keychainApiKey || undefined;
    const command = process.platform === "darwin"
        ? ["security", ["find-generic-password", "-s", "hindsight", "-a", userInfo().username, "-w", join(homedir(), "Library", "Keychains", "login.keychain-db")]]
        : process.platform === "linux"
            ? ["secret-tool", ["lookup", "service", "hindsight"]]
            : undefined;
    try {
        keychainApiKey = command
            ? execFileSync(command[0], command[1], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim()
            : "";
    }
    catch {
        keychainApiKey = "";
    }
    return keychainApiKey || undefined;
}
/**
 * The user's keys (global config, env, keyring) only go to a server the user chose.
 * If a project's .hindsight/config points api_url somewhere else, only that project's
 * own api_key is sent.
 */
export function resolveApiKey(global, local, env = process.env) {
    if (local.api_url && local.api_url !== global.api_url)
        return local.api_key;
    return local.api_key || global.api_key || env.HINDSIGHT_API_KEY || readKeychainApiKey();
}
function getConfig() {
    try {
        const globalCfgPath = join(homedir(), ".hindsight", "config");
        if (!existsSync(globalCfgPath))
            return null;
        const global = parseConfigFile(globalCfgPath);
        // Project-level override: .hindsight/config in CWD
        const localCfgPath = join(sessionCwd, ".hindsight", "config");
        const local = existsSync(localCfgPath) ? parseConfigFile(localCfgPath) : {};
        const merged = applyAliases({ ...global, ...local });
        applyEnvOverrides(merged);
        const recallTypesRaw = merged.recall_types;
        const recall_types = recallTypesRaw
            ? recallTypesRaw.split(",").map((t) => t.trim()).filter(Boolean)
            : ["observation"];
        const recall_budget = merged.recall_budget || "mid";
        const recall_max_tokens = merged.recall_max_tokens ? parseInt(merged.recall_max_tokens, 10) : undefined;
        const recall_timeout = merged.recall_timeout ? parseInt(merged.recall_timeout, 10) : undefined;
        const async_retain = merged.async_retain === "false" ? false : true;
        const retain_feedback = merged.retain_feedback || "status";
        const recall_enabled = merged.recall_enabled === "false" ? false : true;
        const retain_enabled = merged.retain_enabled === "false" ? false : true;
        const homedir_project = merged.homedir_project === "false" ? false : true;
        const retain_tags = (merged.retain_tags || "")
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean);
        const observation_scopes = merged.observation_scopes?.trim() || undefined;
        const retain_every_n_turns = Math.max(1, parseInt(merged.retain_every_n_turns || "1", 10) || 1);
        const retain_strip_secrets = merged.retain_strip_secrets === "false" ? false : true;
        const retain_max_message_chars = Math.max(200, parseInt(merged.retain_max_message_chars || "4000", 10) || 4000);
        const max_recall_query_tokens = parseInt(merged.max_recall_query_tokens || "500", 10) || 500;
        // Auto-inject mode resolution with migration: an explicit recall_enabled=false
        // means the user opted out of auto-injection entirely ("none"); unset/true
        // migrates to the new reflect-first default (a behavior change — see README).
        let auto_inject;
        const rawMode = (merged.auto_inject || "").trim();
        if (rawMode === "reflect" || rawMode === "recall" || rawMode === "per_message" || rawMode === "none") {
            auto_inject = rawMode;
        }
        else if (merged.recall_enabled === "false") {
            auto_inject = "none";
        }
        else {
            auto_inject = "reflect";
        }
        const reflect_timeout_ms = parseInt(merged.reflect_timeout_ms || "20000", 10) || 20000;
        const inject_timeout_ms = parseInt(merged.inject_timeout_ms || "8000", 10) || 8000;
        const inject_failure_attempts = Math.max(1, parseInt(merged.inject_failure_attempts || "2", 10) || 2);
        const inject_empty_attempts = Math.max(1, parseInt(merged.inject_empty_attempts || "5", 10) || 5);
        const min_reflect_prompt_chars = Math.max(1, parseInt(merged.min_reflect_prompt_chars || "8", 10) || 8);
        const core_memory_max_tokens = Math.max(64, parseInt(merged.core_memory_max_tokens || "256", 10) || 256);
        return {
            api_url: merged.api_url,
            api_key: resolveApiKey(global, local),
            global_bank: merged.global_bank,
            project_bank_id: merged.project_bank_id,
            recall_types,
            recall_budget,
            recall_max_tokens,
            recall_timeout,
            async_retain,
            retain_feedback,
            recall_enabled,
            retain_enabled,
            homedir_project,
            retain_tags,
            observation_scopes,
            retain_every_n_turns,
            retain_strip_secrets,
            retain_max_message_chars,
            max_recall_query_tokens,
            auto_inject,
            reflect_timeout_ms,
            inject_timeout_ms,
            inject_failure_attempts,
            inject_empty_attempts,
            min_reflect_prompt_chars,
            core_memory_max_tokens,
        };
    }
    catch (e) {
        return null;
    }
}
function writeConfigValue(filePath, key, value) {
    mkdirSync(join(filePath, ".."), { recursive: true });
    let lines = [];
    if (existsSync(filePath)) {
        lines = readFileSync(filePath, "utf-8").split("\n");
    }
    const pattern = new RegExp(`^\\s*${key}\\s*=`);
    const idx = lines.findIndex(l => pattern.test(l));
    const newLine = `${key} = "${value}"`;
    if (idx >= 0) {
        lines[idx] = newLine;
    }
    else {
        while (lines.length > 0 && lines[lines.length - 1].trim() === "")
            lines.pop();
        lines.push(newLine);
    }
    writeFileSync(filePath, lines.join("\n") + "\n");
}
// Legacy key aliases: old_key → canonical_key
const CONFIG_ALIASES = {
    bank_id: "global_bank",
    max_tokens: "recall_max_tokens",
};
function applyAliases(raw) {
    const result = { ...raw };
    for (const [oldKey, newKey] of Object.entries(CONFIG_ALIASES)) {
        if (result[oldKey] !== undefined && result[newKey] === undefined) {
            result[newKey] = result[oldKey];
        }
    }
    return result;
}
function detectLegacyKeys() {
    const issues = [];
    const globalCfgPath = join(homedir(), ".hindsight", "config");
    const localCfgPath = join(sessionCwd, ".hindsight", "config");
    const isHomeDir = sessionCwd === homedir();
    const files = [globalCfgPath];
    if (!isHomeDir && existsSync(localCfgPath))
        files.push(localCfgPath);
    for (const file of files) {
        if (!existsSync(file))
            continue;
        const raw = parseConfigFile(file);
        for (const [oldKey, newKey] of Object.entries(CONFIG_ALIASES)) {
            if (raw[oldKey] !== undefined && raw[newKey] === undefined) {
                issues.push({ file, key: oldKey, canonical: newKey });
            }
        }
    }
    return issues;
}
function migrateConfigFile(filePath) {
    const migrated = [];
    if (!existsSync(filePath))
        return migrated;
    let lines = readFileSync(filePath, "utf-8").split("\n");
    for (const [oldKey, newKey] of Object.entries(CONFIG_ALIASES)) {
        const pattern = new RegExp(`^(\\s*)${oldKey}(\\s*=)`);
        const idx = lines.findIndex(l => pattern.test(l));
        if (idx >= 0) {
            // Only migrate if canonical key doesn't already exist
            const hasCanonical = lines.some(l => new RegExp(`^\\s*${newKey}\\s*=`).test(l));
            if (!hasCanonical) {
                lines[idx] = lines[idx].replace(pattern, `$1${newKey}$2`);
                migrated.push(`${oldKey} → ${newKey}`);
            }
        }
    }
    if (migrated.length > 0) {
        writeFileSync(filePath, lines.join("\n"));
    }
    return migrated;
}
function getConfigWithSource() {
    const globalCfgPath = join(homedir(), ".hindsight", "config");
    const localCfgPath = join(sessionCwd, ".hindsight", "config");
    const isHomeDir = sessionCwd === homedir();
    const globalRaw = existsSync(globalCfgPath) ? parseConfigFile(globalCfgPath) : {};
    const localRaw = (!isHomeDir && existsSync(localCfgPath)) ? parseConfigFile(localCfgPath) : {};
    const global = applyAliases(globalRaw);
    const local = applyAliases(localRaw);
    const merged = { ...global, ...local };
    applyEnvOverrides(merged); // reflect env overrides in the /hindsight settings view
    return { global, local, merged, isHomeDir };
}
// ---------------------------------------------------------------------------
// Environment variable overrides (omp-compatible bank contract)
// ---------------------------------------------------------------------------
// omp reads HINDSIGHT_BANK_ID / HINDSIGHT_SCOPING directly from the environment
// (env beats config). Honoring the same variables here keeps the two memory
// implementations interchangeable when a launcher exports them per agent
// (e.g. agent wrappers that already steer omp this way). Precedence:
// environment > project config > global config > `project-<dirname>` default.
//
//   HINDSIGHT_BANK_ID           Replaces the project bank — the primary bank
//                               for both recall and retain.
//   HINDSIGHT_SCOPING=global    Additionally replaces global_bank with the same
//                               id, collapsing recall + retain into one flat
//                               bank per agent (omp's "global" scoping).
//   HINDSIGHT_SCOPING=per-project|per-project-tagged
//                               Overrides the project bank only; the configured
//                               global_bank stays in the recall mix. (pi-hindsight
//                               has no tag-scoped scoping; see README.)
//   Any other HINDSIGHT_SCOPING value is ignored.
//   HINDSIGHT_RETAIN_TAGS       Comma-separated static tags stamped on every
//                               retain (identity for shared-bank setups).
//
// HINDSIGHT_RETAIN_EVERY_N_TURNS (omp) has no equivalent here: retain runs at
// agent_end on every turn, so it is deliberately not read.
//
// Without HINDSIGHT_BANK_ID this is a no-op — config-driven setups are
// unaffected.
export function applyEnvOverrides(merged) {
    const bank = process.env.HINDSIGHT_BANK_ID?.trim();
    if (bank) {
        const scoping = (process.env.HINDSIGHT_SCOPING || "").trim();
        merged.project_bank_id = bank;
        // An explicitly selected bank must also work from the home directory.
        merged.homedir_project = "true";
        if (scoping === "global") {
            merged.global_bank = "";
        }
    }
    // Static identity tags per deployment (env beats config, like HINDSIGHT_BANK_ID).
    const retainTags = process.env.HINDSIGHT_RETAIN_TAGS?.trim();
    if (retainTags) {
        merged.retain_tags = retainTags;
    }
}
/**
 * Project name for a directory: the main repository's folder name when inside git, so every
 * worktree (e.g. ~/.t3/worktrees/<repo>/<branch>) and subfolder of a repo shares one bank on
 * every machine. Outside git, or if git fails, the folder name (the pre-worktree behavior).
 */
const projectNameCache = new Map();
export function projectNameForCwd(cwd) {
    const cached = projectNameCache.get(cwd);
    if (cached)
        return cached;
    let name = basename(cwd);
    try {
        const [commonDir, topLevel] = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim().split("\n");
        // Normal repo or linked worktree: <main checkout>/.git. Bare repo with worktrees:
        // <name>.git. Submodules and separate git dirs keep their git data elsewhere, so use
        // their own checkout's folder name.
        if (commonDir?.endsWith("/.git"))
            name = basename(dirname(commonDir));
        else if (commonDir?.endsWith(".git"))
            name = basename(commonDir, ".git");
        else if (topLevel)
            name = basename(topLevel);
    }
    catch { }
    projectNameCache.set(cwd, name);
    return name;
}
function getProjectBank(config) {
    if (config?.project_bank_id)
        return config.project_bank_id;
    return `project-${projectNameForCwd(sessionCwd)}`;
}
/**
 * Bank this folder used before banks followed the repository. Recall still reads it so memories
 * saved from a subfolder or worktree under its folder name stay reachable; new retains go to
 * getProjectBank().
 */
function getLegacyProjectBank(config) {
    if (config?.project_bank_id)
        return undefined;
    const legacy = `project-${basename(sessionCwd)}`;
    return legacy === getProjectBank(config) ? undefined : legacy;
}
function isHomeDirSession() {
    return sessionCwd === homedir();
}
function getRecallBanks(config) {
    const banks = new Set();
    if (config.global_bank)
        banks.add(config.global_bank);
    // Skip project bank in homedir when homedir_project is disabled
    if (!(isHomeDirSession() && config.homedir_project === false)) {
        banks.add(getProjectBank(config));
        const legacy = getLegacyProjectBank(config);
        if (legacy)
            banks.add(legacy);
    }
    return Array.from(banks);
}
function getRetainBanks(config, prompt) {
    const banks = new Set();
    const skipProject = isHomeDirSession() && config.homedir_project === false;
    if (!skipProject) {
        banks.add(getProjectBank(config));
    }
    // When homedir_project=false, skip auto-retain entirely — explicit hindsight_retain still works
    // Opt-in for global bank retention
    if (config.global_bank && (prompt.includes("#global") || prompt.includes("#me"))) {
        banks.add(config.global_bank);
    }
    return Array.from(banks);
}
/** Extract plain text from a user message's content — string or OpenAI-style
 * content-block array ([{type:"text",text:"…"}]). Never returns the raw JSON:
 * the JSON becomes the recall/reflect query and the search runs on wrapper
 * boilerplate instead of the user's words (seen live: a whole session's
 * synthesis keyed on '[{"type":"text","text":…}]'). */
export function userMessageText(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        return content
            .filter((b) => b?.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join("\n")
            .trim();
    }
    return "";
}
function getLastUserMessage(ctx, fallbackPrompt) {
    try {
        const entries = ctx.sessionManager?.getEntries() || [];
        for (let i = entries.length - 1; i >= 0; i--) {
            const e = entries[i];
            if (e.type === "message" && e.message?.role === "user") {
                const text = userMessageText(e.message.content);
                if (text)
                    return text;
            }
        }
    }
    catch (e) { }
    return fallbackPrompt;
}
async function getBankMission(config, bank) {
    try {
        const res = await fetch(`${config.api_url}/v1/default/banks/${bank}/profile`, {
            headers: { "Authorization": `Bearer ${config.api_key || ""}` }
        });
        if (!res.ok)
            return null;
        const data = await res.json();
        return data.mission || null;
    }
    catch (_) {
        return null;
    }
}
async function checkBankConfig(config, bank) {
    try {
        const res = await fetch(`${config.api_url}/v1/default/banks/${bank}/profile`, {
            headers: { "Authorization": `Bearer ${config.api_key || ""}` }
        });
        if (res.status === 401 || res.status === 403)
            return { ok: false, authError: true };
        if (!res.ok)
            return { ok: false, authError: false };
        const data = await res.json();
        return { ok: true, mission: data.mission || null };
    }
    catch (_) {
        return { ok: false, authError: false };
    }
}
async function getServerHealth(config) {
    try {
        const res = await fetch(`${config.api_url}/health`, {
            headers: { "Authorization": `Bearer ${config.api_key || ""}` }
        });
        return { ok: res.ok, status: res.status };
    }
    catch (_) {
        return { ok: false };
    }
}
async function getBankStats(config, bank) {
    try {
        const res = await fetch(`${config.api_url}/v1/default/banks/${bank}/stats`, {
            headers: { "Authorization": `Bearer ${config.api_key || ""}` }
        });
        if (!res.ok)
            return null;
        return await res.json();
    }
    catch (_) {
        return null;
    }
}
const hookStats = {
    sessionStart: {},
    recall: {},
    retain: {},
};
function readRecentLogErrors(maxLines = 20) {
    try {
        if (!existsSync(LOG_PATH))
            return [];
        const content = readFileSync(LOG_PATH, "utf-8");
        return content
            .split("\n")
            .filter(l => l.trim())
            .slice(-maxLines);
    }
    catch (_) {
        return [];
    }
}
// ---------------------------------------------------------------------------
// Retain sanitization (ported from @brycehamrick/opencode-hindsight)
// ---------------------------------------------------------------------------
/** Remove likely secrets and sensitive tokens from retained content. */
function stripSecrets(content) {
    content = content.replace(/\bAuthorization\s*[:=]\s*["']?\s*[Bb]earer\s+\S+["']?/g, "[REDACTED_AUTH]");
    content = content.replace(/\b(?:api[_-]?key|apikey|token|secret|password|passwd|pwd)\s*[:=]\s*["']?[\w\-./+=]{8,}["']?/gi, "[REDACTED_SECRET]");
    content = content.replace(/\bgh[pousr]_[A-Za-z0-9_]{36,}\b/g, "[REDACTED_GITHUB_TOKEN]");
    content = content.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_KEY]");
    content = content.replace(/-----BEGIN (RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]");
    return content;
}
/** Collapse large base64-like blobs (>=64 chars) to a length marker. */
function stripBase64(content, maxChunkLength = 64) {
    return content.replace(/([A-Za-z0-9+/]{64,}={1,2}|[A-Za-z0-9+/]{128,})/g, (match) => {
        if (match.length <= maxChunkLength)
            return match;
        return `[BASE64:${match.length}chars]`;
    });
}
/** All memory-block formats that could leak back into retained transcripts. */
function stripAllMemoryBlocks(content) {
    return content
        .replace(/<hindsight_memories>[\s\S]*?<\/hindsight_memories>/g, "")
        .replace(/<relevant_memories>[\s\S]*?<\/relevant_memories>/g, "")
        .replace(/Relevant context from memory:[\s\S]*?(?=\n\n|$)/g, "");
}
/**
 * Full prompt hygiene: a superset of stripAllMemoryBlocks that also removes
 * host-injected wrapper blocks. Hosts and other plugins prepend tagged blocks
 * (a `<system-reminder>`, a `<context key="…">` instructions entry) ahead of
 * the user's words; left in, that boilerplate becomes the head of every
 * recall query and reflect goal, so the search runs on the wrapper and never
 * reaches what the user actually asked. (MEMORY_PIPELINE_PLAN.md WS-P3)
 */
export function stripInjectedMemory(content) {
    return stripAllMemoryBlocks(content
        .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/g, "")
        .replace(/<context\b[^>]*>[\s\S]*?<\/context>/g, ""))
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}
/**
 * Byte-aware token bound for outgoing queries.
 *
 * Servers reject recall queries over ~500 tokens with HTTP 400, which costs
 * the turn its memory on long or non-Latin prompts. A byte-level BPE token
 * never covers less than one UTF-8 byte, so charging non-ASCII its byte length
 * is a true ceiling; ASCII is conservatively charged at half a token per
 * character. The cut preserves the query's head, where the user's ask lives.
 *
 * This is a *query-path* bound, distinct from rough chars/4 estimates used
 * for budget-trimming recalled results (a cap, not a bill).
 * (MEMORY_PIPELINE_PLAN.md WS-P3)
 */
export function boundQueryTokens(text, maxTokens) {
    if (maxTokens <= 0 || !text)
        return maxTokens <= 0 ? "" : text;
    let cost = 0;
    let end = 0;
    for (const ch of text) {
        const cp = ch.codePointAt(0);
        cost += cp < 0x80 ? 0.5 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
        if (cost > maxTokens)
            break;
        end += ch.length;
    }
    return text.slice(0, end);
}
function sanitizeTranscript(transcript, config) {
    if (config.retain_strip_secrets !== false) {
        transcript = stripSecrets(transcript);
        transcript = stripBase64(transcript);
    }
    return stripInjectedMemory(transcript);
}
/** Trivial-prompt filter: short acknowledgements that carry no memory value. */
function isTrivialPrompt(prompt) {
    if (prompt.length < 5)
        return true;
    const t = prompt.trim().toLowerCase();
    return /^\s*(ok|okay|yes|no|thanks|thank you|continue|next|done|sure|stop|go ahead|sounds good|got it|perfect|great|cool|nice|yep|nope|k|sounds good to me)\s*[.!?]*\s*$/.test(t);
}
const OPERATIONAL_TOOLS = [
    "bash", "nu", "process", "read", "write", "edit",
    "grep", "ast_grep_search", "ast_grep_replace", "lsp_navigation"
];
export const GLOBAL_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const PROJECT_TTL_SECONDS = 24 * 60 * 60; // 24 hours
export const GLOBAL_RETAIN_MISSION = "Focus on user preferences, communication style, workflow habits, and recurring patterns across projects. Deprioritize one-time events and project-specific implementation details.";
export const GLOBAL_OBSERVATIONS_MISSION = "Observations are durable user preferences, coding conventions, tooling decisions, and workflow patterns. Focus on what the user consistently does or prefers — not one-time events or actions. Merge repeated patterns into single observations. Highlight when behavior contradicts previous observations.";
export const PROJECT_RETAIN_MISSION = "Focus on coding conventions, architecture decisions, tech stack choices, project-specific patterns, and user preferences within this codebase. Deprioritize one-time events and transient debugging steps.";
export const PROJECT_OBSERVATIONS_MISSION = "Observations are durable user preferences, coding conventions, tooling decisions, and workflow patterns. Also capture key project context: architecture decisions, tech stack choices, known constraints, and established patterns in the codebase. Focus on what persists across sessions — not one-time events or actions. Merge repeated patterns into single observations. Highlight when behavior contradicts previous observations.";
export function getMissionCachePath() {
    return join(homedir(), ".hindsight", "mission-cache.json");
}
export function loadMissionCache() {
    try {
        const path = getMissionCachePath();
        if (!existsSync(path)) {
            return { global: {}, project: {} };
        }
        const data = readFileSync(path, "utf-8");
        return JSON.parse(data);
    }
    catch (_) {
        return { global: {}, project: {} };
    }
}
export function saveMissionCache(cache) {
    try {
        const path = getMissionCachePath();
        mkdirSync(join(homedir(), ".hindsight"), { recursive: true });
        writeFileSync(path, JSON.stringify(cache, null, 2));
    }
    catch (_) { }
}
export function isCacheStale(timestamp, isGlobal) {
    if (!timestamp)
        return true;
    const ttl = isGlobal ? GLOBAL_TTL_SECONDS : PROJECT_TTL_SECONDS;
    return Date.now() / 1000 - timestamp > ttl;
}
export async function setupBankMission(config, bank, isGlobal) {
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);
        const getRes = await fetch(`${config.api_url}/v1/default/banks/${bank}/config`, {
            headers: { "Authorization": `Bearer ${config.api_key || ""}` },
            signal: controller.signal
        });
        clearTimeout(timeout);
        if (!getRes.ok)
            return;
        const getData = await getRes.json();
        const cfg = getData.config || {};
        if (cfg.retain_mission != null && cfg.observations_mission != null)
            return;
        const retainMission = isGlobal ? GLOBAL_RETAIN_MISSION : PROJECT_RETAIN_MISSION;
        const observationsMission = isGlobal ? GLOBAL_OBSERVATIONS_MISSION : PROJECT_OBSERVATIONS_MISSION;
        const updates = {};
        if (cfg.retain_mission == null)
            updates.retain_mission = retainMission;
        if (cfg.observations_mission == null)
            updates.observations_mission = observationsMission;
        if (Object.keys(updates).length === 0)
            return;
        const patchController = new AbortController();
        const patchTimeout = setTimeout(() => patchController.abort(), 10000);
        const patchRes = await fetch(`${config.api_url}/v1/default/banks/${bank}/config`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${config.api_key || ""}`
            },
            body: JSON.stringify({ updates }),
            signal: patchController.signal
        });
        clearTimeout(patchTimeout);
        if (patchRes.ok) {
            const cache = loadMissionCache();
            const cacheKey = isGlobal ? "global" : "project";
            if (!cache[cacheKey])
                cache[cacheKey] = {};
            cache[cacheKey][bank] = Math.floor(Date.now() / 1000);
            saveMissionCache(cache);
            log(`setupBankMission: ${bank} updated (global=${isGlobal})`);
        }
    }
    catch (_) { }
}
export async function runMissionAutoSetup(config) {
    const cache = loadMissionCache();
    const banksToCheck = [];
    if (config.global_bank) {
        banksToCheck.push({ bank: config.global_bank, isGlobal: true });
    }
    const projectBank = getProjectBank(config);
    if (projectBank) {
        banksToCheck.push({ bank: projectBank, isGlobal: false });
    }
    for (const { bank, isGlobal } of banksToCheck) {
        const cacheKey = isGlobal ? "global" : "project";
        const entry = cache[cacheKey]?.[bank];
        if (!isCacheStale(entry, isGlobal))
            continue;
        await setupBankMission(config, bank, isGlobal);
    }
}
/** Count diag events in the last 24h from the JSONL log (best-effort). */
function recentDiagCounts() {
    try {
        const path = diagFilePath();
        if (!existsSync(path))
            return null;
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        const counts = {};
        // Tail-friendly read: last 512KB is ample for 24h of events at our volume
        const stat = statSync(path);
        const fd = openSync(path, "r");
        try {
            const start = Math.max(0, stat.size - 512 * 1024);
            const buf = Buffer.alloc(stat.size - start);
            readSync(fd, buf, 0, buf.length, start);
            for (const line of buf.toString("utf8").split("\n")) {
                if (!line.trim())
                    continue;
                let evt;
                try {
                    evt = JSON.parse(line);
                }
                catch {
                    continue;
                }
                if (!evt?.t || Date.parse(evt.t) < cutoff || !evt.event)
                    continue;
                counts[evt.event] = (counts[evt.event] ?? 0) + 1;
            }
        }
        finally {
            closeSync(fd);
        }
        return counts;
    }
    catch {
        return null;
    }
}
// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------
const MAX_RECALL_ATTEMPTS = 3; // retained: referenced by legacy test.ts simulations
const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_BACKOFF_MS = [10000, 20000, 40000];
function isRateLimitError(status, body) {
    return status === 429 || body.includes("429") || body.includes("TooManyRequestsError");
}
async function fetchWithRateLimitRetry(url, options, label) {
    for (let attempt = 0; attempt <= RATE_LIMIT_RETRIES; attempt++) {
        const res = await fetch(url, options);
        if (res.ok)
            return { res, rateLimitExhausted: false };
        const errorBody = await res.text();
        if (!isRateLimitError(res.status, errorBody)) {
            // Non-rate-limit error — return immediately, caller handles it
            log(`${label}: HTTP ${res.status} - ${errorBody.slice(0, 200)}`);
            return { res, rateLimitExhausted: false };
        }
        if (attempt < RATE_LIMIT_RETRIES) {
            const delay = RATE_LIMIT_BACKOFF_MS[attempt];
            log(`${label}: rate-limited (429), retrying in ${delay}ms (attempt ${attempt + 1}/${RATE_LIMIT_RETRIES})`);
            await new Promise((r) => setTimeout(r, delay));
        }
        else {
            log(`${label}: rate-limited (429), exhausted ${RATE_LIMIT_RETRIES} retries`);
            return { res, rateLimitExhausted: true };
        }
    }
    // unreachable, but satisfy TS
    throw new Error("unreachable");
}
export function isSubagentChildProcess(env = process.env) {
    return env.PI_SUBAGENT_CHILD === "1";
}
/** Multi-bank parallel recall with per-bank timeout + rate-limit retry.
 * Returns per-bank raw result texts (no [Bank:] prefixes — callers format). */
async function recallBanks(config, banks, query, opts) {
    let ok = false;
    let authFailed = false;
    let rateLimited = false;
    const reqBody = {
        query,
        budget: config.recall_budget,
        query_timestamp: new Date().toISOString(),
        types: opts.types ?? config.recall_types,
    };
    const maxTokens = opts.maxTokens ?? config.recall_max_tokens;
    if (maxTokens !== undefined)
        reqBody.max_tokens = maxTokens;
    if (opts.tags) {
        reqBody.tags = opts.tags;
        reqBody.tags_match = opts.tagsMatch ?? "any_strict";
    }
    const perBank = await Promise.all(banks.map(async (bank) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? config.recall_timeout ?? 10000);
        try {
            const { res, rateLimitExhausted } = await fetchWithRateLimitRetry(`${config.api_url}/v1/default/banks/${bank}/memories/recall`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${config.api_key || ""}`,
                },
                body: JSON.stringify(reqBody),
                signal: controller.signal,
            }, `${opts.label}: bank=${bank}`);
            if (rateLimitExhausted) {
                rateLimited = true;
                return [];
            }
            if (!res.ok) {
                if (res.status === 401 || res.status === 403)
                    authFailed = true;
                return [];
            }
            ok = true;
            const data = await res.json();
            return (data.results || []).map((r) => String(r.text));
        }
        catch (e) {
            log(`${opts.label}: bank=${bank} error ${e}`);
            return [];
        }
        finally {
            clearTimeout(timeout);
        }
    }));
    return { ok, results: perBank.flat(), authFailed, rateLimited };
}
/** Single-bank reflect with timeout. 404/405 means the server predates the
 * v1.2.0 endpoint move — a permanent failure the fallback handles. */
async function reflectBank(config, bank, query, timeoutMs) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        // v1.2.0 moved reflect off the memories subpath (405 on .../memories/reflect).
        const res = await fetch(`${config.api_url}/v1/default/banks/${bank}/reflect`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${config.api_key || ""}`,
            },
            body: JSON.stringify({ query }),
            signal: controller.signal,
        });
        if (!res.ok) {
            const bodyText = typeof res.text === "function" ? await Promise.resolve(res.text()).catch(() => "") : "";
            const permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
            return { ok: false, error: `HTTP ${res.status} ${String(bodyText).slice(0, 120)}`, permanent };
        }
        const data = await res.json();
        // v1.2.0 reflect returns {text: "…"} (verified live); older builds used
        // {synthesis}. Accept both — the official client reads .text.
        const synthesis = typeof data.text === "string" && data.text.trim()
            ? data.text
            : typeof data.synthesis === "string"
                ? data.synthesis
                : "";
        return { ok: true, body: synthesis };
    }
    catch (e) {
        return { ok: false, error: String(e) };
    }
    finally {
        clearTimeout(timeout);
    }
}
const RECALL_CACHE_MAX = 100;
export function createInjectionEngine(args) {
    const sessions = new Map();
    function sessionOf() {
        // pi runs one extension instance per session; a single implicit session slot
        return sessions.get("") ?? createSession();
    }
    function createSession() {
        const s = {
            inject: { state: { status: "unresolved" }, failAttempts: 0, emptyAttempts: 0, delivered: false },
            coreBlock: undefined,
            coreFetch: null,
            turns: 0,
            lastPrompt: undefined,
            recallCache: new Map(),
        };
        sessions.set("", s);
        return s;
    }
    function reset() {
        sessions.clear();
    }
    /** Fetch + freeze the core-memory section once per session. null = empty. */
    async function ensureCoreFrozen(config) {
        const s = sessionOf();
        if (s.coreBlock !== undefined)
            return;
        if (s.coreFetch)
            return await s.coreFetch;
        const fetch = (async () => {
            try {
                const banks = getRecallBanks(config);
                const startedAt = Date.now();
                const r = await recallBanks(config, banks, CORE_MEMORY_QUERY, {
                    timeoutMs: config.recall_timeout ?? 10000,
                    maxTokens: config.core_memory_max_tokens,
                    types: ["world"],
                    tags: ["core"],
                    tagsMatch: "any_strict",
                    label: "core-memory",
                });
                // Fail-open: a transient failure is indistinguishable from empty; the
                // cost is a core-less session, never a broken one.
                s.coreBlock = r.ok ? (formatCoreSection(r.results.map((t) => ({ text: t }))) ?? null) : null;
                diag("core_loaded", { ms: Date.now() - startedAt, count: r.ok ? r.results.length : -1 });
            }
            catch {
                s.coreBlock = null;
                diag("core_failed", { error: "exception" });
            }
        })();
        s.coreFetch = fetch;
        try {
            await fetch;
        }
        finally {
            s.coreFetch = null;
        }
    }
    const CORE_MEMORY_QUERY = "core memories user preferences project conventions persistent decisions";
    /** Format recall results as the context body (recall + fallback paths). */
    function formatRecallBody(results) {
        return results.map((t) => `- ${t}`).join("\n");
    }
    /**
     * The once-per-session source run. Called only while unresolved and only on
     * a substantive new prompt. Returns the frozen block for THIS turn if the
     * answer just arrived (delivery happens here — once — in pi's model).
     */
    async function runSource(config, prompt) {
        const s = sessionOf();
        const inj = s.inject;
        if (inj.state.status !== "unresolved")
            return {};
        // Trivially short prompts ("hi", "ok") are skipped WITHOUT consuming an
        // attempt, so an opener doesn't burn the session's synthesis on garbage.
        const trimmed = prompt.trim();
        if (trimmed.length < (config.min_reflect_prompt_chars ?? 8)) {
            log(`inject: skip short prompt (${trimmed.length} chars < ${config.min_reflect_prompt_chars ?? 8})`);
            diag("inject_skip_short", { len: trimmed.length });
            return {};
        }
        const query = boundQueryTokens(trimmed, config.max_recall_query_tokens ?? 500);
        const banks = getRecallBanks(config);
        let source;
        let globalSection;
        let viaFallback = false;
        if (config.auto_inject === "reflect") {
            // Reflect on the project bank (the session's primary); recall the global
            // bank in parallel as a trimmed [global] section (WS-P1 multi-bank decision).
            const projectBank = getProjectBank(config);
            const reflectPromise = reflectBank(config, projectBank, query, config.reflect_timeout_ms ?? 20000);
            const globalBank = config.global_bank && config.global_bank !== projectBank ? config.global_bank : null;
            const globalPromise = globalBank
                ? recallBanks(config, [globalBank], query, {
                    timeoutMs: config.inject_timeout_ms ?? 8000,
                    maxTokens: Math.min(config.recall_max_tokens ?? 512, 256),
                    label: "inject-global",
                })
                : null;
            source = await reflectPromise;
            if (globalPromise) {
                const g = await globalPromise;
                if (g.ok && g.results.length) {
                    globalSection = `[global] Cross-project memories:\n${formatRecallBody(g.results.slice(0, 5))}`;
                }
            }
        }
        else {
            // "recall" mode: parallel recall across all banks (pre-1.7 behavior)
            const r = await recallBanks(config, banks, query, {
                timeoutMs: config.recall_timeout ?? 10000,
                label: "inject-recall",
            });
            source = r.ok
                ? { ok: true, body: formatRecallBody(r.results) }
                : { ok: false, error: r.authFailed ? "auth" : r.rateLimited ? "rate-limited" : "unreachable", permanent: r.authFailed };
        }
        // ── Reflect fallback chain (WS-P2) ─────────────────────────────────────
        // A reflect failure does not cost the session its memory: one
        // retrieval-only recall runs instead, under its own retrieval budget
        // (inject_timeout_ms, counted from the fallback's start — the same total
        // budget the official package uses). A non-empty fallback body becomes
        // the answer; an EMPTY fallback keeps the original result's semantics
        // (a permanent 4xx still resolves immediately — retrying cannot help).
        let fallbackBody;
        if (!source.ok && config.auto_inject === "reflect") {
            log(`inject: reflect failed (${source.error}), falling back to recall`);
            diag("reflect_failed", { error: source.error, permanent: source.permanent === true, query: diagPreview(query) });
            const fb = await recallBanks(config, banks, query, {
                timeoutMs: config.inject_timeout_ms ?? 8000,
                label: "inject-fallback",
            });
            if (fb.ok && fb.results.length) {
                fallbackBody = formatRecallBody(fb.results);
                diag("reflect_fallback_ok", { chars: fallbackBody.length });
            }
            else {
                diag("reflect_fallback_empty");
            }
        }
        if (fallbackBody !== undefined) {
            source = { ok: true, body: fallbackBody };
            viaFallback = true;
        }
        // ── Resolve the tri-state ──
        if (source.ok) {
            const body = source.body.trim();
            const hasGlobal = globalSection !== undefined;
            if (body || hasGlobal) {
                inj.state = { status: "answer", text: body || "", goalExcerpt: goalExcerptOf(trimmed), via: viaFallback ? "fallback" : config.auto_inject };
                inj.delivered = false;
                diag("inject_ok", {
                    chars: body.length,
                    goal: inj.state.goalExcerpt,
                    via: inj.state.via,
                    core: s.coreBlock ? s.coreBlock.length : 0,
                });
                const block = buildMemoryBlock({
                    core: s.coreBlock ?? undefined,
                    context: body ? formatContextSection(body, inj.state.goalExcerpt) : undefined,
                    global: globalSection,
                });
                return { block: block ?? undefined, snippet: body.slice(0, 200), count: undefined };
            }
            // Ran and matched nothing: an empty answer consumes an empty-attempt.
            inj.emptyAttempts++;
            if (inj.emptyAttempts >= (config.inject_empty_attempts ?? 5))
                inj.state = { status: "empty" };
            log(`inject: empty (attempt ${inj.emptyAttempts}/${config.inject_empty_attempts ?? 5})`);
            diag("inject_empty", { emptyAttempts: inj.emptyAttempts });
            return {};
        }
        if (source.permanent) {
            // A 4xx fails identically on every later turn — resolve now rather than
            // spend the session's second attempt on a call that cannot succeed.
            inj.state = { status: "empty" };
            log(`inject: permanent failure (${source.error}), resolving empty`);
            diag("inject_failed", { permanent: true, error: source.error });
            return {};
        }
        inj.failAttempts++;
        if (inj.failAttempts >= (config.inject_failure_attempts ?? 2))
            inj.state = { status: "empty" };
        log(`inject: failed (attempt ${inj.failAttempts}/${config.inject_failure_attempts ?? 2}): ${source.error}`);
        diag("inject_failed", { failAttempts: inj.failAttempts, error: source.error });
        return {};
    }
    /** per_message mode: recall for this prompt through the cache. */
    async function perMessageBlock(config, prompt) {
        const s = sessionOf();
        const query = boundQueryTokens(prompt.trim(), config.max_recall_query_tokens ?? 500);
        const cached = s.recallCache.get(query);
        let results;
        if (cached) {
            results = cached;
        }
        else {
            const r = await recallBanks(config, getRecallBanks(config), query, {
                timeoutMs: config.recall_timeout ?? 10000,
                label: "inject-per-message",
            });
            results = r.ok ? r.results : [];
            s.recallCache.set(query, results);
            if (s.recallCache.size > RECALL_CACHE_MAX) {
                const first = s.recallCache.keys().next().value;
                if (first)
                    s.recallCache.delete(first);
            }
        }
        if (!results.length)
            return {};
        const body = formatRecallBody(results);
        return {
            block: buildMemoryBlock({ context: formatContextSection(body, goalExcerptOf(prompt)) }),
            snippet: results[0].slice(0, 200),
            count: results.length,
        };
    }
    /**
     * The before_agent_start entry point. Returns the message to inject this
     * turn, or undefined. In reflect/recall modes the block is computed once and
     * delivered only on the turn the answer arrived; per_message computes per
     * substantive prompt.
     */
    async function onBeforeAgentStart(config, rawPrompt) {
        const mode = config.auto_inject;
        if (mode === "none")
            return undefined;
        const s = sessionOf();
        const prompt = rawPrompt ? boundQueryTokens(stripInjectedMemory(rawPrompt).trim(), config.max_recall_query_tokens ?? 500) : "";
        s.turns++;
        if (prompt)
            s.lastPrompt = prompt;
        if (mode === "per_message") {
            if (!prompt)
                return undefined;
            const out = await perMessageBlock(config, prompt);
            if (out.block)
                args.onInject({ chars: out.block.length, via: mode ?? "reflect", snippet: out.snippet ?? "" });
            return out;
        }
        if (injStateIsDelivered(s))
            return undefined;
        if (!prompt)
            return undefined;
        // Core freeze runs once, before the first source attempt (fail-open).
        if (s.coreBlock === undefined) {
            await ensureCoreFrozen(config);
        }
        const out = await runSource(config, prompt);
        if (out.block) {
            s.inject.delivered = true;
            args.onInject({ chars: out.block.length, via: mode ?? "reflect", snippet: out.snippet ?? "" });
            return out;
        }
        return undefined;
    }
    function injStateIsDelivered(s) {
        return s.inject.state.status === "answer" && s.inject.delivered;
    }
    return {
        onBeforeAgentStart,
        ensureCoreFrozen,
        reset,
        sessionOf, // for tests
    };
}
export default function hindsightExtension(pi) {
    if (isSubagentChildProcess()) {
        log("extension disabled in PI_SUBAGENT_CHILD session");
        return;
    }
    let recallAttempts = 0; // repurposed: only for "not configured" status-line dedupe
    let retainSuccessCount = 0;
    let retainEligibleCount = 0;
    let currentPrompt = "";
    // Track user input for fallback
    pi.on("input", async (event) => {
        if (event.input)
            currentPrompt = event.input;
        else if (event.text)
            currentPrompt = event.text;
    });
    pi.on("session_start", async (_event, ctx) => {
        sessionCwd = ctx.cwd || process.cwd();
        recallAttempts = 0;
        injection.reset();
        hookStats.sessionStart = { firedAt: new Date().toISOString(), result: "ok" };
        hookStats.recall = {};
        hookStats.retain = {};
        retainSuccessCount = 0;
        retainEligibleCount = 0;
        userTurnCount = 0;
        retainedTurnCount = 0;
        pendingTurns = [];
        lastTurnFingerprint = undefined;
        ctx.ui.setStatus("hindsight", undefined);
        log("session_start: state reset");
        const config = getConfig();
        if (config) {
            const banks = getRecallBanks(config);
            if (banks.length === 0) {
                ctx.ui.setStatus("hindsight", "⚠ no banks — /hindsight settings to configure");
                ctx.ui.notify("Hindsight has no active banks. Memory recall and retain are disabled.\n" +
                    "\n" +
                    "Fix: run /hindsight settings and set global_bank, or set homedir_project = true.", "warning");
                log("session_start: no active banks — global_bank not set and homedir_project=false in home dir");
            }
            const legacyIssues = detectLegacyKeys();
            if (legacyIssues.length > 0) {
                const keys = legacyIssues.map(i => `${i.key} → ${i.canonical}`).join(", ");
                ctx.ui.setStatus("hindsight", "⚠ outdated config — run /hindsight doctor");
                ctx.ui.notify(`Your config uses deprecated keys: ${keys}\n` +
                    "Run /hindsight doctor to auto-migrate, or update manually.", "warning");
                log(`session_start: legacy keys detected: ${keys}`);
            }
            // Fire-and-forget warm-up ping to wake server before before_agent_start
            if (config.api_url) {
                fetch(`${config.api_url}/health`, {
                    headers: { "Authorization": `Bearer ${config.api_key || ""}` }
                }).then(() => log("session_start: warm-up ping ok"))
                    .catch(() => log("session_start: warm-up ping failed (server may be cold)"));
            }
            // Fire-and-forget mission auto-setup
            runMissionAutoSetup(config).catch(() => { });
        }
    });
    pi.on("session_compact", async (_event, ctx) => {
        // Compaction summarizes/wipes the raw context — flush any gated-but-unretained
        // turns first so the source material isn't lost.
        await flushPendingTurns(ctx, "compact");
        sessionCwd = ctx.cwd || process.cwd();
        // Re-arm the engine: the wiped context needs fresh memory, and this is
        // deliberately better than the opencode mapping (WS-P1).
        injection.reset();
        recallAttempts = 0;
        retainSuccessCount = 0;
        retainEligibleCount = 0;
        userTurnCount = 0;
        retainedTurnCount = 0;
        pendingTurns = [];
        lastTurnFingerprint = undefined;
        ctx.ui.setStatus("hindsight", undefined);
        log("session_compact: state reset");
    });
    pi.registerMessageRenderer("hindsight-recall", (message, _options, theme) => {
        const count = message.details?.count ?? 0;
        const snippet = message.details?.snippet ?? "";
        let text = theme.fg("accent", "🧠 Hindsight");
        text += theme.fg("muted", ` recalled ${count} ${count === 1 ? "memory" : "memories"}`);
        if (snippet) {
            text += "\n" + theme.fg("dim", snippet);
        }
        return new Text(text, 0, 0);
    });
    pi.registerMessageRenderer("hindsight-retain", (message, _options, theme) => {
        const banks = message.details?.banks ?? [];
        let text = theme.fg("accent", "💾 Hindsight");
        text += theme.fg("muted", ` saved turn to memory`);
        if (banks.length > 0) {
            text += theme.fg("dim", ` → ${banks.join(", ")}`);
        }
        return new Text(text, 0, 0);
    });
    pi.registerMessageRenderer("hindsight-retain-failed", (_message, _options, theme) => {
        let text = theme.fg("error", "💾 Hindsight");
        text += theme.fg("muted", " retain failed - use ");
        text += theme.fg("accent", "hindsight_retain");
        text += theme.fg("muted", " to save manually");
        return new Text(text, 0, 0);
    });
    // -----------------------------------------------------------------------
    // Explicit Manual Tools (for when the background loop isn't enough)
    // -----------------------------------------------------------------------
    pi.registerTool({
        name: "hindsight_recall",
        label: "Hindsight Recall",
        description: "Recall relevant context, conventions, or past solutions from the team memory. Use this when the user explicitly asks you to search memory.",
        parameters: Type.Object({
            query: Type.String()
        }),
        async execute(_id, params) {
            const { query } = params;
            const config = getConfig();
            if (!config || !config.api_url)
                return { content: [{ type: "text", text: "Hindsight not configured." }], details: {}, isError: true };
            const banks = getRecallBanks(config);
            const boundedQuery = boundQueryTokens(stripInjectedMemory(query).trim(), config.max_recall_query_tokens ?? 500);
            if (!boundedQuery) {
                return { content: [{ type: "text", text: "Query is empty after stripping injected memory blocks." }], details: {}, isError: true };
            }
            try {
                const recallPromises = banks.map(async (bank) => {
                    const reqBody = { query: boundedQuery, budget: config.recall_budget, query_timestamp: new Date().toISOString(), types: config.recall_types };
                    if (config.recall_max_tokens !== undefined)
                        reqBody.max_tokens = config.recall_max_tokens;
                    const controller = new AbortController();
                    const timeout = setTimeout(() => controller.abort(), config.recall_timeout ?? 10000);
                    try {
                        const { res, rateLimitExhausted } = await fetchWithRateLimitRetry(`${config.api_url}/v1/default/banks/${bank}/memories/recall`, {
                            method: "POST",
                            headers: {
                                "Content-Type": "application/json",
                                "Authorization": `Bearer ${config.api_key || ""}`
                            },
                            body: JSON.stringify(reqBody),
                            signal: controller.signal
                        }, `hindsight_recall: bank=${bank}`);
                        if (rateLimitExhausted)
                            return { __rateLimited: true };
                        if (!res.ok)
                            return [];
                        const data = await res.json();
                        return (data.results || []).map((r) => `[Bank: ${bank}] - ${r.text}`);
                    }
                    catch (e) {
                        log(`hindsight_recall: bank=${bank} error ${e}`);
                        return [];
                    }
                    finally {
                        clearTimeout(timeout);
                    }
                });
                const resultsArrays = await Promise.all(recallPromises);
                if (resultsArrays.some((r) => r?.__rateLimited)) {
                    return { content: [{ type: "text", text: "Recall rate-limited — reranker quota exceeded (Cohere Trial key: 10 calls/min). Upgrade at https://dashboard.cohere.com/api-keys or switch reranker provider on the Hindsight server." }], details: {}, isError: true };
                }
                const allResults = resultsArrays.flat();
                if (allResults.length > 0) {
                    return { content: [{ type: "text", text: allResults.join("\n\n") }], details: {} };
                }
                return { content: [{ type: "text", text: "No memories found." }], details: {} };
            }
            catch (e) {
                return { content: [{ type: "text", text: `Error: ${e}` }], details: {}, isError: true };
            }
        }
    });
    pi.registerTool({
        name: "hindsight_retain",
        label: "Hindsight Retain",
        description: "Force-save an explicit insight to memory. Only use when explicitly requested by the user, as normal conversation is auto-retained.",
        parameters: Type.Object({
            content: Type.String({ description: "The rich context to save" })
        }),
        async execute(_id, params) {
            const { content } = params;
            const config = getConfig();
            if (!config || !config.api_url)
                return { content: [{ type: "text", text: "Hindsight not configured." }], details: {}, isError: true };
            const isHomeDirNoProject = isHomeDirSession() && config.homedir_project === false;
            const bank = isHomeDirNoProject
                ? (config.global_bank ?? null)
                : getProjectBank(config);
            if (!bank)
                return { content: [{ type: "text", text: "Hindsight: no bank available. Set global_bank in ~/.hindsight/config." }], details: {}, isError: true };
            try {
                const res = await fetch(`${config.api_url}/v1/default/banks/${bank}/memories`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${config.api_key || ""}`
                    },
                    body: JSON.stringify({ items: [{ content, context: "pi coding session: explicit user save", timestamp: new Date().toISOString(), ...((config.retain_tags?.length ?? 0) > 0 && { tags: config.retain_tags }), ...(config.observation_scopes && { observation_scopes: config.observation_scopes }) }], async: false })
                });
                if (res.ok)
                    return { content: [{ type: "text", text: "Memory explicitly retained." }], details: {} };
                return { content: [{ type: "text", text: "Failed to retain memory." }], details: {}, isError: true };
            }
            catch (e) {
                return { content: [{ type: "text", text: `Error: ${e}` }], details: {}, isError: true };
            }
        }
    });
    pi.registerTool({
        name: "hindsight_reflect",
        label: "Hindsight Reflect",
        description: "Synthesize context from memory to answer a question.",
        parameters: Type.Object({
            query: Type.String()
        }),
        async execute(_id, params) {
            const { query } = params;
            const config = getConfig();
            if (!config || !config.api_url)
                return { content: [{ type: "text", text: "Hindsight not configured." }], details: {}, isError: true };
            const bank = getProjectBank(config);
            try {
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), config.recall_timeout ?? 10000);
                const reflectQuery = boundQueryTokens(stripInjectedMemory(query).trim(), config.max_recall_query_tokens ?? 500);
                // v1.2.0 moved reflect off the memories subpath (405 on .../memories/reflect).
                const res = await fetch(`${config.api_url}/v1/default/banks/${bank}/reflect`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${config.api_key || ""}`
                    },
                    body: JSON.stringify({ query: reflectQuery }),
                    signal: controller.signal
                });
                clearTimeout(timeout);
                if (res.ok) {
                    const data = await res.json();
                    // v1.2.0 returns {text}; older builds {synthesis} — accept both
                    const out = (typeof data.text === "string" && data.text.trim()) ? data.text : (data.synthesis || JSON.stringify(data));
                    return { content: [{ type: "text", text: out }], details: {} };
                }
                return { content: [{ type: "text", text: "Failed to reflect." }], details: {}, isError: true };
            }
            catch (e) {
                return { content: [{ type: "text", text: `Error: ${e}` }], details: {}, isError: true };
            }
        }
    });
    // -----------------------------------------------------------------------
    const injection = createInjectionEngine({
        config: getConfig,
        onInject: ({ chars, via, snippet }) => {
            hookStats.recall = { firedAt: new Date().toISOString(), result: "ok", detail: `${via}: ${chars} chars` };
            log(`inject: delivered ${chars} chars via ${via}`);
            void snippet;
        },
    });
    pi.on("before_agent_start", async (_event, ctx) => {
        const config = getConfig();
        if (!config || !config.api_url) {
            if (recallAttempts === 0) {
                recallAttempts = 1; // don't spam the status line every turn
                ctx.ui.setStatus("hindsight", "⚠ not configured");
            }
            return;
        }
        const rawPrompt = getLastUserMessage(ctx, currentPrompt);
        const out = await injection.onBeforeAgentStart(config, rawPrompt);
        if (out?.block) {
            ctx.ui.setStatus("hindsight", undefined);
            return {
                message: {
                    customType: "hindsight-recall",
                    content: out.block,
                    display: true,
                    details: { count: out.count ?? 0, snippet: (out.snippet ?? "").slice(0, 200) },
                },
            };
        }
    });
    // -----------------------------------------------------------------------
    // Auto-Retain (agent_end)
    // -----------------------------------------------------------------------
    // Buffered turn for gated retention: the transcript of one user turn plus
    // its user prompt, retained only every retain_every_n_turns (flushed on
    // shutdown/compact so the tail is never lost).
    let pendingTurns = [];
    let userTurnCount = 0;
    let retainedTurnCount = 0;
    // Growth fingerprint (WS-P4): fingerprint of the last buffered turn. A
    // retried or queued-message run can re-fire agent_end with the same
    // prompt + assistant content; the same logical turn must be retained once.
    let lastTurnFingerprint;
    function buildTurnTranscript(event, lastUserPrompt, config) {
        let transcript = `[role: user]\n${lastUserPrompt}\n[user:end]\n\n[role: assistant]\n`;
        const messages = event.messages || [];
        for (const msg of messages) {
            if (msg.role !== "assistant")
                continue;
            const content = msg.content;
            if (typeof content === "string") {
                transcript += `${content.slice(0, config.retain_max_message_chars ?? 4000)}\n`;
            }
            else if (Array.isArray(content)) {
                for (const block of content) {
                    if (block.type === "text") {
                        transcript += `${String(block.text).slice(0, config.retain_max_message_chars ?? 4000)}\n`;
                    }
                    else if (block.type === "tool_use") {
                        if (!OPERATIONAL_TOOLS.includes(block.name)) {
                            transcript += `[Tool Use: ${block.name}]\n`;
                            if (block.input) {
                                transcript += `${JSON.stringify(block.input).slice(0, config.retain_max_message_chars ?? 4000)}\n`;
                            }
                        }
                    }
                }
            }
        }
        transcript += `[assistant:end]`;
        return transcript;
    }
    async function retainBuffer(buffer, config, ctx, reason) {
        if (buffer.length === 0)
            return;
        const sessionId = ctx.sessionManager?.getSessionId?.() || `unknown-${Date.now()}`;
        // One retain call for the whole buffered window: each turn stays delimited
        // in the transcript, extraction still sees per-turn structure.
        const transcript = buffer.map(t => t.transcript).join("\n\n");
        const firstPrompt = buffer[0].prompt;
        const allTags = [...new Set(buffer.flatMap(t => t.tags))];
        const banks = getRetainBanks(config, firstPrompt);
        if (banks.length === 0) {
            log(`retainBuffer(${reason}): no retain banks, discarding ${buffer.length} turns`);
            return;
        }
        retainEligibleCount++;
        log(`retainBuffer(${reason}): retaining ${buffer.length} turns to banks=${banks.join(",")}`);
        await Promise.allSettled(banks.map(async (bank) => {
            const res = await fetch(`${config.api_url}/v1/default/banks/${bank}/memories`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": `Bearer ${config.api_key || ""}`
                },
                body: JSON.stringify({
                    items: [{
                            content: transcript,
                            document_id: `session-${sessionId}`,
                            update_mode: "append",
                            context: `pi coding session: ${firstPrompt.slice(0, 100)}`,
                            timestamp: new Date().toISOString(),
                            ...(allTags.length > 0 && { tags: allTags }),
                            ...(config.observation_scopes && { observation_scopes: config.observation_scopes })
                        }],
                    async: true
                })
            });
            log(`retainBuffer(${reason}): bank=${bank} retain HTTP ${res.status}`);
            if (!res.ok)
                throw new Error(`HTTP ${res.status}`);
            return bank;
        })).then((results) => {
            const succeeded = results.filter(r => r.status === "fulfilled").length;
            if (succeeded > 0) {
                retainSuccessCount++;
                hookStats.retain = {
                    firedAt: new Date().toISOString(),
                    result: "ok",
                    detail: `${buffer.length} turns → ${succeeded}/${results.length} banks`,
                };
                diag("retain_ok", { turns: buffer.length, banks: succeeded, trigger: reason, doc: `session-${sessionId}` });
                if (ctx.ui?.setStatus && (config.retain_feedback === "status" || config.retain_feedback === "both" || !config.retain_feedback)) {
                    ctx.ui.setStatus("hindsight", `Memorized: ${retainSuccessCount}/${retainEligibleCount}`);
                }
            }
            else {
                hookStats.retain = { firedAt: new Date().toISOString(), result: "failed", detail: "all banks unreachable" };
                diag("retain_failed", { turns: buffer.length, trigger: reason, error: "all banks unreachable" });
                if (ctx.ui?.setStatus && (config.retain_feedback === "status" || config.retain_feedback === "both" || !config.retain_feedback)) {
                    ctx.ui.setStatus("hindsight", `Memorized: ${retainSuccessCount}/${retainEligibleCount}`);
                }
            }
        });
    }
    pi.on("agent_end", async (event, ctx) => {
        log("agent_end: fired");
        const config = getConfig();
        if (!config || !config.api_url) {
            log("agent_end: no config, skipping");
            return;
        }
        if (config.retain_enabled === false) {
            log("agent_end: retain disabled by config");
            return;
        }
        const lastUserPrompt = getLastUserMessage(ctx, currentPrompt);
        if (!lastUserPrompt) {
            log("agent_end: no user prompt found, skipping");
            return;
        }
        // Skip trivial interactions
        if (isTrivialPrompt(lastUserPrompt)) {
            log(`agent_end: trivial prompt, skipping retain`);
            return;
        }
        // Opt-out mechanism
        if (lastUserPrompt.trim().startsWith("#nomem") || lastUserPrompt.trim().startsWith("#skip")) {
            log("agent_end: opt-out tag, skipping retain");
            return;
        }
        // Buffer this turn; retain when the gate fires.
        let transcript = buildTurnTranscript(event, lastUserPrompt, config);
        // Extract explicit #tags from the user prompt (ignoring our reserved control tags)
        const reservedTags = new Set(["nomem", "skip", "global", "me"]);
        const extractedTags = Array.from(lastUserPrompt.matchAll(/(?<=^|\s)#([a-zA-Z0-9_-]+)/g))
            .map(match => match[1].toLowerCase())
            .filter(tag => !reservedTags.has(tag));
        // Static tags from retain_tags / HINDSIGHT_RETAIN_TAGS always apply (identity),
        // then prompt #hashtags; deduped, static first.
        const allTags = [...new Set([...(config.retain_tags || []), ...extractedTags])];
        // Sanitize (strip memory blocks, secrets, base64) before buffering
        transcript = sanitizeTranscript(transcript, config).trim();
        if (transcript.length < 20)
            return;
        // Hard-cap massive transcripts (e.g. agent printing full file out) to avoid bombing server
        if (transcript.length > 50000) {
            transcript = transcript.slice(0, 50000) + "\n...[TRUNCATED]";
        }
        // Growth fingerprint (WS-P4), computed over the exact retained bytes:
        // an identical prompt + assistant content re-delivered by a retried run
        // is the same logical turn — buffer it once.
        const turnFingerprint = fingerprintTurn(lastUserPrompt, transcript);
        if (turnFingerprint === lastTurnFingerprint) {
            log("agent_end: duplicate run signal (fingerprint match), skipping");
            return;
        }
        lastTurnFingerprint = turnFingerprint;
        userTurnCount++;
        pendingTurns.push({ prompt: lastUserPrompt, transcript, tags: allTags });
        const gate = config.retain_every_n_turns ?? 1;
        if (userTurnCount - retainedTurnCount >= gate) {
            const buffer = pendingTurns;
            pendingTurns = [];
            retainedTurnCount = userTurnCount;
            if (config.async_retain !== false) {
                log("agent_end: async gated retain fired (not awaiting)");
                retainBuffer(buffer, config, ctx, `gate:${gate}`).catch((e) => log(`agent_end: gated retain failed: ${String(e)}`));
            }
            else {
                try {
                    await retainBuffer(buffer, config, ctx, `gate:${gate}`);
                }
                catch (e) {
                    log(`agent_end: error ${e}`);
                }
            }
        }
        else {
            log(`agent_end: buffered turn ${userTurnCount} (gate ${gate}, ${pendingTurns.length} pending)`);
        }
    });
    // Flush whatever the gate hasn't retained: session shutdown (quit, reload,
    // /new, /resume, /fork) and before compaction wipes context.
    async function flushPendingTurns(ctx, reason) {
        if (pendingTurns.length === 0)
            return;
        const config = getConfig();
        if (!config || !config.api_url || config.retain_enabled === false) {
            log(`flush(${reason}): config unavailable or retain disabled, discarding ${pendingTurns.length} turns`);
            pendingTurns = [];
            return;
        }
        const buffer = pendingTurns;
        pendingTurns = [];
        retainedTurnCount = userTurnCount;
        try {
            // Await: shutdown is the last chance — a fire-and-forget fetch can be
            // killed before the request leaves the process.
            await retainBuffer(buffer, config, ctx, reason);
        }
        catch (e) {
            log(`flush(${reason}): failed ${e}`);
        }
    }
    pi.on("session_shutdown", async (_event, ctx) => {
        await flushPendingTurns(ctx, "shutdown");
    });
    // -----------------------------------------------------------------------
    // Commands
    // -----------------------------------------------------------------------
    pi.registerCommand("hindsight", {
        description: "Hindsight memory. Usage: /hindsight [status | stats | settings | doctor]",
        handler: async (args, ctx) => {
            const config = getConfig();
            if (!config) {
                ctx.ui.notify("Hindsight config not found. Create ~/.hindsight/config", "error");
                return;
            }
            const argsStr = (typeof args === "string" ? args : "").trim();
            if (argsStr === "status") {
                const lines = [];
                let hasError = false;
                // Config
                lines.push(`URL:    ${config.api_url || "Not set"}`);
                if (!config.api_url) {
                    lines.push("  ✗ api_url missing");
                    hasError = true;
                }
                if (!config.api_key) {
                    lines.push("  ⚠ api_key not set");
                }
                // Server health
                const health = await getServerHealth(config);
                lines.push(`Server: ${health.ok ? "✓ online" : `✗ unreachable${health.status ? ` (HTTP ${health.status})` : ""}`}`);
                if (!health.ok)
                    hasError = true;
                // Project bank: auth + mission
                const bank = getProjectBank(config);
                lines.push(`Bank:   ${bank}`);
                const bankCheck = await checkBankConfig(config, bank);
                if (!bankCheck.ok) {
                    lines.push(`  ✗ ${bankCheck.authError ? "auth invalid - check api_key" : "bank unreachable"}`);
                    hasError = true;
                }
                else {
                    lines.push(`  ✓ auth ok`);
                }
                if (config.global_bank)
                    lines.push(`Global: ${config.global_bank}`);
                // Hook state
                lines.push("");
                lines.push("Hooks this session:");
                const hookIcon = (r) => r === "ok" ? "✓" : r === "failed" ? "✗" : r === "skipped" ? "-" : "...";
                const fmtHook = (h) => h.firedAt ? `${hookIcon(h.result)} ${h.result}${h.detail ? ` (${h.detail})` : ""}` : "not fired";
                lines.push(`  session_start:      ${fmtHook(hookStats.sessionStart)}`);
                lines.push(`  recall:             ${fmtHook(hookStats.recall)}`);
                lines.push(`  retain:             ${fmtHook(hookStats.retain)}`);
                // Debug log
                lines.push("");
                if (DEBUG) {
                    const logLines = readRecentLogErrors(10);
                    lines.push(`Debug log (last ${logLines.length} lines):`);
                    logLines.forEach(l => lines.push(`  ${l}`));
                }
                else {
                    lines.push("Debug log: disabled (set HINDSIGHT_DEBUG=1 to enable)");
                }
                // Diagnostics (last 24h)
                const diagCounts = recentDiagCounts();
                if (diagCounts) {
                    const entries = Object.entries(diagCounts).sort((a, b) => b[1] - a[1]);
                    if (entries.length) {
                        lines.push(`Diagnostics (last 24h, ${diagFilePath()}):`);
                        for (const [event, count] of entries.slice(0, 8)) {
                            lines.push(`  ${event}: ${count}`);
                        }
                    }
                    else {
                        lines.push(`Diagnostics: no events in the last 24h`);
                    }
                }
                ctx.ui.notify(lines.join("\n"), hasError ? "error" : "info");
                return;
            }
            if (argsStr === "stats") {
                const banks = getRecallBanks(config);
                const allStats = await Promise.all(banks.map(async (bank) => {
                    const stats = await getBankStats(config, bank);
                    return { bank, stats };
                }));
                const lines = allStats.map(({ bank, stats }) => {
                    if (!stats)
                        return `${bank}: unavailable`;
                    const entries = Object.entries(stats)
                        .map(([k, v]) => `  ${k}: ${v}`)
                        .join("\n");
                    return `${bank}:\n${entries}`;
                });
                ctx.ui.notify(lines.join("\n\n"), "info");
                return;
            }
            if (argsStr === "settings") {
                const globalCfgPath = join(homedir(), ".hindsight", "config");
                const localCfgPath = join(sessionCwd, ".hindsight", "config");
                let cfg = getConfigWithSource();
                const isHomeDir = cfg.isHomeDir;
                const settingsMeta = [
                    { key: "api_url", label: "API URL", isBool: false, default: "(required)" },
                    { key: "api_key", label: "API Key", isBool: false, default: "(required)" },
                    { key: "global_bank", label: "Global Bank", isBool: false, default: "(not set)" },
                    { key: "project_bank_id", label: "Project Bank Override", isBool: false, default: "(auto)" },
                    { key: "recall_enabled", label: "Auto-Recall", isBool: true, default: "true" },
                    { key: "retain_enabled", label: "Auto-Retain", isBool: true, default: "true" },
                    { key: "async_retain", label: "Async Retain", isBool: true, default: "true" },
                    { key: "retain_feedback", label: "Retain Feedback", isBool: false, default: "status" },
                    { key: "homedir_project", label: "Home Dir as Project", isBool: true, default: "true" },
                    { key: "recall_types", label: "Recall Types", isBool: false, default: "observation" },
                    { key: "recall_budget", label: "Recall Budget", isBool: false, default: "mid" },
                    { key: "recall_max_tokens", label: "Max Tokens", isBool: false, default: "(default)" },
                ];
                const DONE_LABEL = "← Done";
                const buildOptions = () => {
                    const options = [];
                    if (isHomeDir)
                        options.push("⚠ CWD is home dir - all saves go to global config");
                    for (const s of settingsMeta) {
                        const val = cfg.merged[s.key] ?? s.default;
                        const src = cfg.local[s.key] !== undefined ? "project" : cfg.global[s.key] !== undefined ? "global" : "default";
                        options.push(`${s.label}: ${s.key === "api_key" && val !== s.default ? "****" : val} [${src}]`);
                    }
                    options.push(DONE_LABEL);
                    return options;
                };
                while (true) {
                    const options = buildOptions();
                    const choice = await ctx.ui.select("Hindsight Settings", options);
                    if (!choice || choice === DONE_LABEL || choice.startsWith("⚠")) {
                        if (choice?.startsWith("⚠"))
                            continue;
                        break;
                    }
                    // Find which setting was picked
                    const selected = settingsMeta.find(s => choice.startsWith(s.label + ":"));
                    if (!selected)
                        continue;
                    const currentVal = cfg.merged[selected.key];
                    let newValue;
                    if (selected.isBool) {
                        // Toggle boolean
                        const curBool = currentVal !== "false";
                        const toggleChoice = await ctx.ui.select(`${selected.label} (currently ${curBool ? "on" : "off"})`, ["On", "Off", "← Cancel"]);
                        if (!toggleChoice || toggleChoice === "← Cancel")
                            continue;
                        newValue = toggleChoice === "On" ? "true" : "false";
                    }
                    else {
                        // Text input
                        const inputVal = await ctx.ui.input(`${selected.label}:`, currentVal || "");
                        if (inputVal === undefined || inputVal === "")
                            continue;
                        newValue = inputVal;
                    }
                    // Determine save target
                    let saveGlobal = true;
                    let saveLocal = false;
                    if (!isHomeDir) {
                        const target = await ctx.ui.select(`Save ${selected.label} to:`, ["Project (.hindsight/config)", "Global (~/.hindsight/config)", "← Cancel"]);
                        if (!target || target === "← Cancel")
                            continue;
                        saveGlobal = target.startsWith("Global");
                        saveLocal = target.startsWith("Project");
                    }
                    if (saveGlobal)
                        writeConfigValue(globalCfgPath, selected.key, newValue);
                    if (saveLocal)
                        writeConfigValue(localCfgPath, selected.key, newValue);
                    // Refresh merged view
                    cfg = getConfigWithSource();
                    ctx.ui.notify(`${selected.label} → ${selected.key === "api_key" ? "****" : newValue}`, "info");
                }
                return;
            }
            if (argsStr === "doctor") {
                const issues = detectLegacyKeys();
                if (issues.length === 0) {
                    ctx.ui.notify("No issues found. Config is up to date.", "info");
                    return;
                }
                const summary = issues.map(i => `  ${i.key} \u2192 ${i.canonical} in ${i.file}`).join("\n");
                ctx.ui.notify(`Legacy config keys found:\n${summary}`, "warning");
                const ok = await ctx.ui.confirm("Migrate config?", `This will rename legacy keys in your config file(s). The old values are preserved, only the key names change.`);
                if (!ok) {
                    ctx.ui.notify("Migration skipped. You can edit config files manually.", "info");
                    return;
                }
                const migrated = [];
                const seen = new Set();
                for (const issue of issues) {
                    if (seen.has(issue.file))
                        continue;
                    seen.add(issue.file);
                    const result = migrateConfigFile(issue.file);
                    migrated.push(...result.map(r => `${r} in ${issue.file}`));
                }
                if (migrated.length > 0) {
                    ctx.ui.setStatus("hindsight", undefined);
                    ctx.ui.notify(`Migrated:\n  ${migrated.join("\n  ")}`, "info");
                }
                else {
                    ctx.ui.notify("Nothing to migrate.", "info");
                }
                return;
            }
            const status = [
                `URL: ${config.api_url || "Not set"}`,
                `Auto-Inject: ${config.auto_inject}`,
                `Global Bank: ${config.global_bank || "Not set"}`,
                `Project Bank (Recall & Default Retain): ${getProjectBank(config)}`,
                `Active Recall Banks: ${getRecallBanks(config).join(", ")}`,
                `Commands: /hindsight status | stats | settings | doctor`,
            ].join("\n");
            ctx.ui.notify(status, "info");
        },
    });
}
