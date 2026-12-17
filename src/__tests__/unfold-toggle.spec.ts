jest.mock('../request', () => ({
  requestAPI: jest.fn().mockResolvedValue({ symlinks: {} })
}));

import { DocumentManager } from '@jupyterlab/docmanager';
import { DocumentRegistry } from '@jupyterlab/docregistry';
import { DocumentWidgetOpenerMock } from '@jupyterlab/docregistry/lib/testutils';
import type { Contents } from '@jupyterlab/services';
import { ServiceManagerMock } from '@jupyterlab/services/lib/testutils';
import { nullTranslator } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';

import { TreeDirListing } from '../listing';
import { TreeFileBrowserModel } from '../model';
import { requestAPI } from '../request';

const requestMock = requestAPI as jest.Mock;

const EXPANDED = 'jp-mod-expanded';
const BUSY = 'jp-mod-busy';
const ANIMATING = 'jp-AdvancedFileBrowser-animating';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

async function drain(turns = 3): Promise<void> {
  for (let turn = 0; turn < turns; turn++) {
    await tick();
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 50 && !condition(); turn++) {
    await tick();
  }
  expect(condition()).toBe(true);
}

interface IFakeAnimation {
  node: HTMLElement;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  cancel: jest.Mock;
  finished: Promise<void>;
  resolve: () => void;
}

let animations: IFakeAnimation[] = [];
let log: string[] = [];
let onAnimate: ((node: HTMLElement) => void) | null = null;
let savedAnimate: unknown;
let cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  animations = [];
  log = [];
  onAnimate = null;
  cleanups = [];
  requestMock.mockReset().mockResolvedValue({ symlinks: {} });
  savedAnimate = (HTMLElement.prototype as any).animate;
  (HTMLElement.prototype as any).animate = jest.fn(function (
    this: HTMLElement,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions
  ) {
    log.push('animate');
    onAnimate?.(this);
    let resolve!: () => void;
    let reject!: (reason?: unknown) => void;
    const finished = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const animation: IFakeAnimation = {
      node: this,
      keyframes,
      options,
      cancel: jest.fn(() => {
        log.push('cancel');
        reject(new Error('The animation was cancelled.'));
      }),
      finished,
      resolve
    };
    animations.push(animation);
    return animation;
  });
});

afterEach(async () => {
  restoreGets.splice(0).forEach(restore => restore());
  heldReleases.splice(0).forEach(release => release());
  await drain(4);
  for (const cleanup of cleanups.reverse()) {
    await cleanup();
  }
  cleanups = [];
  if (savedAnimate === undefined) {
    delete (HTMLElement.prototype as any).animate;
  } else {
    (HTMLElement.prototype as any).animate = savedAnimate;
  }
  jest.restoreAllMocks();
  document.body.innerHTML = '';
});

const restoreGets: (() => void)[] = [];
const heldReleases: (() => void)[] = [];

function row(path: string, type: string): Contents.IModel {
  return {
    name: path.slice(path.lastIndexOf('/') + 1),
    path,
    type,
    writable: true,
    created: '2026-01-01T00:00:00Z',
    last_modified: '2026-01-01T00:00:00Z',
    mimetype: '',
    content: null,
    format: null
  };
}

async function setup() {
  const services = new ServiceManagerMock();
  await services.contents.save('a', { type: 'directory' });
  await services.contents.save('a/x.txt', { type: 'file' });
  await services.contents.save('a/y.txt', { type: 'file' });
  await services.contents.save('b', { type: 'directory' });
  await services.contents.save('b/z.txt', { type: 'file' });
  await services.contents.save('empty', { type: 'directory' });
  await services.contents.save('old.txt', { type: 'file' });
  const manager = new DocumentManager({
    registry: new DocumentRegistry(),
    opener: new DocumentWidgetOpenerMock(),
    manager: services as unknown as DocumentManager.IOptions['manager']
  });
  const model = new TreeFileBrowserModel({
    manager,
    unfolding: true,
    auto: false,
    refreshStandby: 'never'
  });
  const listing = new TreeDirListing({ model, translator: nullTranslator });
  Widget.attach(listing, document.body);
  cleanups.push(() => {
    if (!listing.isDisposed) {
      listing.dispose();
    }
    if (!model.isDisposed) {
      model.dispose();
    }
  });
  await model.cd('/');
  await waitFor(() => nodeOf(listing, 'a') !== undefined);
  return { model, listing, services };
}

/**
 * Hold the contents GETs of `folders` until their release functions run, keyed
 * by folder basename in `byPath`.
 */
function holdReads(
  model: TreeFileBrowserModel,
  folders: string[] = ['a']
): { held: (() => void)[]; byPath: Map<string, (() => void)[]> } {
  const contents = model.manager.services.contents;
  const original = contents.get;
  const held: (() => void)[] = [];
  const byPath = new Map<string, (() => void)[]>();
  contents.get = ((path: string, options?: any) => {
    const answered = original.call(contents, path, options);
    if (folders.includes(path) || folders.includes(PathExtBasename(path))) {
      return new Promise(resolve => {
        const release = () => resolve(answered);
        held.push(release);
        const name = PathExtBasename(path);
        byPath.set(name, [...(byPath.get(name) ?? []), release]);
      });
    }
    return answered;
  }) as typeof contents.get;
  restoreGets.push(() => {
    contents.get = original;
  });
  heldReleases.push(...held);
  return { held, byPath };
}

const PathExtBasename = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const itemsOf = (listing: TreeDirListing) =>
  Array.from(listing.sortedItems(), item => item.path);

const nodesOf = (listing: TreeDirListing) =>
  (listing as unknown as { _items: HTMLElement[] })._items;

function nodeOf(
  listing: TreeDirListing,
  path: string
): HTMLElement | undefined {
  const index = itemsOf(listing).indexOf(path);
  return index === -1 ? undefined : nodesOf(listing)[index];
}

const textOf = (node: HTMLElement | undefined) =>
  node?.querySelector<HTMLElement>('.jp-DirListing-itemText') ?? null;

const toggleOf = (node: HTMLElement | undefined) =>
  node?.querySelector<HTMLElement>('.jp-AdvancedFileBrowser-toggle') ?? null;

const OPEN_ICON = 'jupyterlab-advanced-file-browser-extension:folder-open';
const CLOSED_ICON = 'ui-components:folder';

