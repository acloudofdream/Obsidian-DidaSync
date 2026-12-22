import assert from "node:assert/strict";
import {
    createDefaultSettings,
    DidaApi,
    DidaSyncNotesSettings,
    LocalFileInfo,
    Mapping,
    NoteRecord,
    RemoteNote,
    RemoteProject,
    SyncStore,
    VaultAdapter
} from "../src/types";
import { DidaNotesSyncer } from "../src/sync";
import {
    dirnameOf,
    hashBody,
    joinPath,
    managedFrontmatter,
    normalizeBody,
    renderMarkdown,
    stemOfPath
} from "../src/noteFormat";

class MockVault implements VaultAdapter {
    files = new Map<string, string>();
    mtimes = new Map<string, number>();
    folders = new Set<string>(["Notes"]);
    private clock = 1;

    constructor(initial: Record<string, string> = {}) {
        for (const [path, content] of Object.entries(initial)) {
            this.files.set(path, content);
            this.mtimes.set(path, this.clock++);
        }
    }

    addFolder(folder: string): void {
        this.folders.add(folder);
    }

    async listMarkdownFiles(folder: string): Promise<LocalFileInfo[]> {
        const prefix = `${folder}/`;
        return Array.from(this.files.keys())
            .filter((path) => path.startsWith(prefix) && path.toLowerCase().endsWith(".md"))
            .sort()
            .map((path) => ({
                path,
                stem: stemOfPath(path),
                mtime: this.mtimes.get(path) || 0
            }));
    }

    async read(path: string): Promise<string> {
        const value = this.files.get(path);
        if (value === undefined) throw new Error(`missing ${path}`);
        return value;
    }

    async write(path: string, content: string): Promise<void> {
        if (!this.files.has(path)) throw new Error(`missing ${path}`);
        this.files.set(path, content);
        this.mtimes.set(path, this.clock++);
    }

    async create(path: string, content: string): Promise<void> {
        if (this.files.has(path)) throw new Error(`exists ${path}`);
        this.files.set(path, content);
        this.mtimes.set(path, this.clock++);
    }

    async trash(path: string): Promise<void> {
        if (!this.files.has(path)) throw new Error(`missing ${path}`);
        this.files.delete(path);
        this.mtimes.delete(path);
    }

    async rename(oldPath: string, newPath: string): Promise<void> {
        if (!this.files.has(oldPath)) throw new Error(`missing ${oldPath}`);
        if (oldPath !== newPath && this.files.has(newPath)) throw new Error(`exists ${newPath}`);
        const value = this.files.get(oldPath) as string;
        this.files.delete(oldPath);
        this.files.set(newPath, value);
        this.mtimes.set(newPath, this.clock++);
        this.mtimes.delete(oldPath);
    }

    exists(path: string): boolean {
        return this.files.has(path) || this.folders.has(path);
    }

    folderExists(folder: string): boolean {
        return this.folders.has(folder);
    }
}

class MockApi implements DidaApi {
    projects: RemoteProject[] = [{ id: "p1", name: "Notes", kind: "NOTE" }];
    notesByProject = new Map<string, RemoteNote[]>();
    calls: string[] = [];
    private idSeq = 1;
    private etagSeq = 1;
    private clock = 1000;

    constructor(initial: RemoteNote[] = []) {
        this.notesByProject.set("p1", initial.map((note) => ({ ...note })));
    }

    notes(projectId = "p1"): RemoteNote[] {
        return this.notesByProject.get(projectId) || [];
    }

    async listProjects(): Promise<RemoteProject[]> {
        this.calls.push("listProjects");
        return this.projects.map((project) => ({ ...project }));
    }

    async listNotes(projectId: string): Promise<RemoteNote[]> {
        this.calls.push(`listNotes:${projectId}`);
        return this.notes(projectId).map((note) => ({ ...note }));
    }

    async createNote(projectId: string, title: string, content: string): Promise<RemoteNote> {
        this.calls.push(`create:${title}`);
        const note: RemoteNote = {
            id: `n${String(this.idSeq++).padStart(2, "0")}`,
            projectId,
            title,
            content,
            etag: `e${this.etagSeq++}`,
            modifiedTime: new Date(this.clock++).toISOString(),
            createdTime: new Date(this.clock++).toISOString()
        };
        this.notes(projectId).push(note);
        return { ...note };
    }

