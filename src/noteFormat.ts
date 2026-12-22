/**
 * Pure Markdown/note helpers. Kept free of Obsidian imports so the sync engine
 * can be tested against an in-memory vault.
 */

export const UNTITLED_NOTE_STEM = "未命名";

export const MANAGED_FRONTMATTER_KEYS = [
    "didaNoteId",
    "didaNoteKind",
    "didaNoteSyncStatus",
    "didaEtag",
    "didaModifiedTime",
    "didaLastSyncedContentHash",
    "didaLastSyncedAt"
] as const;

const MANAGED_KEY_SET = new Set<string>(MANAGED_FRONTMATTER_KEYS);
const ILLEGAL_FILENAME_CHARS = /[\\/:*?"<>|#^[\]]/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const MAX_STEM_LENGTH = 100;
const FRONTMATTER_KEY_PATTERN = /^([A-Za-z0-9_.-]+)\s*:/;

export function normalizeFolderPath(folder: string | null | undefined): string {
    return String(folder ?? "")
        .replace(/\\/g, "/")
        .replace(/\/+/g, "/")
        .replace(/^\/+|\/+$/g, "");
}

export function dirnameOf(path: string): string {
    const normalized = String(path ?? "").replace(/\\/g, "/");
    const index = normalized.lastIndexOf("/");
    return index === -1 ? "" : normalized.slice(0, index);
}

export function stemOfPath(path: string): string {
    const normalized = String(path ?? "").replace(/\\/g, "/");
    const base = normalized.slice(normalized.lastIndexOf("/") + 1);
    return base.replace(/\.md$/i, "");
}

export function joinPath(folder: string, stem: string): string {
    const parent = normalizeFolderPath(folder);
    const name = /\.md$/i.test(stem) ? stem : `${stem}.md`;
    return parent ? `${parent}/${name}` : name;
}

export function isPathUnderFolder(path: string, folder: string): boolean {
    const parent = normalizeFolderPath(folder);
    if (!parent) return true;
    return String(path ?? "").replace(/\\/g, "/").startsWith(`${parent}/`);
}

export function sanitizeNoteStem(raw: string | null | undefined): string {
    const value = typeof raw === "string" ? raw : "";
    let sanitized = value
        .replace(/\r\n/g, "\n")
        .replace(/[\r\n\t]+/g, " ")
        .replace(CONTROL_CHARS, " ")
        .replace(ILLEGAL_FILENAME_CHARS, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/g, "")
        .slice(0, MAX_STEM_LENGTH)
        .trim()
        .replace(/[. ]+$/g, "");
    if (WINDOWS_RESERVED_NAME.test(sanitized)) {
        sanitized = sanitized.replace(
            /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i,
            (_match, base: string, extension: string = "") => `${base}_${extension}`
        );
    }
    return sanitized || UNTITLED_NOTE_STEM;
}

export function buildConflictStem(base: string, index: number): string {
    const stem = base || UNTITLED_NOTE_STEM;
    return index <= 0 ? stem : `${stem} (${index})`;
}

/** The canonical body text used for comparisons and remote content. */
export function normalizeBody(text: string | null | undefined): string {
    return String(text ?? "")
        .replace(/\r\n?/g, "\n")
        .replace(/^\n+/, "")
        .trimEnd();
}

/**
 * Compatibility hash: the previous DidaSync used 32-bit FNV-1a over the
 * normalized body. Keeping the same algorithm lets us adopt existing
 * `didaLastSyncedContentHash` frontmatter values without a false conflict.
 */
export function hashBody(text: string | null | undefined): string {
    const value = normalizeBody(text);
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
}

export interface ParsedMarkdown {
    frontmatter: Record<string, string>;
    frontmatterLines: string[];
    body: string;
}

function parseScalar(raw: string): string {
    const value = raw.trim();
    if (!value) return "";
    if (value.startsWith("'") && value.endsWith("'")) {
        return value.slice(1, -1).replace(/''/g, "'");
    }
    if (value.startsWith("\"") && value.endsWith("\"")) {
        try {
            return JSON.parse(value);
        } catch (_error) {
            return value.slice(1, -1);
        }
    }
    return value;
}

export function parseMarkdown(raw: string | null | undefined): ParsedMarkdown {
    const normalized = String(raw ?? "")
        .replace(/^\uFEFF/, "")
        .replace(/\r\n?/g, "\n");
    const lines = normalized.split("\n");
    if (lines[0]?.trim() !== "---") {
        return { frontmatter: {}, frontmatterLines: [], body: normalized };
    }
    let close = -1;
    for (let i = 1; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed === "---" || trimmed === "...") {
            close = i;
            break;
        }
    }
    if (close === -1) {
        return { frontmatter: {}, frontmatterLines: [], body: normalized };
    }
    const frontmatterLines = lines.slice(1, close);
    const frontmatter: Record<string, string> = {};
    for (const line of frontmatterLines) {
        if (/^\s/.test(line)) continue;
        const index = line.indexOf(":");
        if (index === -1) continue;
        const key = line.slice(0, index).trim();
        if (!key) continue;
        frontmatter[key] = parseScalar(line.slice(index + 1));
    }
    return {
        frontmatter,
        frontmatterLines,
        body: lines.slice(close + 1).join("\n")
    };
}

