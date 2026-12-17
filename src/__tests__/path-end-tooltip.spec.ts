import { PathExt } from '@jupyterlab/coreutils';
import { nullTranslator } from '@jupyterlab/translation';
import { Signal } from '@lumino/signaling';

import { pathEndTooltip, symlinkTooltip, TreeDirListing } from '../listing';

const trans = nullTranslator.load('jupyterlab');
const deepPath = `/tmp/${'d'.repeat(60)}/deep-file.txt`;
const deepDir = PathExt.dirname(deepPath);
const deepEnd = `...${deepPath.slice(-50)}`;
const deepStock = `Name: deep-file.txt\nSize: 1.0 B\nPath: ${deepDir.slice(0, 50)}...\nModified: 2026-01-01\nWritable: true`;
const stock =
  'Name: b.txt\nSize: 1.0 B\nPath: /tmp\nModified: 2026-01-01\nWritable: true';

describe('pathEndTooltip', () => {
  it('ACC-TIPS-214-PATH-END leaves the title unchanged when the containing directory is not cut', () => {
    expect(pathEndTooltip(stock, '/tmp/b.txt', trans)).toBe(stock);
  });

  it('replaces the cut Path line with the end of the row path', () => {
    expect(pathEndTooltip(deepStock, deepPath, trans)).toBe(
      `Name: deep-file.txt\nSize: 1.0 B\nPath: ${deepEnd}\nModified: 2026-01-01\nWritable: true`
    );
  });

  it('uses the stock leading-newline msgid for the replaced Path line', () => {
    const stub = {
      __: (msgid: string, ...args: any[]) =>
        msgid === '\nPath: %1'
          ? `\nŚcieżka: ${args.join(', ')}`
          : `UNEXPECTED ${msgid}`
    };
    const title = `Name: deep-file.txt${stub.__(
      '\nPath: %1',
      deepDir.slice(0, 50)
    )}...\nModified: 2026-01-01\nWritable: true`;
    expect(pathEndTooltip(title, deepPath, stub as any)).toBe(
      `Name: deep-file.txt\nŚcieżka: ${deepEnd}\nModified: 2026-01-01\nWritable: true`
    );
  });

  it('leaves a row with no Path line unchanged', () => {
    const noPath =
      'Name: deep-file.txt\nSize: 1.0 B\nModified: 2026-01-01\nWritable: true';
    expect(pathEndTooltip(noPath, deepPath, trans)).toBe(noPath);
  });

  it('keeps the end of a cut path and the symlink line together', () => {
    const result = symlinkTooltip(
      pathEndTooltip(deepStock, deepPath, trans),
      '/tmp/target.txt',
      undefined,
      trans
    );
    expect(result.title).toBe(
      `Name: deep-file.txt\nSize: 1.0 B\nPath: ${deepEnd}\nModified: 2026-01-01\nWritable: true\nSymlink to: /tmp/target.txt`
    );
    expect(result.line).toBe('Symlink to: /tmp/target.txt');
  });
});

describe('TreeDirListing path end with a running kernel', () => {
  it('ACC-TIPS-214-PATH-END keeps one Kernel line and one Path line across three renders of a cut path', () => {
    const sessions = [{ path: deepPath, kernel: { name: 'python3' } }];
    const manager = {
      activateRequested: new Signal<any, any>({}),
      registry: {
        getFileTypeForModel: () => ({
          icon: '',
          iconClass: '',
          name: 'text',
          contentType: 'file'
        })
      }
    };
    const model = {
      manager,
      path: '',
      unfolding: false,
      fileChanged: new Signal<any, any>({}),
      refreshed: new Signal<any, any>({}),
      pathChanged: new Signal<any, any>({}),
      sessions: () => sessions,
      items: () => [],
      symlinkTarget: () => undefined
    };
    const listing: any = new TreeDirListing({
      model,
      translator: nullTranslator
    } as any);
    const node = (listing.renderer as any).createItemNode(new Set(), {
      name: null,
      file_size: null,
      is_selected: null,
      last_modified: null,
      date_created: null
    });
    document.body.appendChild(node);
    const item = {
      name: 'deep-file.txt',
      path: deepPath,
      type: 'file',
      size: 10,
      writable: true,
      created: '2026-01-01T00:00:00Z',
      last_modified: '2026-01-01T00:00:00Z',
      mimetype: 'text/plain',
      format: 'text',
      content: null
    };
    for (let renderCount = 0; renderCount < 3; renderCount++) {
      listing._sortedItems = [item];
      listing.updateNodes([item], [node]);
      const title = node.title.split('\n');
      expect(
        title.filter((line: string) => line.startsWith('Kernel:'))
      ).toEqual(['Kernel: python3']);
      expect(title.filter((line: string) => line.startsWith('Path:'))).toEqual([
        `Path: ${deepEnd}`
      ]);
    }
    listing.dispose();
    node.remove();
  });
});