    async updateNote(note: RemoteNote, title: string, content: string): Promise<RemoteNote> {
        this.calls.push(`update:${note.id}`);
        const target = this.notes(note.projectId).find((item) => item.id === note.id);
        if (!target) throw new Error(`missing remote ${note.id}`);
        target.title = title;
        target.content = content;
        target.etag = `e${this.etagSeq++}`;
        target.modifiedTime = new Date(this.clock++).toISOString();
        return { ...target };
    }

    async deleteNote(projectId: string, noteId: string): Promise<void> {
        this.calls.push(`delete:${noteId}`);
        const list = this.notes(projectId);
        const index = list.findIndex((note) => note.id === noteId);
        if (index !== -1) list.splice(index, 1);
    }
}

function remote(overrides: Partial<RemoteNote> = {}): RemoteNote {
    return {
        id: "n1",
        projectId: "p1",
        title: "Title",
        content: "Body",
        etag: "e1",
        modifiedTime: "2026-01-01T00:00:00.000Z",
        createdTime: "2026-01-01T00:00:00.000Z",
        ...overrides
    };
}

function setup(initialFiles: Record<string, string> = {}, notes: RemoteNote[] = [], mappings?: Mapping[]) {
    const vault = new MockVault(initialFiles);
    const api = new MockApi(notes);
    const settings: DidaSyncNotesSettings = createDefaultSettings();
    settings.apiToken = "test-token";
    settings.mappings = mappings || [{ id: "m1", folder: "Notes", projectId: "p1" }];
    const store: SyncStore = {
        settings,
        async save() {
            // Persistence is synchronous in this mock; the real plugin writes data.json.
        }
    };
    let clock = new Date("2026-02-01T00:00:00.000Z");
    const syncer = new DidaNotesSyncer(vault, store, () => new Date(clock.getTime()));
    const advance = (ms: number) => {
        clock = new Date(clock.getTime() + ms);
    };
    return { vault, api, settings, store, syncer, advance };
}

function bodyOf(markdown: string): string {
    const normalized = markdown.replace(/\r\n?/g, "\n");
    const match = normalized.match(/^---\n[\s\S]*?\n---\n?([\s\S]*)$/);
    return normalizeBody(match ? match[1] : normalized);
}

function recordFor(settings: DidaSyncNotesSettings, didaId: string): NoteRecord | undefined {
    return settings.records.find((record) => record.didaId === didaId);
}

const tests: Array<{ name: string; fn: () => Promise<void> }> = [];
function test(name: string, fn: () => Promise<void>): void {
    tests.push({ name, fn });
}

test("pulls a new remote note, writes frontmatter, and warns about sanitized title", async () => {
    const { vault, api, settings, syncer } = setup({}, [remote({ title: "Hello/World", content: "Body\n" })]);
    const summary = await syncer.syncAll(api);
    const path = "Notes/Hello World.md";
    assert.equal(vault.files.has(path), true);
    const markdown = vault.files.get(path) as string;
    assert.match(markdown, /didaNoteId: 'n1'/);
    assert.match(markdown, /didaNoteKind: 'NOTE'/);
    assert.match(markdown, /didaNoteSyncStatus: 'synced'/);
    assert.equal(bodyOf(markdown), "Body");
    assert.equal(summary.pulled, 1);
    const warning = settings.issues.find((issue) => issue.kind === "filename-warning");
    assert.ok(warning);
    assert.equal(warning?.path, path);
    assert.match(warning?.message || "", /文件名/);
    assert.match(warning?.defaultHandling || "", /Hello World\.md/);
});

test("pushes a new local file and writes the returned didaNoteId", async () => {
    const { vault, api, settings, syncer } = setup({ "Notes/New Note.md": "Local body" });
    const summary = await syncer.syncAll(api);
    assert.equal(api.notes("p1").length, 1);
    assert.equal(api.notes("p1")[0].title, "New Note");
    assert.equal(api.notes("p1")[0].content, "Local body");
    const markdown = vault.files.get("Notes/New Note.md") as string;
    assert.match(markdown, /didaNoteId: 'n01'/);
    assert.equal(bodyOf(markdown), "Local body");
    assert.equal(recordFor(settings, "n01")?.stem, "New Note");
    assert.equal(summary.createdRemote, 1);
    assert.equal(summary.pushed, 1);
    assert.equal(settings.issues.length, 0);
});

