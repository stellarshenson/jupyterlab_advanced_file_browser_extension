/**
 * The row tooltips of the file browser, category TIPS of docs/acc-crit.md.
 * JupyterLab's stock DirListing renderer writes each row's details into its native
 * `title` attribute; the tree rendering of this extension uses that same renderer.
 */
import { expect, IJupyterLabPageFixture, test } from '@jupyterlab/galata';
import { symlinkSync } from 'fs';

import {
  onDisk,
  rowLocator,
  seedTree,
  SERVER_TIMEOUT,
  setUnfolding,
  unfold,
  visibleRows
} from './helpers';

test.beforeEach(async ({ page, tmpPath }) => {
  await setUnfolding(page, true);
  await seedTree(page, tmpPath, ['a/', 'a/x.txt', 'b.txt']);
  await rowLocator(page, `${tmpPath}/a`);
});

/** The value of the first title line starting with `prefix`, or undefined. */
function lineValue(lines: string[], prefix: string): string | undefined {
  const line = lines.find(entry => entry.startsWith(prefix));
  return line === undefined ? undefined : line.slice(prefix.length);
}

/**
 * The value of the `Path: ` line for the row at `path`: the containing directory,
 * or when it is longer than 50 characters, `...` and the last 50 characters of
 * the row path.
 */
function expectedPath(dir: string, path: string): string {
  return dir.length > 50 ? `...${path.slice(-50)}` : dir;
}

/**
 * The value of the `Symlink to: ` line for `target`: the target path, or when its
 * containing directory is longer than 50 characters, `...` and its last 50 characters.
 */
function expectedTarget(target: string): string {
  return expectedPath(target.slice(0, target.lastIndexOf('/')), target);
}

/**
 * Hover the row `path` and return the lines of its title attribute, waiting until the
 * render has written a title of more than one line.
 */
async function expectHoveredTitleLines(
  page: IJupyterLabPageFixture,
  path: string
): Promise<string[]> {
  const row = await rowLocator(page, path);
  await row.hover();
  const title = async () => (await row.getAttribute('title')) ?? '';
  await expect
    .poll(async () => (await title()).split('\n').length, {
      message: `the title of ${path}`,
      timeout: SERVER_TIMEOUT
    })
    .toBeGreaterThan(1);
  return (await title()).split('\n');
}

test('ACC-TIPS-159-DETAILS every row tooltip shows name, path, modified time and file size', async ({
  page,
  tmpPath
}) => {
  /** Hover the row `path` and assert the lines of its tooltip. */
  const check = async (path: string, dir: string, file: boolean) => {
    const name = (await visibleRows(page)).find(row => row.path === path)?.name;
    expect(name, `the name of ${path}`).toBeTruthy();
    const lines = await expectHoveredTitleLines(page, path);
    expect(lineValue(lines, 'Name: '), `the name line of ${path}`).toBe(name);
    expect(lineValue(lines, 'Path: '), `the path line of ${path}`).toBe(
      expectedPath(dir, path)
    );
    expect(
      lineValue(lines, 'Modified: '),
      `the modified line of ${path}`
    ).toBeTruthy();
    if (file) {
      expect(
        lineValue(lines, 'Size: '),
        `the size line of ${path}`
      ).toBeTruthy();
    }
  };

  await check(`${tmpPath}/b.txt`, tmpPath, true);
  await check(`${tmpPath}/a`, tmpPath, false);
  await unfold(page, `${tmpPath}/a`);
  await check(`${tmpPath}/a/x.txt`, `${tmpPath}/a`, true);
});

test('ACC-TIPS-214-PATH-END tail path', async ({ page, tmpPath }) => {
  // The title stays short on purpose: Galata names the test folder after it, and
  // b.txt's containing directory must stay within the 50-character stock cut.
  const deepFolder = `${tmpPath}/deep/inside`;
  const deepPath = `${deepFolder}/deep-file.txt`;
  await seedTree(page, tmpPath, [
    'deep/',
    'deep/inside/',
    'deep/inside/deep-file.txt'
  ]);
  await unfold(page, deepFolder);

  const lines = await expectHoveredTitleLines(page, deepPath);
  const dir = deepPath.slice(0, deepPath.lastIndexOf('/'));
  const pathLine = lineValue(lines, 'Path: ');
  expect(dir.length).toBeGreaterThan(50);
  expect(pathLine, `the path line of ${deepPath}`).toBe(
    `...${deepPath.slice(-50)}`
  );
  expect(pathLine?.endsWith('deep-file.txt')).toBe(true);
  expect(pathLine).not.toBe(`${dir.slice(0, 50)}...`);

  const shortLines = await expectHoveredTitleLines(page, `${tmpPath}/b.txt`);
  expect(
    lineValue(shortLines, 'Path: '),
    `the path line of ${tmpPath}/b.txt`
  ).toBe(tmpPath);
});

test('ACC-TIPS-213-SYMLINK-LOCATION the tooltip of a symlink row shows the target and other rows show no such line', async ({
  page,
  tmpPath
}) => {
  const target = await onDisk(page, `${tmpPath}/b.txt`);
  symlinkSync(target, await onDisk(page, `${tmpPath}/link.txt`));
  await page.filebrowser.refresh();

  const lines = await expectHoveredTitleLines(page, `${tmpPath}/link.txt`);
  expect(lines).toContain(`Symlink to: ${expectedTarget(target)}`);

  for (const path of [`${tmpPath}/b.txt`, `${tmpPath}/a`]) {
    const plain = await expectHoveredTitleLines(page, path);
    expect(
      plain.filter(line => line.startsWith('Symlink to:')),
      `symlink lines of ${path}`
    ).toEqual([]);
  }
});

test('ACC-TIPS-216-SYMLINK-END long symlink target shows the end and a short target keeps the full path', async ({
  page,
  tmpPath
}) => {
  const longTarget = await onDisk(page, `${tmpPath}/b.txt`);
  const shortTarget = '/etc/hostname';
  symlinkSync(longTarget, await onDisk(page, `${tmpPath}/long-link.txt`));
  symlinkSync(shortTarget, await onDisk(page, `${tmpPath}/short-link.txt`));
  await page.filebrowser.refresh();

  const longDir = longTarget.slice(0, longTarget.lastIndexOf('/'));
  expect(longDir.length).toBeGreaterThan(50);
  const longLines = await expectHoveredTitleLines(
    page,
    `${tmpPath}/long-link.txt`
  );
  const longLine = lineValue(longLines, 'Symlink to: ');
  expect(longLine, `the symlink line of ${tmpPath}/long-link.txt`).toBe(
    `...${longTarget.slice(-50)}`
  );
  expect(longLine?.endsWith('b.txt')).toBe(true);
  expect(longLine).not.toBe(longTarget);

  const shortLines = await expectHoveredTitleLines(
    page,
    `${tmpPath}/short-link.txt`
  );
  expect(
    lineValue(shortLines, 'Symlink to: '),
    `the symlink line of ${tmpPath}/short-link.txt`
  ).toBe(shortTarget);
});
