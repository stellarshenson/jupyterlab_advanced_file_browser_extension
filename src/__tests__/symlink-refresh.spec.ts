import { DocumentManager } from '@jupyterlab/docmanager';
import { DocumentRegistry } from '@jupyterlab/docregistry';
import { DocumentWidgetOpenerMock } from '@jupyterlab/docregistry/lib/testutils';
import type { DirListing } from '@jupyterlab/filebrowser';
import { ServiceManagerMock } from '@jupyterlab/services/lib/testutils';
import { nullTranslator } from '@jupyterlab/translation';
import { Widget } from '@lumino/widgets';

import { TreeDirListing } from '../listing';
import { TreeFileBrowserModel } from '../model';
import { requestAPI } from '../request';

jest.mock('../request', () => ({ requestAPI: jest.fn() }));

const requestMock = requestAPI as jest.Mock;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const ascending: DirListing.ISortState = {
  key: 'name',
  direction: 'ascending'
};
const descending: DirListing.ISortState = {
  key: 'name',
  direction: 'descending'
};

/** The title of the row at `path` in the listing. */
function titleOf(listing: TreeDirListing, path: string): string {
  const rows = Array.from(listing.sortedItems());
  const nodes = (listing as unknown as { _items: HTMLElement[] })._items;
  const index = rows.findIndex(item => item.path === path);
  return index < 0 ? '' : (nodes[index]?.title ?? '');
}

const symlinkLines = (title: string) =>
  title.split('\n').filter(line => line.startsWith('Symlink to: '));

/** A service manager with folders a and b, each holding link.txt, and a top-level link.txt. */
async function setup(unfolding: boolean) {
  const services = new ServiceManagerMock();
  await services.contents.save('a', { type: 'directory' });
  await services.contents.save('a/link.txt', { type: 'file' });
  await services.contents.save('a/other.txt', { type: 'file' });
  await services.contents.save('b', { type: 'directory' });
  await services.contents.save('b/link.txt', { type: 'file' });
  await services.contents.save('b/other.txt', { type: 'file' });
  await services.contents.save('link.txt', { type: 'file' });
  const manager = new DocumentManager({
    registry: new DocumentRegistry(),
    opener: new DocumentWidgetOpenerMock(),
    manager: services as unknown as DocumentManager.IOptions['manager']
  });
  requestMock.mockReset().mockResolvedValue({ symlinks: {} });
  const model = new TreeFileBrowserModel({
    manager,
    unfolding,
    auto: false,
    refreshStandby: 'never'
  });
  const listing = new TreeDirListing({ model, translator: nullTranslator });
  Widget.attach(listing, document.body);
  await model.cd('/');
  const cleanups = () => {
    listing.dispose();
    model.dispose();
  };
  return { model, listing, cleanups };
}

/** Hold each symlinks request until its resolver is called. */
function holdRequests() {
  const resolvers: ((answer: unknown) => void)[] = [];
  requestMock.mockImplementation(
    () =>
      new Promise(resolve => {
        resolvers.push(resolve);
      })
  );
  return resolvers;
}

const waitFor = async (condition: () => boolean) => {
  for (let turn = 0; turn < 50 && !condition(); turn++) {
    await tick();
  }
  expect(condition()).toBe(true);
};

const drain = async (turns = 3) => {
  for (let turn = 0; turn < turns; turn++) {
    await tick();
  }
};

const selectionOf = (listing: TreeDirListing) =>
  (listing as unknown as { selection: Record<string, boolean> }).selection;

const update = (listing: TreeDirListing) =>
  (
    listing as unknown as { onUpdateRequest(msg: unknown): void }
  ).onUpdateRequest({});

/** Hold each contents read until its release function is called. */
function holdContents(model: TreeFileBrowserModel) {
  const contents = model.manager.services.contents;
  const original = contents.get;
  const calls: string[] = [];
  const held: (() => void)[] = [];
  contents.get = ((path: string, options?: Parameters<typeof original>[1]) => {
    calls.push(path);
    const answered = original.call(contents, path, options);
    return new Promise(resolve => held.push(() => resolve(answered)));
  }) as typeof original;
  return {
    calls,
    held,
    restore: () => {
      contents.get = original;
    }
  };
}