test("pushes a local rename as the remote title", async () => {
    const api = new MockApi([remote({ title: "Old", content: "Body" })]);
    const { vault, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api);
    assert.equal(vault.files.has("Notes/Old.md"), true);
    await vault.rename("Notes/Old.md", "Notes/New.md");
    const summary = await syncer.syncAll(api);
    assert.equal(api.notes("p1")[0].title, "New");
    assert.equal(bodyOf(vault.files.get("Notes/New.md") as string), "Body");
    assert.equal(recordFor(settings, "n1")?.stem, "New");
    assert.equal(summary.pushed, 1);
});

test("pulls a remote title change as a local rename and keeps body", async () => {
    const api = new MockApi([remote({ title: "Old", content: "Body" })]);
    const { vault, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api);
    api.notes("p1")[0].title = "Remote New";
    api.notes("p1")[0].etag = "e2";
    const summary = await syncer.syncAll(api);
    assert.equal(vault.files.has("Notes/Old.md"), false);
    assert.equal(vault.files.has("Notes/Remote New.md"), true);
    assert.equal(bodyOf(vault.files.get("Notes/Remote New.md") as string), "Body");
    assert.equal(recordFor(settings, "n1")?.title, "Remote New");
    assert.equal(summary.pushed, 0);
});

test("pulls remote body changes and pushes local body changes", async () => {
    const { vault, api: api2, syncer } = setup({}, [remote({ title: "Title", content: "Body" })]);
    await syncer.syncAll(api2);
    api2.notes("p1")[0].content = "Remote body";
    api2.notes("p1")[0].etag = "e2";
    await syncer.syncAll(api2);
    assert.equal(bodyOf(vault.files.get("Notes/Title.md") as string), "Remote body");
    const current = vault.files.get("Notes/Title.md") as string;
    await vault.write("Notes/Title.md", current.replace("Remote body", "Local body"));
    await syncer.syncAll(api2);
    assert.equal(api2.notes("p1")[0].content, "Local body");
});

test("merges different fields changed on each side", async () => {
    const { vault, api: api2, syncer } = setup({}, [remote({ title: "Old", content: "Body" })]);
    await syncer.syncAll(api2);
    await vault.rename("Notes/Old.md", "Notes/LocalTitle.md");
    api2.notes("p1")[0].content = "RemoteBody";
    api2.notes("p1")[0].etag = "e2";
    const summary = await syncer.syncAll(api2);
    assert.equal(api2.notes("p1")[0].title, "LocalTitle");
    assert.equal(api2.notes("p1")[0].content, "RemoteBody");
    assert.equal(vault.files.has("Notes/LocalTitle.md"), true);
    assert.equal(bodyOf(vault.files.get("Notes/LocalTitle.md") as string), "RemoteBody");
    assert.equal(summary.pushed, 1);
    assert.equal(summary.pulled, 1);
    assert.equal(api2.calls.filter((call) => call.startsWith("delete")).length, 0);
});

test("local deletion deletes the remote note", async () => {
    const api = new MockApi([remote({ title: "Title", content: "Body" })]);
    const { vault, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api);
    await vault.trash("Notes/Title.md");
    const summary = await syncer.syncAll(api);
    assert.equal(api.notes("p1").length, 0);
    assert.equal(settings.records.length, 0);
    assert.equal(summary.deletedRemote, 1);
});

test("remote deletion deletes the local file silently", async () => {
    const api = new MockApi([remote({ title: "Title", content: "Body" })]);
    const { vault, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api);
    api.notes("p1").splice(0, 1);
    const summary = await syncer.syncAll(api);
    assert.equal(vault.files.has("Notes/Title.md"), false);
    assert.equal(settings.records.length, 0);
    assert.equal(summary.deletedLocal, 1);
    assert.equal(settings.issues.filter((issue) => issue.kind === "conflict").length, 0);
});

