import { nullTranslator } from '@jupyterlab/translation';
import { Signal } from '@lumino/signaling';

import { symlinkTooltip, TreeDirListing } from '../listing';

const trans = nullTranslator.load('jupyterlab');
const stock =
  'Name: link.txt\nSize: 1.0 B\nPath: /tmp\nModified: 2026-01-01\nWritable: true';

describe('symlinkTooltip', () => {
  it('ACC-TIPS-213-SYMLINK-LOCATION appends the target line for a symlink row', () => {
    expect(symlinkTooltip(stock, '/tmp/b.txt', undefined, trans)).toEqual({
      title: `${stock}\nSymlink to: /tmp/b.txt`,
      line: 'Symlink to: /tmp/b.txt'
    });
  });

  it('leaves a row that is not a symlink byte for byte unchanged', () => {
    expect(symlinkTooltip(stock, undefined, undefined, trans)).toEqual({
      title: stock,
      line: undefined
    });
  });

  it('replaces the line on a re-render instead of doubling it', () => {
    const first = symlinkTooltip(stock, '/tmp/b.txt', undefined, trans);
    expect(
      symlinkTooltip(first.title, '/tmp/b.txt', first.line, trans)
    ).toEqual(first);
    expect(
      symlinkTooltip(first.title, '/tmp/other.txt', first.line, trans)
    ).toEqual({
      title: `${stock}\nSymlink to: /tmp/other.txt`,
      line: 'Symlink to: /tmp/other.txt'
    });
  });

  it('drops the line when a row stops being a symlink', () => {
    const first = symlinkTooltip(stock, '/tmp/b.txt', undefined, trans);
    expect(symlinkTooltip(first.title, undefined, first.line, trans)).toEqual({
      title: stock,
      line: undefined
    });
  });
});

describe('TreeDirListing symlink tooltip with a running kernel', () => {
  it('ACC-TIPS-213-SYMLINK-LOCATION keeps one Kernel line and one Symlink line across re-renders and node reuse', () => {
    const sessions: { path: string; kernel: { name: string } }[] = [];
    const targets = new Map<string, string>();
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
      symlinkTarget: (path: string) => targets.get(path)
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
    const row = (name: string): any => ({
      name,
      path: name,
      type: 'file',
      size: 10,
      writable: true,
      created: '2026-01-01T00:00:00Z',
      last_modified: '2026-01-01T00:00:00Z',
      mimetype: 'text/plain',
      format: 'text',
      content: null
    });
    const render = (item: any): string[] => {
      // The stock update request renders the rows the listing holds.
      listing._sortedItems = [item];
      listing.updateNodes([item], [node]);
      return node.title.split('\n');
    };
    const lines = (title: string[], prefix: string) =>
      title.filter(line => line.startsWith(prefix));

    sessions.push({ path: 'link.txt', kernel: { name: 'python3' } });
    targets.set('link.txt', '/tmp/b.txt');
    for (let renderCount = 0; renderCount < 3; renderCount++) {
      const title = render(row('link.txt'));
      expect(lines(title, 'Kernel:')).toEqual(['Kernel: python3']);
      expect(lines(title, 'Symlink to:')).toEqual(['Symlink to: /tmp/b.txt']);
    }

    // The running row's node is reused for a row with no session; a session then starts on it.
    sessions.length = 0;
    targets.set('other.txt', '/tmp/c.txt');
    const other = row('other.txt');
    const reused = render(other);
    expect(lines(reused, 'Kernel:')).toEqual([]);
    expect(lines(reused, 'Symlink to:')).toEqual(['Symlink to: /tmp/c.txt']);

    sessions.push({ path: 'other.txt', kernel: { name: 'python3' } });
    for (let renderCount = 0; renderCount < 2; renderCount++) {
      const title = render(other);
      expect(lines(title, 'Kernel:')).toEqual(['Kernel: python3']);
      expect(lines(title, 'Symlink to:')).toEqual(['Symlink to: /tmp/c.txt']);
    }
    listing.dispose();
    node.remove();
  });
});