const iconOf = (node: HTMLElement | undefined): string | undefined =>
  node
    ?.querySelector<HTMLElement>('.jp-DirListing-itemIcon')
    ?.querySelector('svg')
    ?.getAttribute('data-icon') ?? undefined;

async function waitForIcon(
  listing: TreeDirListing,
  path: string,
  icon: string
): Promise<void> {
  for (
    let turn = 0;
    turn < 50 && iconOf(nodeOf(listing, path)) !== icon;
    turn++
  ) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(iconOf(nodeOf(listing, path))).toBe(icon);
}

async function flushFrames(turns = 2): Promise<void> {
  for (let turn = 0; turn < turns; turn++) {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  }
}

function traceLayout(listing: TreeDirListing): void {
  const content = (listing as unknown as { contentNode: HTMLElement })
    .contentNode;
  const isRow = (element: unknown): boolean =>
    element instanceof Element &&
    element.parentElement === content &&
    element.classList.contains('jp-DirListing-item');
  const computed = window.getComputedStyle.bind(window);
  jest
    .spyOn(window, 'getComputedStyle')
    .mockImplementation((element: Element, pseudo?: string | null) => {
      if (isRow(element)) {
        log.push('computed');
      }
      return computed(element, pseudo as any);
    });
  const rect = Element.prototype.getBoundingClientRect;
  jest
    .spyOn(Element.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: Element) {
      if (isRow(this)) {
        log.push('rect');
      }
      return rect.call(this);
    });
  const add = DOMTokenList.prototype.add;
  jest.spyOn(DOMTokenList.prototype, 'add').mockImplementation(function (
    this: DOMTokenList,
    ...tokens: string[]
  ) {
    if (tokens.includes(ANIMATING)) {
      log.push('class');
    }
    return add.apply(this, tokens);
  });
}

function expectMeasuredBeforeWrites(minimum: number): void {
  const measures: number[] = [];
  const writes: number[] = [];
  log.forEach((event, index) => {
    if (event === 'rect' || event === 'computed') {
      measures.push(index);
    } else if (event === 'class' || event === 'animate' || event === 'cancel') {
      writes.push(index);
    }
  });
  expect(measures.length).toBeGreaterThanOrEqual(minimum);
  expect(writes.length).toBeGreaterThan(0);
  expect(Math.max(...measures)).toBeLessThan(Math.min(...writes));
}

const toggleFor = (listing: TreeDirListing, path: string): void =>
  (listing as unknown as { _toggle(path: string): void })._toggle(path);

const pendingRevealsOf = (listing: TreeDirListing): Set<string> =>
  (listing as unknown as { _pendingReveals: Set<string> })._pendingReveals;

const expandingOf = (listing: TreeDirListing) =>
  (
    listing as unknown as {
      _expanding: Map<
        string,
        {
          node: HTMLElement;
          natural: { height: number };
          animation: IFakeAnimation;
        }
      >;
    }
  )._expanding;

const pathOfNode = (
  listing: TreeDirListing,
  node: HTMLElement | undefined
): string | undefined => {
  const index = node ? nodesOf(listing).indexOf(node) : -1;
  return index === -1 ? undefined : itemsOf(listing)[index];
};