test("content conflicts are skipped and do not block other notes", async () => {
    const api = new MockApi([
        remote({ id: "n1", title: "One", content: "Base" }),
        remote({ id: "n2", title: "Two", content: "Two" })
    ]);
    const { vault, api: api2, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api2);
    const current = vault.files.get("Notes/One.md") as string;
    await vault.write("Notes/One.md", current.replace("Base", "Local edit"));
    api2.notes("p1")[0].content = "Remote edit";
    api2.notes("p1")[0].etag = "e3";
    api2.notes("p1")[1].content = "Two changed";
    api2.notes("p1")[1].etag = "e4";
    const summary = await syncer.syncAll(api2);
    const conflict = settings.issues.find((issue) => issue.kind === "conflict" && issue.didaId === "n1");
    assert.ok(conflict);
    assert.deepEqual(conflict?.conflictFields, ["content"]);
    assert.equal(conflict?.localContent, "Local edit");
    assert.equal(conflict?.remoteContent, "Remote edit");
    assert.equal(api2.notes("p1")[0].content, "Remote edit");
    assert.equal(bodyOf(vault.files.get("Notes/One.md") as string), "Local edit");
    assert.equal(bodyOf(vault.files.get("Notes/Two.md") as string), "Two changed");
    assert.equal(summary.conflicts, 1);
});

test("title conflicts are detected and can be resolved in either direction", async () => {
    const api = new MockApi([remote({ id: "n1", title: "Old", content: "Body" })]);
    const { vault, api: api2, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api2);
    await vault.rename("Notes/Old.md", "Notes/LocalName.md");
    api2.notes("p1")[0].title = "RemoteName";
    api2.notes("p1")[0].etag = "e2";
    await syncer.syncAll(api2);
    const issue = settings.issues.find((item) => item.kind === "conflict");
    assert.ok(issue);
    assert.deepEqual(issue?.conflictFields, ["title"]);
    assert.equal(api2.notes("p1")[0].title, "RemoteName");
    assert.equal(vault.files.has("Notes/LocalName.md"), true);

    const result = await syncer.resolveIssue(issue?.id as string, "delete-cloud", api2);
    assert.equal(result.needsSync, undefined);
    assert.equal(api2.notes("p1")[0].title, "LocalName");
    assert.equal(settings.issues.find((item) => item.kind === "conflict"), undefined);
});

test("delete-local on a conflict discards local changes and lets the next sync pull cloud", async () => {
    const api = new MockApi([remote({ id: "n1", title: "Old", content: "Base" })]);
    const { vault, api: api2, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api2);
    const markdown = vault.files.get("Notes/Old.md") as string;
    await vault.write("Notes/Old.md", markdown.replace("Base", "Local edit"));
    api2.notes("p1")[0].content = "Remote edit";
    api2.notes("p1")[0].etag = "e2";
    await syncer.syncAll(api2);
    const issue = settings.issues.find((item) => item.kind === "conflict");
    assert.ok(issue);
    const result = await syncer.resolveIssue(issue?.id as string, "delete-local", api2);
    assert.equal(result.needsSync, true);
    await syncer.syncAll(api2);
    assert.equal(vault.files.has("Notes/Old.md"), true);
    assert.equal(bodyOf(vault.files.get("Notes/Old.md") as string), "Remote edit");
    assert.equal(settings.issues.find((item) => item.kind === "conflict"), undefined);
});

test("a blank remote title uses 未命名, keeps a warning, and ignores only after explicit ignore", async () => {
    const api = new MockApi([remote({ id: "n1", title: "", content: "Empty" })]);
    const { vault, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api);
    assert.equal(vault.files.has("Notes/未命名.md"), true);
    const warning = settings.issues.find((issue) => issue.kind === "filename-warning");
    assert.ok(warning);
    assert.match(warning?.message || "", /标题为空/);
    assert.match(warning?.defaultHandling || "", /未命名/);
    await syncer.syncAll(api);
    assert.ok(settings.issues.find((issue) => issue.kind === "filename-warning"));
    await syncer.ignoreWarning(warning?.id as string);
    await syncer.syncAll(api);
    assert.equal(settings.issues.find((issue) => issue.kind === "filename-warning"), undefined);
});