describe('TreeFileBrowserModel symlink readiness', () => {
  it('ACC-TIPS-213-SYMLINK-LOCATION holds emissions on unfolding-on navigation until the symlinks answer', async () => {
    const { model, listing, cleanups } = await setup(true);
    const emissions: (string | undefined)[] = [];
    model.refreshed.connect(() =>
      emissions.push(model.symlinkTarget('a/link.txt'))
    );
    const resolvers = holdRequests();

    const navigating = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    await tick();
    await tick();
    expect(emissions).toEqual([]);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'a',
      'b',
      'link.txt'
    ]);

    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await navigating;
    await tick();
    expect(emissions).toEqual(['/target/a-link.txt']);
    expect(symlinkLines(titleOf(listing, 'a/link.txt'))).toEqual([
      'Symlink to: /target/a-link.txt'
    ]);
    expect(requestMock).toHaveBeenCalledTimes(2);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION holds emissions on unfolding-off refresh until the symlinks answer', async () => {
    const { model, listing, cleanups } = await setup(false);
    const emissions: (string | undefined)[] = [];
    model.refreshed.connect(() =>
      emissions.push(model.symlinkTarget('link.txt'))
    );
    const resolvers = holdRequests();

    const refreshing = model.refresh();
    await waitFor(() => resolvers.length === 1);
    await tick();
    await tick();
    expect(emissions).toEqual([]);

    resolvers[0]({ symlinks: { 'link.txt': '/target/link.txt' } });
    await refreshing;
    await tick();
    expect(emissions.length).toBeGreaterThan(0);
    expect(emissions).toEqual(emissions.map(() => '/target/link.txt'));
    expect(symlinkLines(titleOf(listing, 'link.txt'))).toEqual([
      'Symlink to: /target/link.txt'
    ]);
    expect(
      requestMock.mock.calls.filter(call => call[0] === 'symlinks')
    ).toHaveLength(2);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION publishes a new change event emission immediately and repaints the Symlink line after the symlinks answer', async () => {
    const { model, listing, cleanups } = await setup(false);
    const emissions: { path: string; target: string | undefined }[][] = [];
    model.refreshed.connect(() => {
      emissions.push(
        Array.from(listing.sortedItems(), item => ({
          path: item.path,
          target: model.symlinkTarget(item.path)
        }))
      );
    });
    const resolvers = holdRequests();

    const created = (
      await model.manager.services.contents.newUntitled({
        path: '',
        type: 'file'
      })
    ).path;
    await waitFor(() => resolvers.length >= 1);
    await drain();
    expect(emissions).toHaveLength(1);
    expect(emissions[0].some(row => row.path === created)).toBe(true);
    expect(
      emissions[0].find(row => row.path === created)?.target
    ).toBeUndefined();
    expect(Array.from(listing.sortedItems(), item => item.path)).toContain(
      created
    );
    expect(titleOf(listing, created)).toMatch(/^Name: /);
    expect(symlinkLines(titleOf(listing, created))).toEqual([]);

    const answer = { symlinks: { [created]: '/target/new.txt' } };
    requestMock.mockResolvedValue(answer);
    resolvers.splice(0).forEach(resolve => resolve(answer));
    await waitFor(
      () =>
        model.symlinkTarget(created) === '/target/new.txt' &&
        !model.symlinkPending
    );
    await drain();
    const targets = emissions.map(
      rows => rows.find(row => row.path === created)?.target
    );
    expect(targets[0]).toBeUndefined();
    expect(targets.length).toBeGreaterThan(1);
    expect(targets.slice(1).every(target => target === '/target/new.txt')).toBe(
      true
    );
    expect(symlinkLines(titleOf(listing, created))).toEqual([
      'Symlink to: /target/new.txt'
    ]);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION keeps the newest symlink map when two fetches overlap', async () => {
    const { model, listing, cleanups } = await setup(false);
    const emissions: (string | undefined)[] = [];
    model.refreshed.connect(() =>
      emissions.push(model.symlinkTarget('b/link.txt'))
    );
    const resolvers = holdRequests();

    const navigatingA = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    const navigatingB = model.cd('/b');
    await waitFor(() => resolvers.length === 2);
    expect(emissions).toEqual([]);

    resolvers[1]({ symlinks: { 'b/link.txt': '/target/b-link.txt' } });
    await navigatingB;
    await tick();
    expect(emissions).toEqual(['/target/b-link.txt']);
    expect(symlinkLines(titleOf(listing, 'b/link.txt'))).toEqual([
      'Symlink to: /target/b-link.txt'
    ]);

    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await navigatingA;
    await tick();
    expect(emissions).toEqual(['/target/b-link.txt']);
    expect(model.symlinkTarget('b/link.txt')).toBe('/target/b-link.txt');
    expect(model.symlinkTarget('a/link.txt')).toBeUndefined();
    expect(symlinkLines(titleOf(listing, 'b/link.txt'))).toEqual([
      'Symlink to: /target/b-link.txt'
    ]);
    cleanups();
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE an unfold whose symlink map is unchanged emits refreshed once', async () => {
    const { model, listing, cleanups } = await setup(true);
    const emissions: { pending: boolean; target: string | undefined }[] = [];
    model.refreshed.connect(() =>
      emissions.push({
        pending: model.symlinkPending,
        target: model.symlinkTarget('a/link.txt')
      })
    );
    const resolvers = holdRequests();

    const unfolding = model.toggle('a');
    await waitFor(() => resolvers.length === 1);
    await drain();
    expect(emissions).toEqual([]);

    resolvers[0]({ symlinks: {} });
    await unfolding;
    await drain();

    expect(emissions).toEqual([{ pending: false, target: undefined }]);
    update(listing);
    expect(symlinkLines(titleOf(listing, 'a/link.txt'))).toEqual([]);
    cleanups();
  });

  it('ACC-UNFOLD-215-TOGGLE-RESPONSE an unfold whose symlink map changes emits after the map is set and at onRunningChanged, with complete titles at the first', async () => {
    const { model, listing, cleanups } = await setup(true);
    const emissions: {
      pending: boolean;
      target: string | undefined;
      title: string;
    }[] = [];
    const order: string[] = [];
    const target = model as unknown as {
      onRunningChanged: (sender: unknown, models: unknown) => void;
    };
    const running = target.onRunningChanged.bind(model);
    target.onRunningChanged = (sender, models) => {
      order.push('onRunningChanged');
      running(sender, models);
    };
    model.refreshed.connect(() => {
      order.push('refreshed');
      update(listing);
      emissions.push({
        pending: model.symlinkPending,
        target: model.symlinkTarget('a/link.txt'),
        title: titleOf(listing, 'a/link.txt')
      });
    });
    const resolvers = holdRequests();

    const unfolding = model.toggle('a');
    await waitFor(() => resolvers.length === 1);
    await drain();
    expect(emissions).toEqual([]);

    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await unfolding;
    await drain();

    expect(order).toEqual(['refreshed', 'onRunningChanged', 'refreshed']);
    expect(emissions).toHaveLength(2);
    expect(emissions[0].pending).toBe(false);
    expect(emissions[0].target).toBe('/target/a-link.txt');
    expect(symlinkLines(emissions[0].title)).toEqual([
      'Symlink to: /target/a-link.txt'
    ]);
    expect(emissions[1].pending).toBe(false);
    expect(emissions[1].target).toBe('/target/a-link.txt');
    expect(symlinkLines(emissions[1].title)).toEqual([
      'Symlink to: /target/a-link.txt'
    ]);
    update(listing);
    expect(symlinkLines(titleOf(listing, 'a/link.txt'))).toEqual([
      'Symlink to: /target/a-link.txt'
    ]);
    cleanups();
  });
});

