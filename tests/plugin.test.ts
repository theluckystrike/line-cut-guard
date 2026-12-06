import { describe, expect, it, vi } from 'vitest';
import { App } from 'obsidian-test-mocks/obsidian';
import LineCutGuardPlugin from '../src/main';
import { DEFAULT_SETTINGS, normalizeSettings } from '../src/settings';
import { formatSessionSummary, lineRanges, mayNotify, nothingSelected, shortcutKind, step } from '../src/guard';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { ClipGuard, lineCommand, viewFor } from '../src/clip';
import { bindPro, isPro } from '../src/pro';
import manifest from '../manifest.json';

describe('LineCutGuardPlugin', () => {
	it('loads with default settings against an in-memory vault', async () => {
		const app = App.createConfigured__({ files: { 'notes/a.md': '# Hello world' } });
		const plugin = new LineCutGuardPlugin(app as never, manifest as never);
		await plugin.loadSettings();
		expect(plugin.settings).toEqual(DEFAULT_SETTINGS);
		expect(DEFAULT_SETTINGS).toEqual({ cut: 'block', copy: 'allow', notice: true });
	});

	it('repairs bad saved settings and keeps good ones', () => {
		expect(normalizeSettings({ cut: 'never' as never, copy: 5 as never, notice: 'yes' as never })).toEqual(DEFAULT_SETTINGS);
		expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
		expect(normalizeSettings('invalid' as never)).toEqual(DEFAULT_SETTINGS);
		expect(normalizeSettings({ cut: 'allow', copy: 'twice', notice: false })).toEqual({ cut: 'allow', copy: 'twice', notice: false });
	});

	it('handles non-array ranges, NaN timestamps, and null key fields safely', () => {
		expect(nothingSelected(null as never, false)).toBe(true);
		expect(nothingSelected([null as never], false)).toBe(false);
		expect(shortcutKind(null as never, undefined as never, true, false, false, false, false)).toBeNull();
		expect(mayNotify(null, Number.NaN, 'stopped')).toBe(false);
		expect(mayNotify(Number.NaN, 1000, 'stopped')).toBe(true);
		const out = step({
			kind: 'cut',
			mode: 'twice',
			pro: true,
			nothingSelected: true,
			token: 't1',
			now: Number.NaN,
			repeat: false,
			pending: { kind: 'cut', token: 't1', time: Number.NaN },
		});
		expect(out).toEqual({ action: 'stop', pending: { kind: 'cut', token: 't1', time: 0 }, message: 'press-again' });
	});

	it('strips CRLF carriage returns and ignores NaN cursors in lineRanges', () => {
		expect(lineRanges('alpha\r\nbeta\r\n', [2, Number.NaN, Number.POSITIVE_INFINITY])).toEqual({
			text: 'alpha',
			ranges: [[0, 7]],
		});
		expect(lineRanges(null as never, [0])).toEqual({ text: '', ranges: [[0, 0]] });
		expect(lineRanges('alpha\nbeta', null as never)).toEqual({ text: '', ranges: [] });
	});

	it('guards viewFor with missing document and clears guard and pro state in onunload', () => {
		expect(viewFor(null, null)).toBeNull();
		const app = App.createConfigured__({ files: { 'notes/a.md': '# Hello' } });
		const plugin = new LineCutGuardPlugin(app as never, manifest as never);
		const unbind = vi.fn();
		const pro = { isPro: () => true, onChange: () => unbind } as never;
		plugin.pro = pro;
		bindPro(pro);
		plugin.guard = new ClipGuard(app as never, () => plugin.options(), () => undefined);
		plugin.onunload();
		expect(plugin.guard).toBeNull();
		expect(plugin.pro).toBeNull();
		expect(isPro()).toBe(false);
		expect(unbind).toHaveBeenCalledOnce();
	});

	it('aborts pending onload on unload and returns read-only on cut in read-only editors', async () => {
		const app = App.createConfigured__({ files: { 'notes/a.md': '# Hello' } });
		const plugin = new LineCutGuardPlugin(app as never, manifest as never);
		let finishLoad!: () => void;
		plugin.loadData = () => new Promise<null>((resolve) => { finishLoad = () => resolve(null); });
		const loading = plugin.onload();
		plugin.onunload();
		finishLoad();
		await loading;
		expect(plugin.pro).toBeNull();
		expect(plugin.guard).toBeNull();

		const parent = document.createElement('div');
		document.body.appendChild(parent);
		const view = new EditorView({
			state: EditorState.create({ doc: 'readonly line', extensions: [EditorState.readOnly.of(true)] }),
			parent,
		});
		const write = vi.fn(async () => undefined);
		expect(await lineCommand(view, 'cut', write)).toBe('read-only');
		expect(write).not.toHaveBeenCalled();
		view.destroy();
		parent.remove();
	});

	it('formats session summaries and tracks pause state and blocked counts', () => {
		expect(formatSessionSummary(0, 0, false)).toBe('Line Cut Guard (Active): stopped 0 cuts and 0 copies this session.');
		expect(formatSessionSummary(1, 1, true)).toBe('Line Cut Guard (Paused): stopped 1 cut and 1 copy this session.');
		expect(formatSessionSummary(3, 2, false)).toBe('Line Cut Guard (Active): stopped 3 cuts and 2 copies this session.');
		expect(formatSessionSummary(Number.NaN, -4, false)).toBe('Line Cut Guard (Active): stopped 0 cuts and 0 copies this session.');

		const app = App.createConfigured__({ files: { 'notes/a.md': 'alpha\nbeta' } });
		const plugin = new LineCutGuardPlugin(app as never, manifest as never);
		const parent = document.createElement('div');
		document.body.appendChild(parent);
		const view = new EditorView({ state: EditorState.create({ doc: 'alpha\nbeta' }), parent });
		let now = 1000;
		const guard = new ClipGuard(app as never, () => ({ active: !plugin.paused, cut: 'block', copy: 'block', notice: false, pro: false }), () => undefined, () => now);
		plugin.guard = guard;

		const fire = (type: 'cut' | 'copy') => {
			const ev = new ClipboardEvent(type, { bubbles: true, cancelable: true });
			Object.defineProperty(ev, 'isTrusted', { value: true });
			Object.defineProperty(ev, 'target', { value: view.contentDOM });
			guard.onClipboard(ev);
			return ev.defaultPrevented;
		};

		expect(fire('cut')).toBe(true);
		now += 500;
		expect(fire('copy')).toBe(true);
		expect(guard.stats()).toEqual({ cuts: 1, copies: 1, total: 2 });
		expect(plugin.sessionSummary()).toBe('Line Cut Guard (Active): stopped 1 cut and 1 copy this session.');

		expect(plugin.togglePause()).toBe(true);
		expect(plugin.paused).toBe(true);
		expect(fire('cut')).toBe(false);
		expect(guard.stats()).toEqual({ cuts: 1, copies: 1, total: 2 });
		expect(plugin.sessionSummary()).toBe('Line Cut Guard (Paused): stopped 1 cut and 1 copy this session.');

		expect(plugin.togglePause()).toBe(false);
		expect(fire('cut')).toBe(true);
		expect(guard.stats()).toEqual({ cuts: 2, copies: 1, total: 3 });

		plugin.onunload();
		expect(plugin.paused).toBe(false);
		expect(guard.stats()).toEqual({ cuts: 0, copies: 0, total: 0 });
		view.destroy();
		parent.remove();
	});
});