describe('TreeDirListing toggle response', () => {
  it('ACC-UNFOLD-215-TOGGLE-RESPONSE fold measures every row before the first write, flips the triangle before the first collapse and starts 120 ms collapses', async () => {
    const { model, listing } = await setup();
    await model.toggle('a');
    await waitFor(() => nodeOf(listing, 'a/y.txt') !== undefined);
    traceLayout(listing);
    log.length = 0;

    const folder = nodeOf(listing, 'a')!;
    const children = ['a/x.txt', 'a/y.txt'].map(path => nodeOf(listing, path)!);
    let toggleAtFirstAnimate: {
      expanded: boolean;
      glyph: string | null;
    } | null = null;
    onAnimate = () => {
      if (toggleAtFirstAnimate === null) {
        const toggle = toggleOf(folder)!;
        toggleAtFirstAnimate = {
          expanded: toggle.classList.contains(EXPANDED),
          glyph: toggle.textContent
        };
      }
    };

    toggleFor(listing, 'a');

    expect(toggleAtFirstAnimate).toEqual({ expanded: false, glyph: '▸' });
    expect(animations.map(animation => animation.node)).toEqual(children);
    expect(
      animations.map(animation => [
        animation.options.duration,
        animation.options.easing,
        animation.options.fill
      ])
    ).toEqual([
      [120, 'cubic-bezier(0.2, 0, 0, 1)', 'forwards'],
      [120, 'cubic-bezier(0.2, 0, 0, 1)', 'forwards']
    ]);
    expect(nodeOf(listing, 'a')).toBe(folder);
    expect(toggleOf(folder)!.classList.contains(EXPANDED)).toBe(false);
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(false);
    expect(textOf(folder)!.getAttribute('aria-expanded')).toBe('false');
    expectMeasuredBeforeWrites(2);
    expect(log.filter(event => event === 'class')).toHaveLength(2);

    // The second press measures every row before cancelling any collapse and reverses from live values.
    const naturals = animations.map(animation => animation.keyframes[0]);
    const live = children.map(node => {
      const { paddingTop, paddingBottom, opacity } = getComputedStyle(node);
      return {
        height: `${node.getBoundingClientRect().height}px`,
        paddingTop,
        paddingBottom,
        opacity
      };
    });
    log.length = 0;

    toggleFor(listing, 'a');

    expect(animations).toHaveLength(4);
    const reverses = animations.slice(2);
    expect(reverses.map(animation => animation.node)).toEqual(children);
    expect(
      animations
        .slice(0, 2)
        .every(animation => animation.cancel.mock.calls.length === 1)
    ).toBe(true);
    reverses.forEach((animation, i) => {
      expect(animation.keyframes).toEqual([live[i], naturals[i]]);
    });
    expect(reverses.map(animation => animation.options)).toEqual([
      { duration: 120, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
      { duration: 120, easing: 'cubic-bezier(0.2, 0, 0, 1)' }
    ]);
    expectMeasuredBeforeWrites(4);
    expect(log.filter(event => event === 'cancel')).toHaveLength(2);
    expect(log.filter(event => event === 'animate')).toHaveLength(2);

    reverses.forEach(animation => animation.resolve());
    await drain(1);
    children.forEach(node =>
      expect(node.classList.contains(ANIMATING)).toBe(false)
    );
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE unfold marks the row busy synchronously, clears it on render and animates every row after all measurements', async () => {
    const { model, listing } = await setup();
    const { held } = holdReads(model, ['a']);
    traceLayout(listing);
    log.length = 0;

    toggleFor(listing, 'a');

    const folder = nodeOf(listing, 'a')!;
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(true);
    expect(toggleOf(folder)!.classList.contains(EXPANDED)).toBe(false);
    expect(textOf(folder)!.getAttribute('aria-busy')).toBe('true');
    expect(textOf(folder)!.getAttribute('aria-expanded')).toBe('false');
    expect(animations).toEqual([]);
    await waitFor(() => held.length > 0);
    expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
      true
    );

    held.splice(0).forEach(release => release());
    await waitFor(() => nodeOf(listing, 'a/y.txt') !== undefined);

    const after = nodeOf(listing, 'a')!;
    expect(toggleOf(after)!.classList.contains(BUSY)).toBe(false);
    expect(textOf(after)!.hasAttribute('aria-busy')).toBe(false);
    expect(textOf(after)!.getAttribute('aria-expanded')).toBe('true');
    expect(toggleOf(after)!.classList.contains(EXPANDED)).toBe(true);
    expect(animations.map(animation => animation.node)).toEqual(
      ['a/x.txt', 'a/y.txt'].map(path => nodeOf(listing, path)!)
    );
    expect(animations.map(animation => animation.options.duration)).toEqual([
      160, 160
    ]);
    expect(pendingRevealsOf(listing).size).toBe(0);
    expectMeasuredBeforeWrites(2);
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE clears the pending state when a 404 leaves the folder folded', async () => {
    const { model, listing } = await setup();
    const contents = model.manager.services.contents;
    const original = contents.get;
    contents.get = ((path: string, options?: any) => {
      if (path === 'a') {
        return Promise.reject({ response: { status: 404 } });
      }
      return original.call(contents, path, options);
    }) as typeof contents.get;
    restoreGets.push(() => {
      contents.get = original;
    });

    toggleFor(listing, 'a');
    expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
      true
    );

    await waitFor(
      () => pendingRevealsOf(listing).size === 0 && !model.isUnfolded('a')
    );
    const folder = nodeOf(listing, 'a');
    expect(folder).toBeDefined();
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(false);
    expect(textOf(folder)!.hasAttribute('aria-busy')).toBe(false);
    expect(textOf(folder)!.getAttribute('aria-expanded')).toBe('false');
    expect(
      nodesOf(listing).some(node => toggleOf(node)?.classList.contains(BUSY))
    ).toBe(false);
    expect(
      nodesOf(listing).some(node => textOf(node)?.hasAttribute('aria-busy'))
    ).toBe(false);
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE clears the pending state when the folder read fails', async () => {
    const { model, listing } = await setup();
    const contents = model.manager.services.contents;
    const original = contents.get;
    contents.get = ((path: string, options?: any) => {
      if (path === 'a') {
        return Promise.reject(new Error('contents read failed'));
      }
      return original.call(contents, path, options);
    }) as typeof contents.get;
    restoreGets.push(() => {
      contents.get = original;
    });

    toggleFor(listing, 'a');
    const folder = nodeOf(listing, 'a')!;
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(true);

    await waitFor(
      () => pendingRevealsOf(listing).size === 0 && !model.isUnfolded('a')
    );
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(false);
    expect(textOf(folder)!.hasAttribute('aria-busy')).toBe(false);
    expect(textOf(folder)!.getAttribute('aria-expanded')).toBe('false');
    expect(animations).toEqual([]);
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE clears the pending state when the toggle rejects', async () => {
    const { model, listing } = await setup();
    jest
      .spyOn(model, 'toggle')
      .mockRejectedValueOnce(new Error('contents read failed'));

    toggleFor(listing, 'a');
    const folder = nodeOf(listing, 'a')!;
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(true);

    await waitFor(() => pendingRevealsOf(listing).size === 0);
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(false);
    expect(textOf(folder)!.hasAttribute('aria-busy')).toBe(false);
    expect(textOf(folder)!.getAttribute('aria-expanded')).toBe('false');
    expect(animations).toEqual([]);
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE a second press clears the pending state and folds the folder', async () => {
    const { model, listing } = await setup();
    holdReads(model, ['a']);

    toggleFor(listing, 'a');
    const folder = nodeOf(listing, 'a')!;
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(true);

    toggleFor(listing, 'a');
    expect(pendingRevealsOf(listing).size).toBe(0);
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(false);
    expect(textOf(folder)!.hasAttribute('aria-busy')).toBe(false);
    expect(model.isUnfolded('a')).toBe(false);
    expect(animations).toEqual([]);
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE navigation and disposal clear the pending state', async () => {
    const { model, listing } = await setup();
    holdReads(model, ['a']);

    toggleFor(listing, 'a');
    const folder = nodeOf(listing, 'a')!;
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(true);

    await model.cd('b');
    expect(pendingRevealsOf(listing).size).toBe(0);
    expect(folder.querySelector(`.${BUSY}`)).toBeNull();
    expect(textOf(folder)!.hasAttribute('aria-busy')).toBe(false);

    const { listing: second, model: secondModel } = await setup();
    holdReads(secondModel, ['a']);
    toggleFor(second, 'a');
    const secondFolder = nodeOf(second, 'a')!;
    expect(toggleOf(secondFolder)!.classList.contains(BUSY)).toBe(true);
    second.dispose();
    expect(pendingRevealsOf(second).size).toBe(0);
    expect(toggleOf(secondFolder)?.classList.contains(BUSY) ?? false).toBe(
      false
    );
    expect(textOf(secondFolder)!.hasAttribute('aria-busy')).toBe(false);
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE a create or rename render leaves the pressed folder busy until its rows arrive', async () => {
    const { model, listing } = await setup();
    const { held } = holdReads(model, ['a']);
    toggleFor(listing, 'a');
    expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
      true
    );
    const expectFolderBusy = (): void => {
      const folder = nodeOf(listing, 'a')!;
      expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(true);
      expect(toggleOf(folder)!.classList.contains(EXPANDED)).toBe(false);
      expect(textOf(folder)!.getAttribute('aria-busy')).toBe('true');
      expect(textOf(folder)!.getAttribute('aria-expanded')).toBe('false');
      expect(pendingRevealsOf(listing).has('a')).toBe(true);
      expect(animations).toEqual([]);
    };
    expectFolderBusy();

    (model.manager.services.contents.fileChanged as any).emit({
      type: 'new',
      oldValue: null,
      newValue: row('new.txt', 'file')
    });
    await waitFor(() => nodeOf(listing, 'new.txt') !== undefined);
    const created = nodeOf(listing, 'new.txt')!;
    expect(created.querySelector(`.${BUSY}`)).toBeNull();
    expect(textOf(created)!.hasAttribute('aria-busy')).toBe(false);
    expectFolderBusy();

    (model.manager.services.contents.fileChanged as any).emit({
      type: 'rename',
      oldValue: row('new.txt', 'file'),
      newValue: row('renamed.txt', 'file')
    });
    await waitFor(() => nodeOf(listing, 'renamed.txt') !== undefined);
    const renamed = nodeOf(listing, 'renamed.txt')!;
    expect(renamed.querySelector(`.${BUSY}`)).toBeNull();
    expect(textOf(renamed)!.hasAttribute('aria-busy')).toBe(false);
    expectFolderBusy();

    held.splice(0).forEach(release => release());
    await waitFor(() => nodeOf(listing, 'a/y.txt') !== undefined);
    const folder = nodeOf(listing, 'a')!;
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(false);
    expect(toggleOf(folder)!.classList.contains(EXPANDED)).toBe(true);
    expect(textOf(folder)!.hasAttribute('aria-busy')).toBe(false);
    expect(textOf(folder)!.getAttribute('aria-expanded')).toBe('true');
    expect(pendingRevealsOf(listing).size).toBe(0);
    expect(animations.map(animation => animation.node)).toEqual(
      ['a/x.txt', 'a/y.txt'].map(path => nodeOf(listing, path)!)
    );
    expect(animations.map(animation => animation.options.duration)).toEqual([
      160, 160
    ]);
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE an empty folder clears its pending state at settle and shows expanded', async () => {
    const { model, listing } = await setup();
    const { held } = holdReads(model, ['empty']);
    toggleFor(listing, 'empty');
    const pressed = nodeOf(listing, 'empty')!;
    expect(toggleOf(pressed)!.classList.contains(BUSY)).toBe(true);
    expect(toggleOf(pressed)!.classList.contains(EXPANDED)).toBe(false);
    expect(textOf(pressed)!.getAttribute('aria-busy')).toBe('true');
    expect(textOf(pressed)!.getAttribute('aria-expanded')).toBe('false');
    await waitFor(() => held.length > 0);
    expect(pendingRevealsOf(listing).has('empty')).toBe(true);

    held.splice(0).forEach(release => release());
    await waitFor(() => pendingRevealsOf(listing).size === 0);
    const folder = nodeOf(listing, 'empty')!;
    expect(model.isUnfolded('empty')).toBe(true);
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(false);
    expect(toggleOf(folder)!.classList.contains(EXPANDED)).toBe(true);
    expect(textOf(folder)!.hasAttribute('aria-busy')).toBe(false);
    expect(textOf(folder)!.getAttribute('aria-expanded')).toBe('true');
    expect(animations).toEqual([]);
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE fold then reopen keeps the row busy through a create render and shows only fresh rows', async () => {
    const { model, listing } = await setup();
    await model.toggle('a');
    await waitFor(() => nodeOf(listing, 'a/y.txt') !== undefined);
    await model.toggle('a');
    await waitFor(() => nodeOf(listing, 'a/y.txt') === undefined);
    const { held } = holdReads(model, ['a']);
    toggleFor(listing, 'a');
    expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
      true
    );
    await waitFor(() => held.length > 0);

    (model.manager.services.contents.fileChanged as any).emit({
      type: 'new',
      oldValue: null,
      newValue: row('new.txt', 'file')
    });
    await waitFor(() => nodeOf(listing, 'new.txt') !== undefined);
    const folder = nodeOf(listing, 'a')!;
    expect(nodeOf(listing, 'a/x.txt')).toBeUndefined();
    expect(nodeOf(listing, 'a/y.txt')).toBeUndefined();
    expect(toggleOf(folder)!.classList.contains(BUSY)).toBe(true);
    expect(toggleOf(folder)!.classList.contains(EXPANDED)).toBe(false);
    expect(textOf(folder)!.getAttribute('aria-busy')).toBe('true');
    expect(textOf(folder)!.getAttribute('aria-expanded')).toBe('false');
    expect(pendingRevealsOf(listing).has('a')).toBe(true);
    expect(animations).toEqual([]);

    held.splice(0).forEach(release => release());
    await waitFor(() => nodeOf(listing, 'a/y.txt') !== undefined);
    const after = nodeOf(listing, 'a')!;
    expect(toggleOf(after)!.classList.contains(BUSY)).toBe(false);
    expect(toggleOf(after)!.classList.contains(EXPANDED)).toBe(true);
    expect(textOf(after)!.hasAttribute('aria-busy')).toBe(false);
    expect(textOf(after)!.getAttribute('aria-expanded')).toBe('true');
    expect(pendingRevealsOf(listing).size).toBe(0);
    expect(animations.map(animation => animation.node)).toEqual(
      ['a/x.txt', 'a/y.txt'].map(path => nodeOf(listing, path)!)
    );
    expect(animations.map(animation => animation.options.duration)).toEqual([
      160, 160
    ]);
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE fold then reopen with a sibling unfold keeps both rows busy and loads fresh rows', async () => {
    const { model, listing } = await setup();
    await model.toggle('a');
    await waitFor(() => nodeOf(listing, 'a/y.txt') !== undefined);
    await model.toggle('a');
    await waitFor(() => nodeOf(listing, 'a/y.txt') === undefined);
    const { held, byPath } = holdReads(model, ['a', 'b']);
    toggleFor(listing, 'a');
    toggleFor(listing, 'b');
    await waitFor(() => held.length === 3);
    expect(byPath.get('a')).toHaveLength(2);
    expect(byPath.get('b')).toHaveLength(1);
    expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
      true
    );
    expect(toggleOf(nodeOf(listing, 'b')!)!.classList.contains(BUSY)).toBe(
      true
    );
    expect(pendingRevealsOf(listing)).toEqual(new Set(['a', 'b']));
    expect(animations).toEqual([]);

    byPath
      .get('a')!
      .splice(0)
      .forEach(release => release());
    await waitFor(() => nodeOf(listing, 'a/y.txt') !== undefined);
    expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(EXPANDED)).toBe(
      true
    );
    expect(toggleOf(nodeOf(listing, 'b')!)!.classList.contains(BUSY)).toBe(
      true
    );
    expect(nodeOf(listing, 'b/z.txt')).toBeUndefined();
    expect(pendingRevealsOf(listing)).toEqual(new Set(['b']));

    byPath
      .get('b')!
      .splice(0)
      .forEach(release => release());
    await waitFor(() => nodeOf(listing, 'b/z.txt') !== undefined);
    expect(pendingRevealsOf(listing).size).toBe(0);
    expect(toggleOf(nodeOf(listing, 'b')!)!.classList.contains(EXPANDED)).toBe(
      true
    );
    expect(animations.map(animation => animation.node)).toEqual(
      ['a/x.txt', 'a/y.txt', 'b/z.txt'].map(path => nodeOf(listing, path)!)
    );
    expect(animations.map(animation => animation.options.duration)).toEqual([
      160, 160, 160
    ]);
  });

  for (const [failure, error] of [
    ['404', { response: { status: 404 } }],
    ['failed', new Error('contents read failed')]
  ] as const) {
    it(`ACC-UNFOLD-215-TOGGLE-RESPONSE a ${failure} reopen leaves the row folded without children`, async () => {
      const { model, listing } = await setup();
      await model.toggle('a');
      await waitFor(() => nodeOf(listing, 'a/y.txt') !== undefined);
      await model.toggle('a');
      await waitFor(() => nodeOf(listing, 'a/y.txt') === undefined);
      const contents = model.manager.services.contents;
      const original = contents.get;
      const rejecters: ((reason: unknown) => void)[] = [];
      contents.get = ((path: string, options?: any) =>
        path === 'a'
          ? new Promise((_resolve, reject) => rejecters.push(reject))
          : original.call(contents, path, options)) as typeof contents.get;
      restoreGets.push(() => {
        contents.get = original;
      });
      toggleFor(listing, 'a');
      await waitFor(() => rejecters.length > 0);
      expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
        true
      );

      (contents.fileChanged as any).emit({
        type: 'new',
        oldValue: null,
        newValue: row('new.txt', 'file')
      });
      await waitFor(() => nodeOf(listing, 'new.txt') !== undefined);
      expect(nodeOf(listing, 'a/x.txt')).toBeUndefined();
      expect(nodeOf(listing, 'a/y.txt')).toBeUndefined();
      expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
        true
      );
      expect(
        toggleOf(nodeOf(listing, 'a')!)!.classList.contains(EXPANDED)
      ).toBe(false);
      expect(pendingRevealsOf(listing).has('a')).toBe(true);
      expect(animations).toEqual([]);

      rejecters.splice(0).forEach(reject => reject(error));
      await waitFor(
        () => pendingRevealsOf(listing).size === 0 && !model.isUnfolded('a')
      );
      const settled = nodeOf(listing, 'a')!;
      expect(toggleOf(settled)!.classList.contains(BUSY)).toBe(false);
      expect(toggleOf(settled)!.classList.contains(EXPANDED)).toBe(false);
      expect(toggleOf(settled)!.textContent).toBe('▸');
      expect(textOf(settled)!.hasAttribute('aria-busy')).toBe(false);
      expect(textOf(settled)!.getAttribute('aria-expanded')).toBe('false');
      expect(nodeOf(listing, 'a/x.txt')).toBeUndefined();
      expect(nodeOf(listing, 'a/y.txt')).toBeUndefined();
      expect(animations).toEqual([]);
    });
  }

  for (const symlinkOrder of ['first', 'second'] as const) {
    it(`ACC-UNFOLD-215-TOGGLE-RESPONSE two unfolds with held symlinks keep the first folder busy until render and animate 160 ms, releasing the ${symlinkOrder} symlink first`, async () => {
      const { model, listing } = await setup();
      const oldTxtNode = nodeOf(listing, 'old.txt')!;
      const symlinks: ((answer: unknown) => void)[] = [];
      requestMock.mockImplementation(
        () => new Promise(resolve => symlinks.push(resolve))
      );
      const { held } = holdReads(model, ['a', 'b']);
      toggleFor(listing, 'a');
      toggleFor(listing, 'b');
      await waitFor(() => held.length === 3);
      // First folder's own read, then the sibling read of a and b.
      held[0]();
      await waitFor(() => symlinks.length === 1);
      held[1]();
      held[2]();
      await waitFor(() => symlinks.length === 2);
      const busy = (path: string): boolean =>
        toggleOf(nodeOf(listing, path))!.classList.contains(BUSY);
      expect(busy('a')).toBe(true);
      expect(busy('b')).toBe(true);
      expect(pendingRevealsOf(listing)).toEqual(new Set(['a', 'b']));
      expect(nodeOf(listing, 'a/x.txt')).toBeUndefined();
      expect(nodeOf(listing, 'b/z.txt')).toBeUndefined();
      expect(animations).toEqual([]);

      const release = (index: number): void => {
        symlinks[index]({ symlinks: {} });
      };
      release(symlinkOrder === 'first' ? 0 : 1);
      await tick();
      if (symlinkOrder === 'first') {
        // The first folder's render is held until the second lookup settles.
        expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
          true
        );
        expect(
          toggleOf(nodeOf(listing, 'a')!)!.classList.contains(EXPANDED)
        ).toBe(false);
        expect(textOf(nodeOf(listing, 'a')!)!.getAttribute('aria-busy')).toBe(
          'true'
        );
        expect(
          textOf(nodeOf(listing, 'a')!)!.getAttribute('aria-expanded')
        ).toBe('false');
        expect(pendingRevealsOf(listing).has('a')).toBe(true);
        expect(nodeOf(listing, 'a/x.txt')).toBeUndefined();
        expect(animations).toEqual([]);
      } else {
        await waitFor(() => nodeOf(listing, 'b/z.txt') !== undefined);
        expect(pendingRevealsOf(listing).size).toBe(0);
        expect(busy('a')).toBe(false);
      }

      release(symlinkOrder === 'first' ? 1 : 0);
      await waitFor(
        () =>
          nodeOf(listing, 'a/x.txt') !== undefined &&
          nodeOf(listing, 'a/y.txt') !== undefined &&
          nodeOf(listing, 'b/z.txt') !== undefined
      );
      await waitFor(() => pendingRevealsOf(listing).size === 0);
      for (const path of ['a', 'b']) {
        const row = nodeOf(listing, path)!;
        expect(toggleOf(row)!.classList.contains(BUSY)).toBe(false);
        expect(toggleOf(row)!.classList.contains(EXPANDED)).toBe(true);
        expect(textOf(row)!.hasAttribute('aria-busy')).toBe(false);
        expect(textOf(row)!.getAttribute('aria-expanded')).toBe('true');
      }
      expect(animations.map(animation => animation.node)).toEqual(
        ['a/x.txt', 'a/y.txt', 'b/z.txt'].map(path => nodeOf(listing, path)!)
      );
      expect(animations.map(animation => animation.options.duration)).toEqual([
        160, 160, 160
      ]);
      // The two-unfold render reuses the old.txt row node for b; its open icon must win after stock's frame.
      expect(nodeOf(listing, 'b')).toBe(oldTxtNode);
      await flushFrames();
      expect(iconOf(nodeOf(listing, 'a'))).toBe(OPEN_ICON);
      expect(iconOf(nodeOf(listing, 'b'))).toBe(OPEN_ICON);
    });
  }

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE a later unfold inserting rows above keeps the running expand on the node now showing its item', async () => {
    const { model, listing } = await setup();
    const content = (listing as unknown as { contentNode: HTMLElement })
      .contentNode;
    const rect = Element.prototype.getBoundingClientRect;
    jest
      .spyOn(Element.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: Element) {
        if (
          this.parentElement === content &&
          this.classList.contains('jp-DirListing-item')
        ) {
          const active = animations.some(
            animation =>
              animation.node === this &&
              animation.cancel.mock.calls.length === 0
          );
          const height = active ? 12 : 24;
          return {
            x: 0,
            y: 0,
            width: 100,
            height,
            top: 0,
            right: 100,
            bottom: height,
            left: 0,
            toJSON: () => ({})
          } as DOMRect;
        }
        return rect.call(this);
      });
    const { held, byPath } = holdReads(model, ['a', 'b']);
    toggleFor(listing, 'b');
    toggleFor(listing, 'a');
    await waitFor(() => held.length === 3);
    expect(byPath.get('b')).toHaveLength(2);
    expect(byPath.get('a')).toHaveLength(1);

    // Releasing b renders b/z and starts its 160 ms expand.
    byPath
      .get('b')!
      .splice(0)
      .forEach(release => release());
    await waitFor(() => animations.length === 1);
    const first = animations[0];
    expect(first.node).toBe(nodeOf(listing, 'b/z.txt'));
    expect(first.options.duration).toBe(160);
    expect(first.keyframes[1]).toMatchObject({ height: '24px' });
    expect(expandingOf(listing).get('b/z.txt')?.animation).toBe(first);
    const oldNode = first.node;
    let firstRejected = false;
    first.finished.catch(() => {
      firstRejected = true;
    });

    // Releasing a inserts a/x and a/y above b/z while b/z's expand still runs.
    byPath
      .get('a')!
      .splice(0)
      .forEach(release => release());
    await waitFor(
      () =>
        firstRejected &&
        nodeOf(listing, 'a/y.txt') !== undefined &&
        nodeOf(listing, 'b/z.txt') !== undefined &&
        expandingOf(listing).size === 3
    );
    // Stock row reuse moved the old b/z node to a/y.
    expect(nodeOf(listing, 'a/y.txt')).toBe(oldNode);
    expect(nodeOf(listing, 'b/z.txt')).not.toBe(oldNode);
    expect(pathOfNode(listing, oldNode)).toBe('a/y.txt');
    expect(first.cancel).toHaveBeenCalledTimes(1);
    expect(Array.from(expandingOf(listing).values())).not.toContainEqual(
      expect.objectContaining({ animation: first })
    );
    // b/z's cancelled animation rejected after a/y's expand started; it must not strip a/y's class.
    expect(oldNode.classList.contains(ANIMATING)).toBe(true);

    const map = expandingOf(listing);
    expect(Array.from(map.keys()).sort()).toEqual([
      'a/x.txt',
      'a/y.txt',
      'b/z.txt'
    ]);
    for (const [path, entry] of map) {
      expect(entry.node).toBe(nodeOf(listing, path));
      expect(entry.animation.node).toBe(entry.node);
      expect(pathOfNode(listing, entry.node)).toBe(path);
      expect(entry.animation.options.duration).toBe(160);
      expect(entry.animation.cancel).not.toHaveBeenCalled();
      expect(entry.node.classList.contains(ANIMATING)).toBe(true);
      expect(entry.natural.height).toBe(24);
      expect(entry.animation.keyframes[1]).toMatchObject({ height: '24px' });
    }
    expect(map.get('b/z.txt')!.animation).not.toBe(first);
    expect(
      animations.filter(animation => animation.cancel.mock.calls.length === 0)
    ).toHaveLength(3);

    const live = Array.from(expandingOf(listing).entries());
    for (const [path, entry] of live) {
      entry.animation.resolve();
      await drain(1);
      expect(entry.node.classList.contains(ANIMATING)).toBe(false);
      expect(expandingOf(listing).has(path)).toBe(false);
      for (const other of expandingOf(listing).values()) {
        expect(other.node.classList.contains(ANIMATING)).toBe(true);
      }
    }
    expect(expandingOf(listing).size).toBe(0);
    expect(oldNode.classList.contains(ANIMATING)).toBe(false);
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE a single unfold keeps its 160 ms expands on the child rows and clears them when they finish', async () => {
    const { listing } = await setup();
    toggleFor(listing, 'a');
    await waitFor(() => nodeOf(listing, 'a/y.txt') !== undefined);
    await waitFor(() => expandingOf(listing).size === 2);
    const map = expandingOf(listing);
    expect(Array.from(map.keys()).sort()).toEqual(['a/x.txt', 'a/y.txt']);
    for (const [path, entry] of map) {
      expect(entry.node).toBe(nodeOf(listing, path));
      expect(entry.animation.node).toBe(entry.node);
      expect(entry.animation.options.duration).toBe(160);
    }
    expect(animations.map(animation => animation.node)).toEqual(
      ['a/x.txt', 'a/y.txt'].map(path => nodeOf(listing, path)!)
    );
    expect(animations.map(animation => animation.options.duration)).toEqual([
      160, 160
    ]);

    animations.forEach(animation => animation.resolve());
    await drain();
    expect(expandingOf(listing).size).toBe(0);
    ['a/x.txt', 'a/y.txt'].forEach(path =>
      expect(nodeOf(listing, path)!.classList.contains(ANIMATING)).toBe(false)
    );
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE a render during a pending reveal paints the closed icon and a successful reveal ends with the open icon', async () => {
    const { model, listing } = await setup();
    await waitForIcon(listing, 'a', CLOSED_ICON);
    const { held } = holdReads(model, ['a']);
    toggleFor(listing, 'a');
    expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
      true
    );

    (model.manager.services.contents.fileChanged as any).emit({
      type: 'new',
      oldValue: null,
      newValue: row('new.txt', 'file')
    });
    await waitFor(() => nodeOf(listing, 'new.txt') !== undefined);
    await waitForIcon(listing, 'a', CLOSED_ICON);
    expect(iconOf(nodeOf(listing, 'a'))).toBe(CLOSED_ICON);
    expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
      true
    );

    held.splice(0).forEach(release => release());
    await waitFor(() => nodeOf(listing, 'a/y.txt') !== undefined);
    await waitForIcon(listing, 'a', OPEN_ICON);
    expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
      false
    );
    expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(EXPANDED)).toBe(
      true
    );
  });

  for (const [failure, error] of [
    ['404', { response: { status: 404 } }],
    ['failed', new Error('contents read failed')]
  ] as const) {
    it(`ACC-UNFOLD-215-TOGGLE-RESPONSE a ${failure} settle leaves the closed icon on the folded row`, async () => {
      const { model, listing } = await setup();
      await waitForIcon(listing, 'a', CLOSED_ICON);
      const contents = model.manager.services.contents;
      const original = contents.get;
      const rejecters: ((reason: unknown) => void)[] = [];
      contents.get = ((path: string, options?: any) =>
        path === 'a'
          ? new Promise((_resolve, reject) => rejecters.push(reject))
          : original.call(contents, path, options)) as typeof contents.get;
      restoreGets.push(() => {
        contents.get = original;
      });
      toggleFor(listing, 'a');
      await waitFor(() => rejecters.length > 0);

      (contents.fileChanged as any).emit({
        type: 'new',
        oldValue: null,
        newValue: row('new.txt', 'file')
      });
      await waitFor(() => nodeOf(listing, 'new.txt') !== undefined);
      await waitForIcon(listing, 'a', CLOSED_ICON);
      expect(iconOf(nodeOf(listing, 'a'))).toBe(CLOSED_ICON);
      expect(toggleOf(nodeOf(listing, 'a')!)!.classList.contains(BUSY)).toBe(
        true
      );

      rejecters.splice(0).forEach(reject => reject(error));
      await waitFor(
        () => pendingRevealsOf(listing).size === 0 && !model.isUnfolded('a')
      );
      await waitForIcon(listing, 'a', CLOSED_ICON);
      const rowA = nodeOf(listing, 'a')!;
      expect(iconOf(rowA)).toBe(CLOSED_ICON);
      expect(toggleOf(rowA)!.classList.contains(BUSY)).toBe(false);
      expect(toggleOf(rowA)!.classList.contains(EXPANDED)).toBe(false);
      expect(textOf(rowA)!.getAttribute('aria-expanded')).toBe('false');
      expect(iconOf(nodeOf(listing, 'a/y.txt'))).toBeUndefined();
    });
  }

  for (const [failure, error] of [
    ['404', { response: { status: 404 } }],
    ['failed', new Error('contents read failed')]
  ] as const) {
    it(`ACC-UNFOLD-215-TOGGLE-RESPONSE a ${failure} settle clears pending while an unrelated symlink lookup is held`, async () => {
      const { model, listing } = await setup();
      const releases: ((answer: unknown) => void)[] = [];
      requestMock.mockImplementation(
        () => new Promise(resolve => releases.push(resolve))
      );
      cleanups.push(async () => {
        releases.splice(0).forEach(release => release({ symlinks: {} }));
        await drain(4);
      });
      const contents = model.manager.services.contents;
      (contents.fileChanged as any).emit({
        type: 'new',
        oldValue: null,
        newValue: row('new.txt', 'file')
      });
      await waitFor(() => nodeOf(listing, 'new.txt') !== undefined);
      expect(releases.length).toBeGreaterThan(0);

      const original = contents.get;
      const rejecters: ((reason: unknown) => void)[] = [];
      contents.get = ((path: string, options?: any) =>
        path === 'a'
          ? new Promise((_resolve, reject) => rejecters.push(reject))
          : original.call(contents, path, options)) as typeof contents.get;
      restoreGets.push(() => {
        contents.get = original;
      });
      toggleFor(listing, 'a');
      await waitFor(() => rejecters.length > 0);
      rejecters.splice(0).forEach(reject => reject(error));
      await waitFor(() => !model.isUnfolded('a'));

      expect(pendingRevealsOf(listing).size).toBe(0);
      const folded = nodeOf(listing, 'a')!;
      expect(toggleOf(folded)!.classList.contains(BUSY)).toBe(false);
      expect(textOf(folded)!.getAttribute('aria-busy')).toBeNull();
      expect(toggleOf(folded)!.classList.contains(EXPANDED)).toBe(false);
      expect(textOf(folded)!.getAttribute('aria-expanded')).toBe('false');
      expect(nodeOf(listing, 'a/x.txt')).toBeUndefined();
      expect(nodeOf(listing, 'a/y.txt')).toBeUndefined();
      expect(releases.length).toBeGreaterThan(0);
      expect(model.symlinkPending).toBe(true);

      releases.splice(0).forEach(release => release({ symlinks: {} }));
      await waitFor(() => !model.symlinkPending);
      await drain(4);
      const settled = nodeOf(listing, 'a')!;
      expect(toggleOf(settled)!.classList.contains(BUSY)).toBe(false);
      expect(toggleOf(settled)!.classList.contains(EXPANDED)).toBe(false);
      expect(textOf(settled)!.getAttribute('aria-expanded')).toBe('false');
      expect(nodeOf(listing, 'a/x.txt')).toBeUndefined();
      expect(nodeOf(listing, 'a/y.txt')).toBeUndefined();
    });
  }

  for (const first of ['a', 'b'] as const) {
    it(`ACC-UNFOLD-215-TOGGLE-RESPONSE two unfolds on different folders stay busy and reveal when their rows arrive, releasing ${first} first`, async () => {
      const { model, listing } = await setup();
      traceLayout(listing);
      log.length = 0;
      const { held, byPath } = holdReads(model, ['a', 'b']);
      const release = (path: string): void => {
        byPath
          .get(path)
          ?.splice(0)
          .forEach(done => done());
      };

      toggleFor(listing, 'a');
      toggleFor(listing, 'b');
      // b's unfold also reads the visible unfolded a, whose rows are not loaded yet.
      await waitFor(() => held.length === 3);
      const rowA = nodeOf(listing, 'a')!;
      const rowB = nodeOf(listing, 'b')!;
      expect(toggleOf(rowA)!.classList.contains(BUSY)).toBe(true);
      expect(toggleOf(rowB)!.classList.contains(BUSY)).toBe(true);
      expect(toggleOf(rowA)!.classList.contains(EXPANDED)).toBe(false);
      expect(toggleOf(rowB)!.classList.contains(EXPANDED)).toBe(false);
      expect(textOf(rowA)!.getAttribute('aria-busy')).toBe('true');
      expect(textOf(rowB)!.getAttribute('aria-busy')).toBe('true');
      expect(textOf(rowA)!.getAttribute('aria-expanded')).toBe('false');
      expect(textOf(rowB)!.getAttribute('aria-expanded')).toBe('false');
      expect(pendingRevealsOf(listing)).toEqual(new Set(['a', 'b']));
      expect(animations).toEqual([]);

      release(first);
      if (first === 'a') {
        await waitFor(() => nodeOf(listing, 'a/x.txt') !== undefined);
        const aRow = nodeOf(listing, 'a')!;
        const bRow = nodeOf(listing, 'b')!;
        expect(toggleOf(aRow)!.classList.contains(EXPANDED)).toBe(true);
        expect(toggleOf(aRow)!.classList.contains(BUSY)).toBe(false);
        expect(textOf(aRow)!.getAttribute('aria-expanded')).toBe('true');
        expect(textOf(aRow)!.hasAttribute('aria-busy')).toBe(false);
        expect(toggleOf(bRow)!.classList.contains(BUSY)).toBe(true);
        expect(toggleOf(bRow)!.classList.contains(EXPANDED)).toBe(false);
        expect(textOf(bRow)!.getAttribute('aria-busy')).toBe('true');
        expect(textOf(bRow)!.getAttribute('aria-expanded')).toBe('false');
        expect(pendingRevealsOf(listing)).toEqual(new Set(['b']));
        expect(animations.map(animation => animation.node)).toEqual(
          ['a/x.txt', 'a/y.txt'].map(path => nodeOf(listing, path)!)
        );
        expect(animations.map(animation => animation.options.duration)).toEqual(
          [160, 160]
        );
        expectMeasuredBeforeWrites(2);

        log.length = 0;
        release('b');
        await waitFor(() => nodeOf(listing, 'b/z.txt') !== undefined);
        const bAfter = nodeOf(listing, 'b')!;
        expect(toggleOf(bAfter)!.classList.contains(EXPANDED)).toBe(true);
        expect(toggleOf(bAfter)!.classList.contains(BUSY)).toBe(false);
        expect(textOf(bAfter)!.getAttribute('aria-expanded')).toBe('true');
        expect(textOf(bAfter)!.hasAttribute('aria-busy')).toBe(false);
        expect(pendingRevealsOf(listing).size).toBe(0);
        expect(animations.map(animation => animation.node)).toEqual([
          ...['a/x.txt', 'a/y.txt'].map(path => nodeOf(listing, path)!),
          nodeOf(listing, 'b/z.txt')!
        ]);
        expect(animations.map(animation => animation.options.duration)).toEqual(
          [160, 160, 160]
        );
        expectMeasuredBeforeWrites(1);
      } else {
        await drain(3);
        expect(nodeOf(listing, 'a/x.txt')).toBeUndefined();
        expect(nodeOf(listing, 'b/z.txt')).toBeUndefined();
        const stillA = nodeOf(listing, 'a')!;
        const stillB = nodeOf(listing, 'b')!;
        expect(toggleOf(stillA)!.classList.contains(BUSY)).toBe(true);
        expect(toggleOf(stillB)!.classList.contains(BUSY)).toBe(true);
        expect(toggleOf(stillA)!.classList.contains(EXPANDED)).toBe(false);
        expect(toggleOf(stillB)!.classList.contains(EXPANDED)).toBe(false);
        expect(textOf(stillA)!.getAttribute('aria-busy')).toBe('true');
        expect(textOf(stillB)!.getAttribute('aria-busy')).toBe('true');
        expect(textOf(stillA)!.getAttribute('aria-expanded')).toBe('false');
        expect(textOf(stillB)!.getAttribute('aria-expanded')).toBe('false');
        expect(pendingRevealsOf(listing)).toEqual(new Set(['a', 'b']));
        expect(animations).toEqual([]);

        release('a');
        await waitFor(
          () =>
            nodeOf(listing, 'a/x.txt') !== undefined &&
            nodeOf(listing, 'b/z.txt') !== undefined
        );
        const bothA = nodeOf(listing, 'a')!;
        const bothB = nodeOf(listing, 'b')!;
        expect(toggleOf(bothA)!.classList.contains(EXPANDED)).toBe(true);
        expect(toggleOf(bothB)!.classList.contains(EXPANDED)).toBe(true);
        expect(toggleOf(bothA)!.classList.contains(BUSY)).toBe(false);
        expect(toggleOf(bothB)!.classList.contains(BUSY)).toBe(false);
        expect(textOf(bothA)!.getAttribute('aria-expanded')).toBe('true');
        expect(textOf(bothB)!.getAttribute('aria-expanded')).toBe('true');
        expect(textOf(bothA)!.hasAttribute('aria-busy')).toBe(false);
        expect(textOf(bothB)!.hasAttribute('aria-busy')).toBe(false);
        expect(pendingRevealsOf(listing).size).toBe(0);
        expect(animations.map(animation => animation.node)).toEqual(
          ['a/x.txt', 'a/y.txt', 'b/z.txt'].map(path => nodeOf(listing, path)!)
        );
        expect(animations.map(animation => animation.options.duration)).toEqual(
          [160, 160, 160]
        );
        expectMeasuredBeforeWrites(3);
      }
    });
  }
});