/** A listing and one stock row node that successive renders reuse. */
function makeReuseListing() {
  const sessions: { path: string; kernel: { name: string } }[] = [];
  const manager = {
    activateRequested: new Signal<any, any>({}),
    registry: {
      getFileTypeForModel: () => ({
        icon: '',
        iconClass: '',
        name: 'text',
        contentType: 'file'
      })
    }
  };
  const model = {
    manager,
    path: '',
    unfolding: false,
    fileChanged: new Signal<any, any>({}),
    refreshed: new Signal<any, any>({}),
    pathChanged: new Signal<any, any>({}),
    sessions: () => sessions,
    items: () => [],
    symlinkTarget: () => undefined
  };
  const listing: any = new TreeDirListing({
    model,
    translator: nullTranslator
  } as any);
  const node = (listing.renderer as any).createItemNode(new Set(), {
    name: null,
    file_size: null,
    is_selected: null,
    last_modified: null,
    date_created: null
  });
  document.body.appendChild(node);
  return { listing, node, sessions };
}

const sameMetadataRow = (path: string) => ({
  name: 'same.txt',
  path,
  type: 'file',
  size: 10,
  writable: true,
  created: '2026-01-01T00:00:00Z',
  last_modified: '2026-01-01T00:00:00Z',
  mimetype: 'text/plain',
  format: 'text',
  content: null
});

const linesStarting = (title: string, prefix: string) =>
  title.split('\n').filter(line => line.startsWith(prefix));

const renderRow = (listing: any, node: HTMLElement, item: any): string => {
  listing._sortedItems = [item];
  listing.updateNodes([item], [node]);
  return node.title;
};

describe('TreeDirListing path end on node reuse', () => {
  it('ACC-TIPS-214-PATH-END renders the new long path end on a reused node with equal metadata', () => {
    const { listing, node } = makeReuseListing();
    const first = `/tmp/${'a'.repeat(60)}/same.txt`;
    const second = `/tmp/${'b'.repeat(60)}/same.txt`;
    const firstTitle = renderRow(listing, node, sameMetadataRow(first));
    expect(linesStarting(firstTitle, 'Path:')).toEqual([
      `Path: ...${first.slice(-50)}`
    ]);
    const secondTitle = renderRow(listing, node, sameMetadataRow(second));
    expect(linesStarting(secondTitle, 'Path:')).toEqual([
      `Path: ...${second.slice(-50)}`
    ]);
    listing.dispose();
    node.remove();
  });

  it('ACC-TIPS-214-PATH-END renders the new short path on a reused node with equal metadata', () => {
    const { listing, node } = makeReuseListing();
    const firstTitle = renderRow(
      listing,
      node,
      sameMetadataRow('/tmp/one/same.txt')
    );
    expect(linesStarting(firstTitle, 'Path:')).toEqual(['Path: tmp/one']);
    const secondTitle = renderRow(
      listing,
      node,
      sameMetadataRow('/tmp/two/same.txt')
    );
    expect(linesStarting(secondTitle, 'Path:')).toEqual(['Path: tmp/two']);
    listing.dispose();
    node.remove();
  });

  it('ACC-TIPS-214-PATH-END keeps one Kernel line and the new path end when a running node is reused', () => {
    const { listing, node, sessions } = makeReuseListing();
    const first = `/tmp/${'a'.repeat(60)}/same.txt`;
    const second = `/tmp/${'b'.repeat(60)}/same.txt`;
    sessions.push({ path: first, kernel: { name: 'python3' } });
    const firstTitle = renderRow(listing, node, sameMetadataRow(first));
    expect(linesStarting(firstTitle, 'Path:')).toEqual([
      `Path: ...${first.slice(-50)}`
    ]);
    expect(linesStarting(firstTitle, 'Kernel:')).toEqual(['Kernel: python3']);
    sessions.splice(0, sessions.length, {
      path: second,
      kernel: { name: 'python3' }
    });
    const secondTitle = renderRow(listing, node, sameMetadataRow(second));
    expect(linesStarting(secondTitle, 'Path:')).toEqual([
      `Path: ...${second.slice(-50)}`
    ]);
    expect(linesStarting(secondTitle, 'Kernel:')).toEqual(['Kernel: python3']);
    listing.dispose();
    node.remove();
  });
});