describe('TreeDirListing symlink readiness entry points', () => {
  it('ACC-TIPS-213-SYMLINK-LOCATION lists two back-to-back created rows while the symlink lookups are held and paints their Symlink lines after', async () => {
    const { model, listing, cleanups } = await setup(true);
    const resolvers = holdRequests();

    const first = await model.manager.services.contents.newUntitled({
      path: '',
      type: 'file'
    });
    await waitFor(() => resolvers.length >= 1);
    await drain();
    expect(model.symlinkPending).toBe(true);
    expect(Array.from(listing.sortedItems(), item => item.path)).toContain(
      first.path
    );

    const second = await model.manager.services.contents.newUntitled({
      path: '',
      type: 'file'
    });
    await waitFor(() => resolvers.length >= 2);
    await drain();
    update(listing);
    expect(model.symlinkPending).toBe(true);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual(
      expect.arrayContaining([first.path, second.path])
    );
    expect(Object.keys(selectionOf(listing))).toEqual([second.path]);
    expect(symlinkLines(titleOf(listing, first.path))).toEqual([]);
    expect(symlinkLines(titleOf(listing, second.path))).toEqual([]);

    const answer = {
      symlinks: {
        [first.path]: '/target/first.txt',
        [second.path]: '/target/second.txt'
      }
    };
    requestMock.mockResolvedValue(answer);
    resolvers.splice(0).forEach(resolve => resolve(answer));
    await waitFor(
      () =>
        model.symlinkTarget(first.path) === '/target/first.txt' &&
        model.symlinkTarget(second.path) === '/target/second.txt' &&
        !model.symlinkPending
    );
    await drain();
    update(listing);
    expect(symlinkLines(titleOf(listing, first.path))).toEqual([
      'Symlink to: /target/first.txt'
    ]);
    expect(symlinkLines(titleOf(listing, second.path))).toEqual([
      'Symlink to: /target/second.txt'
    ]);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION selects a created row at the answer without re-reading unfolded folders and repaints its Symlink line after', async () => {
    const { model, listing, cleanups } = await setup(true);
    await model.toggle('a');
    await model.toggle('b');
    const resolvers = holdRequests();
    const contents = holdContents(model);

    const created = await model.manager.services.contents.newUntitled({
      path: '',
      type: 'file'
    });
    await waitFor(() => resolvers.length === 1);
    await drain();
    expect(contents.calls).toEqual(['']);
    expect(selectionOf(listing)[created.path]).toBe(true);
    expect(symlinkLines(titleOf(listing, created.path))).toEqual([]);

    resolvers[0]({ symlinks: { [created.path]: '/target/created.txt' } });
    await waitFor(() => !!model.symlinkTarget(created.path));
    await drain();
    expect(contents.calls).toEqual(['']);
    update(listing);
    expect(symlinkLines(titleOf(listing, created.path))).toEqual([
      'Symlink to: /target/created.txt'
    ]);

    requestMock.mockResolvedValue({ symlinks: {} });
    contents.restore();
    contents.held.splice(0).forEach(release => release());
    await drain();
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION selects a renamed row at the answer without re-reading unfolded folders and repaints its Symlink line after', async () => {
    const { model, listing, cleanups } = await setup(true);
    await model.toggle('a');
    await model.toggle('b');
    const resolvers = holdRequests();
    const contents = holdContents(model);

    const renamed = await model.manager.services.contents.rename(
      'link.txt',
      'moved.txt'
    );
    await drain();
    expect(contents.calls).toEqual(['', 'a', 'b']);
    const select = (
      listing as unknown as {
        _selectItemByName(
          name: string,
          focus: boolean,
          force: boolean
        ): Promise<void>;
      }
    )._selectItemByName('moved.txt', true, true);
    await select;
    await drain();
    expect(contents.calls).toEqual(['', 'a', 'b']);
    expect(selectionOf(listing)[renamed.path]).toBe(true);
    expect(symlinkLines(titleOf(listing, renamed.path))).toEqual([]);

    resolvers[0]({ symlinks: { [renamed.path]: '/target/moved.txt' } });
    await waitFor(() => !!model.symlinkTarget(renamed.path));
    await drain();
    expect(contents.calls).toEqual(['', 'a', 'b']);
    update(listing);
    expect(symlinkLines(titleOf(listing, renamed.path))).toEqual([
      'Symlink to: /target/moved.txt'
    ]);

    requestMock.mockResolvedValue({ symlinks: {} });
    contents.restore();
    contents.held.splice(0).forEach(release => release());
    await drain();
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION does not emit again when a change event lookup leaves the targets unchanged', async () => {
    const { model, listing, cleanups } = await setup(true);
    await model.toggle('a');
    let refreshed = 0;
    model.refreshed.connect(() => refreshed++);
    const resolvers = holdRequests();

    const renamed = await model.manager.services.contents.rename(
      'a/other.txt',
      'a/moved.txt'
    );
    await drain();
    expect(model.symlinkPending).toBe(true);
    expect(refreshed).toBe(1);
    expect(Array.from(listing.sortedItems(), item => item.path)).toContain(
      renamed.path
    );
    expect(symlinkLines(titleOf(listing, renamed.path))).toEqual([]);

    resolvers[0]({ symlinks: {} });
    await waitFor(() => resolvers.length >= 2);
    await drain();
    expect(model.symlinkPending).toBe(true);
    expect(refreshed).toBe(1);
    expect(Array.from(listing.sortedItems(), item => item.path)).toContain(
      renamed.path
    );
    expect(symlinkLines(titleOf(listing, renamed.path))).toEqual([]);

    requestMock.mockResolvedValue({ symlinks: {} });
    resolvers.splice(0).forEach(resolve => resolve({ symlinks: {} }));
    await waitFor(() => !model.symlinkPending);
    await drain();
    expect(symlinkLines(titleOf(listing, renamed.path))).toEqual([]);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION selects an activated row after the symlink gate without re-reading unfolded folders', async () => {
    const { model, listing, cleanups } = await setup(true);
    await model.toggle('a');
    await model.toggle('b');
    const resolvers = holdRequests();
    await model.manager.services.contents.save('new.txt', { type: 'file' });
    await waitFor(() => resolvers.length === 1);
    await drain();
    expect(Array.from(model.items(), item => item.path)).toContain('new.txt');
    expect(Array.from(listing.sortedItems(), item => item.path)).not.toContain(
      'new.txt'
    );
    const contents = holdContents(model);

    (
      model.manager.activateRequested as unknown as {
        emit(args: string): void;
      }
    ).emit('new.txt');
    await drain();
    expect(contents.calls).toEqual([]);
    expect(selectionOf(listing)['new.txt']).toBeUndefined();

    resolvers[0]({ symlinks: { 'new.txt': '/target/new.txt' } });
    await waitFor(() => !!selectionOf(listing)['new.txt']);
    await drain();
    expect(contents.calls).toEqual([]);
    update(listing);
    expect(symlinkLines(titleOf(listing, 'new.txt'))).toEqual([
      'Symlink to: /target/new.txt'
    ]);

    requestMock.mockResolvedValue({ symlinks: {} });
    contents.restore();
    await drain();
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION defers a user sort until the symlinks answer and paints the Symlink line', async () => {
    const { model, listing, cleanups } = await setup(true);
    const resolvers = holdRequests();
    const navigating = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    await drain();
    expect(model.symlinkPending).toBe(true);
    expect(Array.from(listing.sortedItems(), item => item.path)).not.toContain(
      'a/link.txt'
    );

    listing.sort(descending);
    update(listing);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'a',
      'b',
      'link.txt'
    ]);
    expect(titleOf(listing, 'a/link.txt')).toBe('');

    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await navigating;
    await drain();
    update(listing);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'a/other.txt',
      'a/link.txt'
    ]);
    expect(symlinkLines(titleOf(listing, 'a/link.txt'))).toEqual([
      'Symlink to: /target/a-link.txt'
    ]);
    expect(listing.sortState).toEqual(descending);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION sorts a change-event row immediately while an earlier symlink lookup is held', async () => {
    const { model, listing, cleanups } = await setup(false);
    listing.sort(descending);
    expect(listing.sortState).toEqual(descending);
    const emittedInRefreshed: boolean[] = [];
    model.refreshed.connect(() =>
      emittedInRefreshed.push(model.inRefreshedEmit)
    );
    const resolvers = holdRequests();

    const refreshing = model.refresh();
    await waitFor(() => resolvers.length === 1);
    await drain();
    expect(model.symlinkPending).toBe(true);

    const created = await model.manager.services.contents.newUntitled({
      path: '',
      type: 'file'
    });
    await waitFor(() => resolvers.length >= 2);
    await drain();
    expect(model.symlinkPending).toBe(true);
    expect(Array.from(listing.sortedItems(), item => item.path)).toContain(
      created.path
    );
    expect(symlinkLines(titleOf(listing, created.path))).toEqual([]);
    expect(listing.sortState).toEqual(descending);

    const answer = { symlinks: { [created.path]: '/target/new.txt' } };
    requestMock.mockResolvedValue(answer);
    resolvers.splice(0).forEach(resolve => resolve(answer));
    await waitFor(
      () =>
        model.symlinkTarget(created.path) === '/target/new.txt' &&
        !model.symlinkPending
    );
    await drain();
    update(listing);
    expect(symlinkLines(titleOf(listing, created.path))).toEqual([
      'Symlink to: /target/new.txt'
    ]);
    const shown = Array.from(listing.sortedItems(), item => item.path);
    expect(
      shown.filter(path => path === created.path || path === 'link.txt')
    ).toEqual([created.path, 'link.txt']);
    expect(listing.sortState).toEqual(descending);
    expect(emittedInRefreshed.length).toBeGreaterThan(0);
    expect(emittedInRefreshed.every(Boolean)).toBe(true);
    expect(model.inRefreshedEmit).toBe(false);
    await refreshing;
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION defers a setting-driven sort until the symlinks answer', async () => {
    const { model, listing, cleanups } = await setup(true);
    const resolvers = holdRequests();
    const navigating = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    await drain();

    listing.itemOrder = items => [...items].reverse();
    update(listing);
    expect(Array.from(listing.sortedItems(), item => item.path)).not.toContain(
      'a/link.txt'
    );

    resolvers[0]({
      symlinks: {
        'a/link.txt': '/target/a-link.txt',
        'a/other.txt': '/target/a-other.txt'
      }
    });
    await navigating;
    await drain();
    update(listing);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'a/other.txt',
      'a/link.txt'
    ]);
    expect(symlinkLines(titleOf(listing, 'a/link.txt'))).toEqual([
      'Symlink to: /target/a-link.txt'
    ]);
    expect(listing.sortState).toEqual(ascending);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION keeps a pending user sort over an itemOrder change during the pending window', async () => {
    const { model, listing, cleanups } = await setup(true);
    const resolvers = holdRequests();
    const navigating = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    await drain();
    expect(model.symlinkPending).toBe(true);

    listing.sort(descending);
    listing.itemOrder = items => [...items].reverse();

    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await navigating;
    await drain();
    update(listing);
    expect(listing.sortState).toEqual(descending);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'a/link.txt',
      'a/other.txt'
    ]);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION keeps a pending user sort when setSortFileNamesNaturally changes during the pending window', async () => {
    const { model, listing, cleanups } = await setup(true);
    await model.manager.services.contents.save('a/2.txt', { type: 'file' });
    await model.manager.services.contents.save('a/10.txt', { type: 'file' });
    const resolvers = holdRequests();
    const navigating = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    await drain();
    expect(model.symlinkPending).toBe(true);

    listing.sort(descending);
    listing.setSortFileNamesNaturally(false);

    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await navigating;
    await drain();
    update(listing);
    expect(listing.sortState).toEqual(descending);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'a/other.txt',
      'a/link.txt',
      'a/2.txt',
      'a/10.txt'
    ]);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION keeps a pending user sort when setNotebooksFirstSorting changes during the pending window', async () => {
    const { model, listing, cleanups } = await setup(true);
    await model.manager.services.contents.save('a/note.ipynb', {
      type: 'notebook'
    });
    const resolvers = holdRequests();
    const navigating = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    await drain();
    expect(model.symlinkPending).toBe(true);

    listing.sort(descending);
    listing.setNotebooksFirstSorting(true);

    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await navigating;
    await drain();
    update(listing);
    expect(listing.sortState).toEqual(descending);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'a/note.ipynb',
      'a/other.txt',
      'a/link.txt'
    ]);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION sorts a change-event emission with a pending descending user sort and keeps it', async () => {
    const { model, listing, cleanups } = await setup(false);
    const resolvers = holdRequests();
    const refreshing = model.refresh();
    await waitFor(() => resolvers.length === 1);
    await drain();
    expect(model.symlinkPending).toBe(true);

    listing.sort(descending);
    const created = await model.manager.services.contents.newUntitled({
      path: '',
      type: 'file'
    });
    await waitFor(() => resolvers.length >= 2);
    await drain();
    update(listing);
    expect(listing.sortState).toEqual(descending);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'b',
      'a',
      created.path,
      'link.txt'
    ]);
    expect(symlinkLines(titleOf(listing, created.path))).toEqual([]);

    const answer = { symlinks: { [created.path]: '/target/new.txt' } };
    requestMock.mockResolvedValue(answer);
    resolvers.splice(0).forEach(resolve => resolve(answer));
    await waitFor(
      () =>
        model.symlinkTarget(created.path) === '/target/new.txt' &&
        !model.symlinkPending
    );
    await drain();
    update(listing);
    expect(symlinkLines(titleOf(listing, created.path))).toEqual([
      'Symlink to: /target/new.txt'
    ]);
    expect(listing.sortState).toEqual(descending);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'b',
      'a',
      created.path,
      'link.txt'
    ]);
    await refreshing;
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION applies the latest sort requested across overlapping symlink fetches', async () => {
    const { model, listing, cleanups } = await setup(true);
    const resolvers = holdRequests();
    const navigatingA = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    listing.sort(ascending);
    const navigatingB = model.cd('/b');
    await waitFor(() => resolvers.length === 2);
    listing.sort(descending);

    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await navigatingA;
    await drain();
    expect(model.symlinkPending).toBe(true);
    expect(Array.from(listing.sortedItems(), item => item.path)).not.toContain(
      'b/link.txt'
    );

    resolvers[1]({ symlinks: { 'b/link.txt': '/target/b-link.txt' } });
    await navigatingB;
    await drain();
    update(listing);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'b/other.txt',
      'b/link.txt'
    ]);
    expect(symlinkLines(titleOf(listing, 'b/link.txt'))).toEqual([
      'Symlink to: /target/b-link.txt'
    ]);
    expect(listing.sortState).toEqual(descending);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION keeps a sort requested after the gate opens over the pending flush', async () => {
    const { model, listing, cleanups } = await setup(true);
    const resolvers = holdRequests();
    const navigating = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    listing.sort(descending);

    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await Promise.resolve();
    expect(model.symlinkPending).toBe(false);
    listing.sort(ascending);
    await navigating;
    await drain();
    update(listing);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'a/link.txt',
      'a/other.txt'
    ]);
    expect(symlinkLines(titleOf(listing, 'a/link.txt'))).toEqual([
      'Symlink to: /target/a-link.txt'
    ]);
    expect(listing.sortState).toEqual(ascending);
    cleanups();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION stops waiting when the listing is disposed during a pending sort', async () => {
    const { model, listing } = await setup(true);
    const resolvers = holdRequests();
    const navigating = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    listing.sort(descending);
    const refreshed = jest.fn();
    model.refreshed.connect(refreshed);
    const updateSpy = jest.spyOn(listing, 'update');

    listing.dispose();
    model.dispose();
    refreshed.mockClear();
    updateSpy.mockClear();
    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await navigating.catch(() => undefined);
    await drain();
    expect(listing.isDisposed).toBe(true);
    expect(model.isDisposed).toBe(true);
    expect(refreshed).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(Array.from(listing.sortedItems())).toEqual([]);
    expect(listing.sortState).toEqual(ascending);
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION stops waiting when the model is disposed during a pending sort', async () => {
    const { model, listing } = await setup(true);
    const resolvers = holdRequests();
    const navigating = model.cd('/a');
    await waitFor(() => resolvers.length === 1);
    listing.sort(descending);
    const updateSpy = jest.spyOn(listing, 'update');

    model.dispose();
    updateSpy.mockClear();
    resolvers[0]({ symlinks: { 'a/link.txt': '/target/a-link.txt' } });
    await navigating.catch(() => undefined);
    await drain();
    expect(model.symlinkPending).toBe(true);
    expect(listing.sortState).toEqual(ascending);
    expect(Array.from(listing.sortedItems(), item => item.path)).not.toContain(
      'a/link.txt'
    );
    expect(updateSpy).not.toHaveBeenCalled();
    listing.dispose();
  });

  it('ACC-TIPS-213-SYMLINK-LOCATION applies a deferred sort when the symlinks request fails', async () => {
    const { model, listing, cleanups } = await setup(true);
    let fail!: (error: Error) => void;
    requestMock.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        })
    );
    const navigating = model.cd('/a');
    await waitFor(() => fail !== undefined);
    expect(model.symlinkPending).toBe(true);
    listing.sort(descending);
    fail(new Error('symlinks failed'));
    await navigating;
    await drain();
    update(listing);
    expect(model.symlinkPending).toBe(false);
    expect(Array.from(listing.sortedItems(), item => item.path)).toEqual([
      'a/other.txt',
      'a/link.txt'
    ]);
    expect(symlinkLines(titleOf(listing, 'a/link.txt'))).toEqual([]);
    expect(listing.sortState).toEqual(descending);
    cleanups();
  });
});
