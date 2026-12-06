import { type Editor, Notice, Plugin } from 'obsidian';
import type { SponsorsManager } from './license/index';
import { createGitHubSponsors } from './license/github-obsidian';
import { setupHello } from './hello/index';
import { SPONSORS, bindPro, isPro, resetPro } from './pro';
import { DEFAULT_SETTINGS, LineCutGuardSettingTab, normalizeSettings, type LineCutGuardSettings } from './settings';
import type { EditorView } from '@codemirror/view';
import { ClipGuard, clearViews, lineCommand, resetLines, viewFor, viewRegistry, type GuardOptions } from './clip';
import { formatSessionSummary, type Kind } from './guard';
import WHATS_NEW from './whats-new.json';

/** How often to ask the license state whether a check is due. It sends a request only when signed in and due (7 days). */
const PRO_TICK_MS = 6 * 60 * 60 * 1000;

export default class LineCutGuardPlugin extends Plugin {
	settings: LineCutGuardSettings = { ...DEFAULT_SETTINGS };
	/** GitHub Sponsors Pro state. Created in onload; null before that. */
	pro: SponsorsManager | null = null;
	guard: ClipGuard | null = null;
	private settingTab: LineCutGuardSettingTab | null = null;
	/** False after unload starts: the guard then lets every cut and copy through. */
	private active = false;
	/** True while the user paused the guard for the current session. */
	paused = false;
	private stopped = false;
	private readonly windows = new WeakSet<Window>();
	/** Documents of editors in an iframe (Canvas cards in edit mode): the views there and how to stop listening. */
	private readonly frames = new Map<Document, { views: Set<EditorView>; off: () => void }>();

	async onload(): Promise<void> {
		this.stopped = false;
		// First: "What's new" reads its state before the settings load (packages/hello). It does not wait.
		setupHello(this, WHATS_NEW);
		await this.loadSettings();
		if (this.stopped) return;
		// No request here: a request needs a GitHub sign in first (Settings, Pro, Sign in with GitHub).
		const pro = createGitHubSponsors(this.app, this.manifest.id, SPONSORS, this);
		pro.init();
		this.pro = pro;
		bindPro(pro);
		this.register(pro.onChange(() => this.settingTab?.update()));
		this.settingTab = new LineCutGuardSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.guard = new ClipGuard(this.app, () => this.options(), (text) => new Notice(text));
		this.active = true;
		this.registerEditorExtension(viewRegistry((view) => this.watch(view), (view) => this.unwatch(view)));
		this.attach(window);
		// Popout windows: the guard listens in each one.
		this.registerEvent(this.app.workspace.on('window-open', (_w, win) => this.attach(win)));

		this.addCommand({
			id: 'cut-selection-or-line',
			name: 'Cut selection or line',
			editorCallback: (editor: Editor) => void this.runLine(editor, 'cut'),
		});
		this.addCommand({
			id: 'copy-selection-or-line',
			name: 'Copy selection or line',
			editorCallback: (editor: Editor) => void this.runLine(editor, 'copy'),
		});
		this.addCommand({
			id: 'toggle-guard',
			name: 'Pause or resume guard for this session',
			callback: () => {
				const nowPaused = this.togglePause();
				new Notice(nowPaused ? 'Line Cut Guard paused for this session.' : 'Line Cut Guard resumed.');
			},
		});
		this.addCommand({
			id: 'session-summary',
			name: 'Show blocked cuts and copies in this session',
			callback: () => {
				new Notice(this.sessionSummary());
			},
		});

		this.app.workspace.onLayoutReady(() => {
			if (this.stopped) return;
			// Popout windows that were open before the plugin loaded.
			this.app.workspace.iterateAllLeaves((leaf) => this.attach(leaf.view.containerEl.win));
			void pro.refresh();
			this.registerInterval(window.setInterval(() => { if (!this.stopped) void pro.refresh(); }, PRO_TICK_MS));
		});
	}

