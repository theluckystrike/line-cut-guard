import { describe, expect, it, vi } from 'vitest';
import { App } from 'obsidian-test-mocks/obsidian';
import LineCutGuardPlugin from '../src/main';
import { DEFAULT_SETTINGS, normalizeSettings } from '../src/settings';
import { lineRanges, mayNotify, nothingSelected, shortcutKind, step } from '../src/guard';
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
});