export function frontmatterString(frontmatter: Record<string, string>, key: string): string {
    const value = frontmatter[key];
    return typeof value === "string" ? value : "";
}

export function formatFrontmatterValue(value: unknown): string {
    if (value === null || value === undefined) return "''";
    if (typeof value !== "string") return String(value);
    return `'${value.replace(/'/g, "''")}'`;
}

function collectPreservedLines(lines: string[], blockedKeys: Set<string>): string[] {
    const kept: string[] = [];
    let keeping = false;
    for (const line of lines) {
        const match = line.match(FRONTMATTER_KEY_PATTERN);
        if (match) {
            keeping = !blockedKeys.has(match[1].trim());
        }
        if (keeping) kept.push(line);
    }
    while (kept.length > 0 && !kept[kept.length - 1].trim()) kept.pop();
    return kept;
}

/**
 * Render frontmatter + body. Only the managed `dida*` keys are owned by the
 * plugin; other frontmatter lines (for example `tags`) are carried over.
 */
export function renderMarkdown(
    frontmatter: Record<string, string>,
    body: string,
    preservedFrontmatterLines: string[] = []
): string {
    const managedKeys = new Set<string>([...MANAGED_KEY_SET, ...Object.keys(frontmatter)]);
    const lines: string[] = ["---"];
    const orderedKeys = [
        ...MANAGED_FRONTMATTER_KEYS,
        ...Object.keys(frontmatter).filter((key) => !MANAGED_KEY_SET.has(key))
    ];
    for (const key of orderedKeys) {
        if (Object.prototype.hasOwnProperty.call(frontmatter, key)) {
            lines.push(`${key}: ${formatFrontmatterValue(frontmatter[key])}`);
        }
    }
    lines.push(...collectPreservedLines(preservedFrontmatterLines, managedKeys));
    lines.push("---");
    const canonicalBody = normalizeBody(body);
    if (!canonicalBody) return `${lines.join("\n")}\n`;
    return `${lines.join("\n")}\n${canonicalBody}\n`;
}

export function managedFrontmatter(note: {
    didaId: string;
    etag: string;
    modifiedTime: string;
    contentHash: string;
    lastSyncedAt: string;
}): Record<string, string> {
    return {
        didaNoteId: note.didaId,
        didaNoteKind: "NOTE",
        didaNoteSyncStatus: "synced",
        didaEtag: note.etag || "",
        didaModifiedTime: note.modifiedTime || "",
        didaLastSyncedContentHash: note.contentHash,
        didaLastSyncedAt: note.lastSyncedAt
    };
}

export interface StrippedTitleHeading {
    body: string;
    heading?: string;
}

/**
 * Older DidaSync versions stored a `## <title>` line at the top of the body.
 * Remove it when it exactly matches one of the candidate titles. This is only
 * used for files that already carry a didaNoteId.
 */
export function stripRepeatedTitleHeading(body: string, candidates: string[]): StrippedTitleHeading {
    const normalized = normalizeBody(body);
    const wanted = candidates.map((value) => String(value ?? "").trim()).filter(Boolean);
    if (!wanted.length) return { body: normalized };
    const lines = normalized.split("\n");
    const first = lines.findIndex((line) => line.trim().length > 0);
    if (first === -1) return { body: normalized };
    const match = lines[first].trim().match(/^##(?!#)\s+(.+)$/);
    if (!match) return { body: normalized };
    const heading = match[1].trim();
    const matches = wanted.includes(heading)
        || wanted.some((title) => sanitizeNoteStem(title) === sanitizeNoteStem(heading));
    if (!matches) return { body: normalized };
    return {
        body: lines.slice(first + 1).join("\n").replace(/^\n+/, "").trimEnd(),
        heading
    };
}