	onunload(): void {
		this.stopped = true;
		this.active = false;
		this.paused = false;
		for (const f of this.frames.values()) f.off();
		this.frames.clear();
		this.guard?.reset();
		this.guard?.resetStats();
		this.guard = null;
		this.settingTab = null;
		this.pro = null;
		clearViews();
		resetLines();
		resetPro();
	}

	/** Capture listeners on the document of win: they run before the editor and before Obsidian. Removed on unload. */
	private attach(win: Window | null | undefined): void {
		if (!win || !win.document || this.windows.has(win) || !this.guard) return;
		this.windows.add(win);
		const doc = win.document;
		this.registerDomEvent(doc, 'keydown', this.guard.onKeyDown, { capture: true });
		this.registerDomEvent(doc, 'cut', this.guard.onClipboard, { capture: true });
		this.registerDomEvent(doc, 'copy', this.guard.onClipboard, { capture: true });
		this.registerDomEvent(doc, 'paste', this.guard.onPaste, { capture: true });
	}

	/**
	 * The guard must listen in the document of each editor. A window document (main or popout) gets the listeners until
	 * unload. An iframe document (a Canvas card in edit mode) gets them while it has an editor, then they are removed.
	 */
	private watch(view: EditorView): void {
		const doc = view.contentDOM.ownerDocument;
		const win = doc.defaultView;
		const guard = this.guard;
		if (!win || !guard || !this.active) return;
		if (!win.frameElement) {
			this.attach(win);
			return;
		}
		let frame = this.frames.get(doc);
		if (!frame) {
			const opts = { capture: true };
			doc.addEventListener('keydown', guard.onKeyDown, opts);
			doc.addEventListener('cut', guard.onClipboard, opts);
			doc.addEventListener('copy', guard.onClipboard, opts);
			doc.addEventListener('paste', guard.onPaste, opts);
			frame = {
				views: new Set(),
				off: () => {
					doc.removeEventListener('keydown', guard.onKeyDown, opts);
					doc.removeEventListener('cut', guard.onClipboard, opts);
					doc.removeEventListener('copy', guard.onClipboard, opts);
					doc.removeEventListener('paste', guard.onPaste, opts);
				},
			};
			this.frames.set(doc, frame);
		}
		frame.views.add(view);
	}

	private unwatch(view: EditorView): void {
		for (const [doc, frame] of this.frames) {
			if (frame.views.delete(view) && frame.views.size === 0) {
				frame.off();
				this.frames.delete(doc);
			}
		}
	}

	/** The options that the guard reads on each cut and copy. */
	options(): GuardOptions {
		return { active: this.active && !this.paused, cut: this.settings.cut, copy: this.settings.copy, notice: this.settings.notice, pro: isPro() };
	}

	/** Pauses or resumes the guard for the current session without changing saved settings. */
	togglePause(): boolean {
		this.paused = !this.paused;
		this.guard?.reset();
		return this.paused;
	}

	/** Summary of blocked cuts and copies in the current session. */
	sessionSummary(): string {
		const stats = this.guard?.stats() ?? { cuts: 0, copies: 0, total: 0 };
		return formatSessionSummary(stats.cuts, stats.copies, this.paused);
	}

	/** A setting changed: the guard forgets a first press, and the settings tab shows the change. */
	applySettings(): void {
		this.guard?.reset();
		this.settingTab?.update();
	}

	private async runLine(editor: Editor, kind: Kind): Promise<void> {
		if (this.stopped) return;
		const view = viewFor(editor, activeDocument);
		if (!view) {
			new Notice('Click in the text of a note first.');
			return;
		}
		const result = await lineCommand(view, kind, (text) => navigator.clipboard.writeText(text));
		if (result === 'read-only') new Notice('This note is read-only, so the line was not cut.');
		if (result === 'marked') new Notice(`The command acts on text. For a selected image or table cells, use ${kind === 'cut' ? 'cut' : 'copy'} from the menu or the keyboard.`);
		if (result === 'no-clipboard') new Notice('Obsidian could not write to the clipboard. The note did not change.');
	}

	async loadSettings(): Promise<void> {
		this.settings = normalizeSettings((await this.loadData()) as Partial<LineCutGuardSettings> | null);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}