test("inline rename keeps the warning until ignore, and the next sync pushes the new local title", async () => {
    const api = new MockApi([remote({ id: "n1", title: "", content: "Body" })]);
    const { vault, api: api2, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api2);
    const warning = settings.issues.find((issue) => issue.kind === "filename-warning");
    assert.ok(warning);
    assert.equal(vault.files.has("Notes/未命名.md"), true);
    const rename = await syncer.renameWarningFile(warning?.id as string, "Custom");
    assert.equal(rename.ok, true);
    assert.equal(vault.files.has("Notes/Custom.md"), true);
    assert.equal(vault.files.has("Notes/未命名.md"), false);
    assert.ok(settings.issues.find((issue) => issue.kind === "filename-warning"));
    await syncer.syncAll(api2);
    assert.equal(api2.notes("p1")[0].title, "Custom");
    assert.ok(settings.issues.find((issue) => issue.kind === "filename-warning"));
    await syncer.ignoreWarning(warning?.id as string);
    assert.equal(settings.issues.find((issue) => issue.kind === "filename-warning"), undefined);
});

test("duplicate remote titles get numbered files and a warning", async () => {
    const api = new MockApi([
        remote({ id: "n1", title: "Same", content: "One", createdTime: "2026-01-01T00:00:00.000Z" }),
        remote({ id: "n2", title: "Same", content: "Two", createdTime: "2026-01-02T00:00:00.000Z" })
    ]);
    const { vault, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api);
    assert.equal(vault.files.has("Notes/Same.md"), true);
    assert.equal(vault.files.has("Notes/Same (1).md"), true);
    assert.equal(settings.issues.filter((issue) => issue.kind === "filename-warning").length, 1);
});

test("a local new file colliding with a remote title is renamed and pushed as a numbered title", async () => {
    const api = new MockApi([remote({ id: "n1", title: "Foo", content: "Remote" })]);
    const { vault, api: api2, settings, syncer } = setup({ "Notes/Foo.md": "Local" }, api.notes("p1"));
    await syncer.syncAll(api2);
    assert.equal(vault.files.has("Notes/Foo.md"), true);
    assert.equal(vault.files.has("Notes/Foo (1).md"), true);
    assert.equal(bodyOf(vault.files.get("Notes/Foo.md") as string), "Remote");
    assert.equal(bodyOf(vault.files.get("Notes/Foo (1).md") as string), "Local");
    assert.equal(api2.notes("p1").length, 2);
    assert.ok(api2.notes("p1").some((note) => note.title === "Foo (1)" && note.content === "Local"));
    const warning = settings.issues.find((issue) => issue.kind === "filename-warning");
    assert.ok(warning);
    assert.match(warning?.defaultHandling || "", /Foo \(1\)\.md/);
});

test("legacy repeated title heading is migrated without pushing remote", async () => {
    const legacyBody = "## Legacy\n\nBody";
    const legacyHash = hashBody(legacyBody);
    const frontmatter = managedFrontmatter({
        didaId: "n1",
        etag: "e1",
        modifiedTime: "2026-01-01T00:00:00.000Z",
        contentHash: legacyHash,
        lastSyncedAt: "2026-01-01T00:00:00.000Z"
    });
    const markdown = renderMarkdown(frontmatter, legacyBody);
    const api = new MockApi([remote({ id: "n1", title: "Legacy", content: "Body" })]);
    const { vault, settings, syncer } = setup({ "Notes/Legacy.md": markdown }, api.notes("p1"));
    const summary = await syncer.syncAll(api);
    const migrated = vault.files.get("Notes/Legacy.md") as string;
    assert.equal(bodyOf(migrated), "Body");
    assert.doesNotMatch(migrated, /## Legacy/);
    assert.equal(api.calls.filter((call) => call.startsWith("update")).length, 0);
    assert.equal(summary.pushed, 0);
    assert.equal(recordFor(settings, "n1")?.contentHash, hashBody("Body"));
});

test("a legacy file edited locally pushes the body without the generated heading", async () => {
    const legacyBody = "## Legacy\n\nBody";
    const frontmatter = managedFrontmatter({
        didaId: "n1",
        etag: "e1",
        modifiedTime: "2026-01-01T00:00:00.000Z",
        contentHash: hashBody(legacyBody),
        lastSyncedAt: "2026-01-01T00:00:00.000Z"
    });
    const markdown = renderMarkdown(frontmatter, "## Legacy\n\nBody edited");
    const api = new MockApi([remote({ id: "n1", title: "Legacy", content: "Body" })]);
    const { vault, settings, syncer } = setup({ "Notes/Legacy.md": markdown }, api.notes("p1"));
    const summary = await syncer.syncAll(api);
    assert.equal(api.notes("p1")[0].content, "Body edited");
    assert.equal(bodyOf(vault.files.get("Notes/Legacy.md") as string), "Body edited");
    assert.equal(summary.pushed, 1);
    assert.equal(recordFor(settings, "n1")?.contentHash, hashBody("Body edited"));
});

test("a legacy file with an unchanged local body follows a remote edit", async () => {
    const legacyBody = "## Legacy\n\nBody";
    const frontmatter = managedFrontmatter({
        didaId: "n1",
        etag: "e1",
        modifiedTime: "2026-01-01T00:00:00.000Z",
        contentHash: hashBody(legacyBody),
        lastSyncedAt: "2026-01-01T00:00:00.000Z"
    });
    const markdown = renderMarkdown(frontmatter, legacyBody);
    const api = new MockApi([remote({ id: "n1", title: "Legacy", content: "Remote body", etag: "e2" })]);
    const { vault, syncer } = setup({ "Notes/Legacy.md": markdown }, api.notes("p1"));
    await syncer.syncAll(api);
    assert.equal(bodyOf(vault.files.get("Notes/Legacy.md") as string), "Remote body");
    assert.equal(api.notes("p1")[0].content, "Remote body");
});

test("duplicate local didaNoteId is an anomaly; delete-local trashes copies and then pulls cloud", async () => {
    const api = new MockApi([remote({ id: "n1", title: "Title", content: "Body" })]);
    const { vault, api: api2, settings, syncer } = setup({}, api.notes("p1"));
    await syncer.syncAll(api2);
    const original = vault.files.get("Notes/Title.md") as string;
    await vault.rename("Notes/Title.md", "Notes/TitleA.md");
    await vault.create("Notes/TitleB.md", original);
    await syncer.syncAll(api2);
    const issue = settings.issues.find((item) => item.kind === "duplicate-id");
    assert.ok(issue);
    assert.equal((issue?.localPaths || []).length, 2);
    const result = await syncer.resolveIssue(issue?.id as string, "delete-local", api2);
    assert.equal(result.needsSync, true);
    await syncer.syncAll(api2);
    assert.equal(vault.files.has("Notes/TitleA.md"), false);
    assert.equal(vault.files.has("Notes/TitleB.md"), false);
    assert.equal(vault.files.has("Notes/Title.md"), true);
    assert.equal(settings.issues.find((item) => item.kind === "duplicate-id"), undefined);
});

test("missing folder produces a mapping issue without throwing", async () => {
    const { settings, syncer } = setup({}, [], [{ id: "m1", folder: "Missing", projectId: "p1" }]);
    const summary = await syncer.syncAll(new MockApi());
    assert.ok(settings.issues.find((issue) => issue.kind === "mapping-error"));
    assert.equal(summary.errors, 1);
});

test("global API failure is thrown for the settings page status bar", async () => {
    const { syncer } = setup();
    const failing = new MockApi();
    failing.listProjects = async () => {
        throw new Error("network down");
    };
    await assert.rejects(() => syncer.syncAll(failing), /network down/);
});

async function main(): Promise<void> {
    let failed = 0;
    for (const item of tests) {
        try {
            await item.fn();
            console.log(`ok - ${item.name}`);
        } catch (error) {
            failed++;
            console.error(`FAIL - ${item.name}`);
            console.error(error);
        }
    }
    console.log(`\n${tests.length - failed}/${tests.length} tests passed`);
    if (failed) process.exit(1);
}

void main();
