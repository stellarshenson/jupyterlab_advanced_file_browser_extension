/*
 * Ported from jupyterlab-unfold 0.3.4 (https://github.com/jupyterlab-contrib/jupyterlab-unfold),
 * src/unfold.ts, and rewritten for JupyterLab 4.6.5.
 *
 * Copyright (c) 2023, Martin Renou
 * All rights reserved.
 * BSD 3-Clause License; the full text is in LICENSE.
 */

import { showErrorMessage } from '@jupyterlab/apputils';
import { PageConfig, PathExt } from '@jupyterlab/coreutils';
import { DirListing, FileBrowser } from '@jupyterlab/filebrowser';
import type { Contents } from '@jupyterlab/services';
import type { TranslationBundle } from '@jupyterlab/translation';
import { classes, LabIcon } from '@jupyterlab/ui-components';
import { ElementExt } from '@lumino/domutils';
import type { Drag } from '@lumino/dragdrop';
import { MessageLoop } from '@lumino/messaging';
import type { Signal } from '@lumino/signaling';
import { Widget } from '@lumino/widgets';

import folderOpenSvgstr from '../style/icons/folder-open.svg';
import { transfer } from './copyDialog';
import { deleteItems } from './deleteDialog';
import { isBelow, type TreeFileBrowserModel } from './model';

const INDENT_CLASS = 'jp-AdvancedFileBrowser-indent';
const GUIDE_CLASS = 'jp-AdvancedFileBrowser-guide';
const TOGGLE_CLASS = 'jp-AdvancedFileBrowser-toggle';
const SPACER_CLASS = 'jp-AdvancedFileBrowser-toggleSpacer';
const EXPANDED_CLASS = 'jp-mod-expanded';
const BUSY_CLASS = 'jp-mod-busy';
const ANIMATING_CLASS = 'jp-AdvancedFileBrowser-animating';
/** The motion runs under every system setting; no prefers-reduced-motion query is read. */
const EXPAND_MS = 160;
const COLLAPSE_MS = 120;
const EASING = 'cubic-bezier(0.2, 0, 0, 1)';
const ITEM_NAME_CLASS = 'jp-DirListing-itemName';
const ITEM_ICON_CLASS = 'jp-DirListing-itemIcon';
const ITEM_TEXT_CLASS = 'jp-DirListing-itemText';
const DROP_TARGET_CLASS = 'jp-mod-dropTarget';
const CONTENTS_MIME = 'application/x-jupyter-icontents';

export const folderOpenIcon = new LabIcon({
  name: 'jupyterlab-advanced-file-browser-extension:folder-open',
  svgstr: folderOpenSvgstr
});

/**
 * Reorders JupyterLab's sorted rows; `notebooksFirst` is the core setting.
 */
export type ItemOrder = (
  stock: Contents.IModel[],
  state: DirListing.ISortState,
  notebooksFirst: boolean
) => Contents.IModel[];

/**
 * Put each folder's rows directly under the folder, keeping the order of each
 * folder's rows; a row whose folder is not in the list is dropped.
 */
export function treeOrder(
  sorted: readonly Contents.IModel[],
  top: string,
  localPath: (path: string) => string = path => path
): Contents.IModel[] {
  const groups = new Map<string, Contents.IModel[]>();
  for (const item of sorted) {
    const parent = PathExt.dirname(localPath(item.path));
    const group = groups.get(parent);
    if (group) {
      group.push(item);
    } else {
      groups.set(parent, [item]);
    }
  }
  const result: Contents.IModel[] = [];
  const walk = (folder: string): void => {
    for (const item of groups.get(folder) ?? []) {
      result.push(item);
      if (item.type === 'directory') {
        walk(localPath(item.path));
      }
    }
  };
  walk(localPath(top));
  return result;
}

/**
 * The stock tooltip `title` with the symlink line set: one `Symlink to: <target>`
 * line for a symlink row, none for any other row, replacing the `previous` line an
 * earlier render appended so a re-render neither doubles nor keeps a stale line.
 * A target whose containing directory is longer than 50 characters shows `...` and
 * the last 50 characters of the target, ending at the target name.
 */
export function symlinkTooltip(
  title: string,
  target: string | undefined,
  previous: string | undefined,
  trans: TranslationBundle
): { title: string; line: string | undefined } {
  let lines = title.split('\n');
  if (previous !== undefined) {
    const index = lines.lastIndexOf(previous);
    if (index !== -1) {
      lines = [...lines.slice(0, index), ...lines.slice(index + 1)];
    }
  }
  if (target === undefined) {
    return { title: lines.join('\n'), line: undefined };
  }
  const shown =
    target.lastIndexOf('/') > 50 ? `...${target.slice(-50)}` : target;
  const line = trans.__('Symlink to: %1', shown);
  lines.push(line);
  return { title: lines.join('\n'), line };
}

/**
 * The stock tooltip `title` with a cut Path line replaced by the end of `path`:
 * `...` and the last 50 characters, ending at the row name. A row whose containing
 * directory is not cut, or that has no Path line, is unchanged.
 */
export function pathEndTooltip(
  title: string,
  path: string,
  trans: TranslationBundle
): string {
  const dirname = PathExt.dirname(path);
  if (dirname.length <= 50) {
    return title;
  }
  const stockLine = `${trans.__('\nPath: %1', dirname.slice(0, 50))}...`;
  const index = title.indexOf(stockLine);
  if (index === -1) {
    return title;
  }
  return (
    title.slice(0, index) +
    trans.__('\nPath: %1', `...${path.slice(-50)}`) +
    title.slice(index + stockLine.length)
  );
}

/**
 * The paths that lie below no other path of the list, so an action on a folder
 * does not act on its own rows a second time.
 */
export function outermost(paths: string[]): string[] {
  return paths.filter(p => !paths.some(q => isBelow(p, q)));
}

/**
 * Stock private members of DirListing the tree listing reads or replaces.
 */
interface IListingInternals {
  _sortedItems: Contents.IModel[];
  _items: HTMLElement[];
  _clipboard: string[];
  _isCut: boolean;
  _focusIndex: number;
  _selectTimer: number;
  _sortNotebooksFirst: boolean;
  _sortState: DirListing.ISortState;
  _lastRenderedState: WeakMap<HTMLElement, string>;
  _renderer: { _lastRenderedState?: WeakMap<HTMLElement, string> };
  _focusItem(index: number): void;
  _selectItem(index: number, keepExisting: boolean, focus?: boolean): void;
  _selectItemByName(
    name: string,
    focus?: boolean,
    force?: boolean
  ): Promise<void>;
}

/** A row's measured layout, the end a collapse animation returns from. */
interface INaturalRow {
  height: number;
  paddingTop: string;
  paddingBottom: string;
}

/**
 * A directory listing that shows unfolded folders in place as a tree while
 * the model's unfolding is on, and the stock listing while it is off.
 */
export class TreeDirListing extends DirListing {
  constructor(options: DirListing.IOptions) {
    super(options);
    // The stock selectItemByName and the post-rename selection (`force`) both call this member. 4.7
    // asks for no focus after a rename, but an error dialog returns the focus to the element that
    // has it when the dialog opens.
    this._internals._selectItemByName = (name, focus = false, force = false) =>
      this._selectMatch(this.model.path, name, focus || force, force);
    this.model.pathChanged.connect(this._onModelPathChanged, this);
    this.node.addEventListener(
      'blur',
      event => {
        this._blurTo = (event as FocusEvent)
          .relatedTarget as HTMLElement | null;
      },
      true
    );
  }

  get model(): TreeFileBrowserModel {
    return this._model as TreeFileBrowserModel;
  }

  get itemOrder(): ItemOrder | null {
    return this._itemOrder;
  }

  set itemOrder(value: ItemOrder | null) {
    this._itemOrder = value;
    this.sort(this._pendingSort ?? this.sortState);
  }

  get sortState(): DirListing.ISortState {
    // While the gate holds a pending sort, the shown state is the last applied one.
    return this.model.symlinkPending &&
      this._pendingSort !== null &&
      this._appliedSortState !== null
      ? this._appliedSortState
      : this._internals._sortState;
  }

  sort(state: DirListing.ISortState): void {
    if (this._keepOrder) {
      this.update();
      return;
    }
    const pending = this._pendingSort;
    const resort = pending !== null && state === this.sortState;
    if (resort) {
      // A stock re-sort passes the shown state; the pending sort is the newest request.
      state = pending;
    }
    if (this.model.symlinkPending && !this.model.inRefreshedEmit) {
      if (state !== pending) {
        if (pending === null) {
          this._appliedSortState = this._internals._sortState;
        }
        this._pendingSort = state;
        this._internals._sortState = state;
        void this._flushSortWhenReady();
      }
      return;
    }
    if (resort || (!this.model.inRefreshedEmit && pending !== null)) {
      // The pending sort is being applied, or a sort after the gate opened supersedes it.
      this._pendingSort = null;
      this._appliedSortState = null;
    }
    super.sort(state);
    this._reorder();
  }

  /**
   * Apply the newest sort requested while symlinks were pending once they settle; a sort from
   * a refreshed emission runs immediately instead.
   */
  private async _flushSortWhenReady(): Promise<void> {
    while (
      !this.isDisposed &&
      !this.model.isDisposed &&
      this.model.symlinkPending
    ) {
      await this.model.whenSymlinksReady();
    }
    if (
      this.isDisposed ||
      this.model.isDisposed ||
      this._pendingSort === null
    ) {
      return;
    }
    const state = this._pendingSort;
    this._pendingSort = null;
    this._appliedSortState = null;
    super.sort(state);
    this._reorder();
  }

  async restore(id: string): Promise<void> {
    await super.restore(id);
    // The stock restore sorts a saved sort state without calling sort().
    this._reorder();
  }

  async rename(): Promise<string> {
    const { _sortedItems, _focusIndex } = this._internals;
    const selected = Object.keys(this.selection);
    let path = _sortedItems[_focusIndex]?.path;
    if (!path || !this.selection[path]) {
      path = selected[selected.length - 1];
    }
    if (!path) {
      return super.rename();
    }
    const folder = PathExt.dirname(path);
    // A selection change during the edit that leaves nothing selected is the user's, such as a press
    // or right-click on the empty area; the server answer below takes the old path out without one.
    let cleared = false;
    const track = () => {
      cleared = !Object.keys(this.selection).length;
    };
    this.selectionChanged.connect(track);
    // The stock rename joins model.path with the old name.
    const name = this.model.unfolding
      ? await this.model.withPath(folder, () => super.rename())
      : await super.rename();
    this.selectionChanged.disconnect(track);
    // The renamed row shown from the server answer took the old path out of the selection, so
    // the stock rename did not select it; as stock, it is selected when nothing else was. With the
    // name kept, stock 4.7 focused the first row of that name, which another folder can hold.
    const renamed = PathExt.join(folder, name);
    if (
      !cleared &&
      Object.keys(this.selection).every(selected => selected === renamed)
    ) {
      await this._selectMatch(folder, name, true, true).catch(() => undefined);
    }
    return name;
  }

  copy(): void {
    this._selectOutermost();
    super.copy();
    this._clipboardEpoch++;
  }

  cut(): void {
    this._selectOutermost();
    super.cut();
    this._clipboardEpoch++;
  }

  async delete(): Promise<void> {
    this._selectOutermost();
    const items = Array.from(this.selectedItems());
    if (!items.length) {
      return;
    }
    await deleteItems(this.model, items, this.translator.load('jupyterlab'));
    // Unlike stock, no removed-row offset: deleteItems awaited model.refresh(), so _sortedItems no longer holds the removed rows.
    const active = document.activeElement;
    if (active && active !== document.body && !this.node.contains(active)) {
      return;
    }
    const { _focusIndex, _sortedItems } = this._internals;
    this._internals._focusItem(
      Math.min(_focusIndex, Math.max(0, _sortedItems.length - 1))
    );
  }

  async paste(): Promise<void> {
    // A folder copied into itself or below makes copytree recurse; a move there fails.
    // The one rule that applies with unfolding off as well.
    const internals = this._internals;
    let base = this.model.path;
    // Unfolding off, as stock from 4.7 on: a selected folder that is not on the clipboard takes the
    // Paste. That change added no member; the model's `_prompts` only tells 4.7 from 4.6.
    if (!this.model.unfolding && '_prompts' in this.model) {
      const { _sortedItems, _focusIndex, _clipboard } = internals;
      const focused = _sortedItems[_focusIndex];
      const last = Object.keys(this.selection).pop();
      const target =
        focused && this.selection[focused.path]
          ? focused
          : _sortedItems.find(item => item.path === last);
      if (target?.type === 'directory' && !_clipboard.includes(target.path)) {
        base = target.path;
      }
    }
    const isCut = internals._isCut;
    const revision = this._clipboardEpoch;
    const beside =
      this.model.unfolding &&
      !isCut &&
      !!this.selection[base] &&
      internals._clipboard.includes(base);
    const dropped = internals._clipboard.filter(
      path => path === base || isBelow(base, path)
    );
    const paths = internals._clipboard.filter(path => !dropped.includes(path));
    // With unfolding on, no message for the current folder when it is copied beside or cut while
    // selected (pasted onto itself); stock showed Paste Error for a folder that was entered.
    const skipped = dropped.filter(
      path =>
        path !== base ||
        !(this.model.unfolding && (beside || (isCut && !!this.selection[base])))
    );
    // As stock, the clipboard holds no pasted item while the operations run, so a second Paste
    // does not repeat them; a skipped folder stays for a retry. The render clears the cut state.
    internals._clipboard = skipped;
    internals._isCut = isCut && skipped.length > 0;
    this.update();
    const trans = this.translator.load('jupyterlab');
    const title = trans._p('showErrorMessage', 'Paste Error');
    if (skipped.length) {
      void showErrorMessage(
        title,
        trans.__(
          'Cannot paste %1 into itself or a folder inside it',
          skipped.map(path => `"${PathExt.basename(path)}"`).join(', ')
        )
      );
    }
    const notDone = await Promise.all([
      paths.length
        ? transfer(this.model, paths, base, isCut, title, trans)
        : [],
      // A copied folder that is the selected current folder (not the entered one) lands beside
      // it, as the stock a-Copy1.
      beside
        ? transfer(
            this.model,
            [base],
            PathExt.dirname(base),
            false,
            title,
            trans
          )
        : []
    ]);
    // As stock, the paths not done go back for a retry unless a Copy or Cut ran since.
    const back = ([] as string[]).concat(...notDone);
    if (back.length && this._clipboardEpoch === revision) {
      internals._clipboard.push(...back);
      internals._isCut = isCut;
      this.update();
    }
  }

  duplicate(): Promise<void> {
    if (!this.model.unfolding) {
      return super.duplicate();
    }
    // The stock duplicate copies every selected file into model.path, one folder only.
    const manager = this.model.manager;
    const promises: Promise<Contents.IModel>[] = [];
    for (const item of this.selectedItems()) {
      if (item.type !== 'directory') {
        promises.push(manager.copy(item.path, PathExt.dirname(item.path)));
      }
    }
    const trans = this.translator.load('jupyterlab');
    return Promise.all(promises)
      .then(() => undefined)
      .catch(error => {
        void showErrorMessage(
          trans._p('showErrorMessage', 'Duplicate file'),
          error
        );
      });
  }

  dispose(): void {
    this.model.pathChanged.disconnect(this._onModelPathChanged, this);
    this._clearPendingReveals();
    this._stopFold(true);
    for (const { animation } of this._expanding.values()) {
      animation.cancel();
    }
    this._expanding.clear();
    super.dispose();
  }

  handleEvent(event: Event): void {
    if (this.model.unfolding) {
      const onToggle =
        event.target instanceof Element &&
        event.target.closest(`.${TOGGLE_CLASS}`) !== null;
      switch (event.type) {
        case 'mousedown': {
          const mouse = event as MouseEvent;
          if (onToggle && mouse.button === 0) {
            const item = this.modelForClick(mouse);
            if (item) {
              this._toggle(item.path);
            }
            return;
          }
          super.handleEvent(event);
          this._setCurrentFolder(mouse);
          return;
        }
        case 'click':
        case 'dblclick':
          // A click on the triangle neither enters the folder nor runs single-click navigation.
          if (onToggle) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          break;
      }
    }
    super.handleEvent(event);
  }

  protected evtKeydown(event: KeyboardEvent): void {
    const key = event.key;
    if (
      this.model.unfolding &&
      (key === 'ArrowRight' || key === 'ArrowLeft') &&
      !(event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    ) {
      const target = event.target as HTMLElement;
      const internals = this._internals;
      const { _items, _sortedItems } = internals;
      const index = _items.findIndex(row => row.contains(target));
      const item = _sortedItems[index];
      if (
        item &&
        target.classList.contains(ITEM_TEXT_CLASS) &&
        this.selection[item.path] &&
        Object.keys(this.selection).length === 1
      ) {
        const isFolder = item.type === 'directory';
        const unfolded = isFolder && this.model.isUnfolded(item.path);
        const child = _sortedItems[index + 1];
        // Left that does not fold the row goes to the row's folder, when that folder is a row;
        // Right on an unfolded folder goes to its first child.
        const next =
          key === 'ArrowLeft'
            ? unfolded
              ? -1
              : _sortedItems.findIndex(
                  row => row.path === PathExt.dirname(item.path)
                )
            : unfolded && child && isBelow(child.path, item.path)
              ? index + 1
              : -1;
        if (isFolder || next !== -1) {
          event.preventDefault();
          event.stopPropagation();
          if (next !== -1) {
            internals._selectItem(next, false);
            ElementExt.scrollIntoViewIfNeeded(this.contentNode, _items[next]);
            this._makeCurrent(_sortedItems[next]);
          } else if (!event.repeat && (key === 'ArrowRight') !== unfolded) {
            this._toggle(item.path);
          }
          return;
        }
      }
    }
    super.evtKeydown(event);
    // The stock Up or Down that selects a row calls preventDefault; Ctrl moves the focus only.
    if (
      this.model.unfolding &&
      (key === 'ArrowUp' || key === 'ArrowDown') &&
      !event.ctrlKey &&
      event.defaultPrevented
    ) {
      const { _sortedItems, _focusIndex } = this._internals;
      this._makeCurrent(_sortedItems[_focusIndex]);
    } else if (
      this.model.unfolding &&
      key === 'Escape' &&
      Object.keys(this.selection).length === 0
    ) {
      // An empty selection after Escape (stock clears it from 4.7 on) makes the top folder current, as a press on the empty area.
      this._makeCurrent(null);
    }
  }

  protected evtDragEnter(event: Drag.Event): void {
    if (this.model.unfolding && event.mimeData.hasData(CONTENTS_MIME)) {
      const { _items, _sortedItems } = this._internals;
      const item =
        _sortedItems[
          _items.findIndex(row =>
            ElementExt.hitTest(row, event.clientX, event.clientY)
          )
        ];
      const dragged = event.mimeData.getData(CONTENTS_MIME) as string[];
      // A dragged folder's own row and rows take no drop, as stock file rows do.
      if (
        item &&
        dragged.some(path => item.path === path || isBelow(item.path, path))
      ) {
        return;
      }
    }
    super.evtDragEnter(event);
  }

  protected evtDrop(event: Drag.Event): void {
    event.preventDefault();
    event.stopPropagation();
    const { _items, _sortedItems, _selectTimer } = this._internals;
    clearTimeout(_selectTimer);
    if (event.proposedAction === 'none') {
      event.dropAction = 'none';
      return;
    }
    if (!event.mimeData.hasData(CONTENTS_MIME)) {
      return;
    }

    let target = event.target as HTMLElement;
    while (target && target.parentElement) {
      if (target.classList.contains(DROP_TARGET_CLASS)) {
        target.classList.remove(DROP_TARGET_CLASS);
        break;
      }
      target = target.parentElement;
    }

    // A folder row takes the drop itself, a file row passes it to its folder, the area below
    // the rows to the top folder.
    const item = _sortedItems[_items.indexOf(target)];
    const basePath = !item
      ? this.model.topPath
      : item.type === 'directory'
        ? item.path
        : PathExt.dirname(item.path);

    if (event.ctrlKey && event.proposedAction === 'move') {
      event.dropAction = 'copy';
    } else {
      event.dropAction = event.proposedAction;
    }
    // Skipped, for copy and move alike: a folder dropped into itself or below itself, and, as
    // stock, an item dropped into its own folder (not moving).
    const { contents } = this.model.manager.services;
    const paths = outermost(
      event.mimeData.getData(CONTENTS_MIME) as string[]
    ).filter(
      path =>
        basePath !== path &&
        !isBelow(basePath, path) &&
        PathExt.join(basePath, PathExt.basename(contents.localPath(path))) !==
          path
    );
    const trans = this.translator.load('jupyterlab');
    void transfer(
      this.model,
      paths,
      basePath,
      event.dropAction === 'move',
      trans._p('showErrorMessage', 'Error while copying/moving files'),
      trans
    );
  }

  protected updateNodes(
    items: Contents.IModel[],
    nodes: HTMLElement[],
    sizeOnly = false
  ): void {
    // Another owner of sort() may have replaced _sortedItems since the render was scheduled.
    this._ensureOrder();
    items = this._internals._sortedItems;
    if (!sizeOnly) {
      // Stock's caches key on row metadata, not path: drop a reused node's keys when its path
      // changes so the renderer rebuilds the title and the kernel loop compares the new one.
      const internals = this._internals;
      const rendererState = internals._renderer._lastRenderedState;
      items.forEach((item, i) => {
        const node = nodes[i];
        if (!node) {
          return;
        }
        const previous = this._icons.get(node);
        if (previous && previous.item.path !== item.path) {
          rendererState?.delete(node);
          internals._lastRenderedState.delete(node);
        }
      });
    }
    super.updateNodes(items, nodes, sizeOnly);
    if (sizeOnly) {
      return;
    }
    this._reconcileExpanding(items, nodes);
    const running = new Set(
      Array.from(this.model.sessions(), session => session.path)
    );
    const unfolding = this.model.unfolding;
    const trans = this.translator.load('jupyterlab');
    const repaint: HTMLElement[] = [];
    items.forEach((item, i) => {
      const node = nodes[i];
      if (!node) {
        return;
      }
      this._applyRowTitle(node, item, trans, running.has(item.path));
      const open = this._decorate(node, item, unfolding);
      const previous = this._icons.get(node);
      this._icons.set(node, { item, open });
      if (open || previous?.open) {
        repaint.push(node);
      }
    });
    if (repaint.length) {
      // Queued after the renderer's own icon frame, so the open icon is painted last.
      requestAnimationFrame(() => this._paintIcons(repaint));
    }
    this._consume();
  }

  private get _internals(): IListingInternals {
    return this as unknown as IListingInternals;
  }

  private _reorder(): void {
    const internals = this._internals;
    let items = internals._sortedItems;
    if (this._itemOrder) {
      items = this._itemOrder(
        items,
        this.sortState,
        internals._sortNotebooksFirst
      );
    }
    if (this.model.unfolding) {
      const contents = this.model.manager.services.contents;
      items = treeOrder(items, this.model.topPath, path =>
        contents.localPath(path)
      );
    }
    internals._sortedItems = items;
    this._orderedItems = items;
  }

  /** Re-run the order pipeline when another sort owner replaced `_sortedItems`. */
  private _ensureOrder(): void {
    if (this._internals._sortedItems !== this._orderedItems) {
      this._reorder();
    }
  }

  /**
   * The row `name` of `folder`: by path while unfolding is on, so a same-named row at another
   * depth is never matched; by name as stock while it is off.
   */
  private _match(
    folder: string,
    name: string
  ): (item: Contents.IModel) => boolean {
    const path = PathExt.join(folder, name);
    return this.model.unfolding
      ? item => item.path === path
      : item => item.name === name;
  }

  /**
   * The stock name lookup of `name` in `folder`. A select of a listed row runs at once, so the
   * row shown from the answer is selected then: the stock listing's own select on a create answer
   * and the forced selects after a rename. A create's select (focused, not forced) waits for one
   * read of `folder`, as stock waits for its one folder: the stock render reuses row nodes by
   * index, and the rename editor that follows stays with its node when the read adds a row above.
   */
  private async _selectMatch(
    folder: string,
    name: string,
    focus: boolean,
    force: boolean
  ): Promise<void> {
    const internals = this._internals;
    const match = this._match(folder, name);
    const create = focus && !force;
    if (create || !internals._sortedItems.some(match)) {
      if (!create && Array.from(this.model.items()).some(match)) {
        await this.model.whenSymlinksReady();
      } else {
        await (create
          ? this.model.refreshFolder(folder)
          : this.model.refresh());
      }
      if (this.isDisposed) {
        throw new Error('File browser is disposed.');
      }
    }
    this._ensureOrder();
    const index = internals._sortedItems.findIndex(match);
    if (index === -1) {
      throw new Error('Item does not exist.');
    }
    if (
      !force &&
      !focus &&
      this.selection[internals._sortedItems[index].path]
    ) {
      return;
    }
    // A click out of the listing moves the focus after the name editor's blur, which runs a
    // rename's select; a focus given during the blur cancels that move, so the select makes it.
    const to = this._blurTo;
    if (
      force &&
      document.activeElement === document.body &&
      to &&
      !this.node.contains(to)
    ) {
      to.focus();
    }
    // As stock 4.7: the select after a rename leaves the focus where the user moved it meanwhile.
    const active = document.activeElement;
    const moved =
      force &&
      !!active &&
      active !== document.body &&
      !this.node.contains(active);
    internals._selectItem(index, false, focus && !moved);
    // A rename that follows needs the row node now.
    MessageLoop.sendMessage(this, Widget.Msg.UpdateRequest);
    ElementExt.scrollIntoViewIfNeeded(
      this.contentNode,
      internals._items[index]
    );
  }

  /** With unfolding on, deselect each row that a selected folder holds. */
  private _selectOutermost(): void {
    if (!this.model.unfolding) {
      return;
    }
    const selected = Object.keys(this.selection);
    const keep = new Set(outermost(selected));
    for (const path of selected) {
      if (!keep.has(path)) {
        delete this.selection[path];
      }
    }
    this.update();
    if (keep.size < selected.length) {
      (this.selectionChanged as Signal<DirListing, void>).emit(undefined);
    }
  }

  private _setCurrentFolder(event: MouseEvent): void {
    const content = this.contentNode;
    const item = this.modelForClick(event);
    const { _items } = this._internals;
    const last = _items[_items.length - 1];
    if (item) {
      this._makeCurrent(item);
    } else if (
      // The empty area is the area below the last row: a scrollbar beside the rows is not.
      event.target === content &&
      event.offsetX < content.clientWidth &&
      (!last || event.clientY > last.getBoundingClientRect().bottom)
    ) {
      this.clearSelectedItems();
      this.update();
      this._makeCurrent(null);
    }
  }

  /**
   * Make the row's folder current: a folder row itself, a file row its parent;
   * null makes the top folder current.
   */
  private _makeCurrent(item: Contents.IModel | null): void {
    // The rows stay the same, so the `refreshed` this emits needs no re-sort.
    this._keepOrder = true;
    this.model.setCurrentFolder(
      !item
        ? null
        : item.type === 'directory'
          ? item.path
          : PathExt.dirname(item.path)
    );
    this._keepOrder = false;
  }

  private _applyRowTitle(
    node: HTMLElement,
    item: Contents.IModel,
    trans: TranslationBundle,
    running: boolean
  ): void {
    const { title, line } = symlinkTooltip(
      pathEndTooltip(node.title, item.path, trans),
      this.model.symlinkTarget(item.path),
      this._symlinkTitles.get(node),
      trans
    );
    if (line === undefined) {
      this._symlinkTitles.delete(node);
    } else {
      this._symlinkTitles.set(node, line);
    }
    if (node.title !== title) {
      node.title = title;
    }
    if (running && this._internals._lastRenderedState.has(node)) {
      this._internals._lastRenderedState.set(node, title);
    }
  }

  private _decorate(
    node: HTMLElement,
    item: Contents.IModel,
    unfolding: boolean
  ): boolean {
    const name = node.querySelector<HTMLElement>(`.${ITEM_NAME_CLASS}`);
    if (!name) {
      // A rename editor replaces the name node; the row must not keep a busy look.
      node
        .querySelector<HTMLElement>(`.${TOGGLE_CLASS}`)
        ?.classList.remove(BUSY_CLASS);
      node
        .querySelector<HTMLElement>(`.${ITEM_TEXT_CLASS}`)
        ?.removeAttribute('aria-busy');
      return false;
    }
    if (!unfolding) {
      name
        .querySelectorAll(
          `.${INDENT_CLASS}, .${TOGGLE_CLASS}, .${SPACER_CLASS}`
        )
        .forEach(element => element.remove());
      const text = node.querySelector<HTMLElement>(`.${ITEM_TEXT_CLASS}`);
      text?.removeAttribute('aria-expanded');
      text?.removeAttribute('aria-busy');
      return false;
    }

    let indent = name.firstElementChild as HTMLElement | null;
    if (!indent?.classList.contains(INDENT_CLASS)) {
      indent = document.createElement('span');
      indent.className = INDENT_CLASS;
      name.prepend(indent);
    }
    const depth = this.model.depth(item.path);
    while (indent.childElementCount > depth) {
      indent.lastElementChild?.remove();
    }
    while (indent.childElementCount < depth) {
      const guide = document.createElement('span');
      guide.className = GUIDE_CLASS;
      indent.appendChild(guide);
    }

    let marker = indent.nextElementSibling as HTMLElement | null;
    if (
      !marker?.classList.contains(TOGGLE_CLASS) &&
      !marker?.classList.contains(SPACER_CLASS)
    ) {
      marker = document.createElement('span');
      marker.setAttribute('aria-hidden', 'true');
      indent.after(marker);
    }
    const isFolder = item.type === 'directory';
    // A folder under a pending fold or reveal reads folded, so a render does not flip its glyph back.
    const pending = isFolder && this._pendingReveals.has(item.path);
    const expanded =
      isFolder &&
      this.model.isUnfolded(item.path) &&
      item.path !== this._pendingFold &&
      !pending;
    // The stock renderer gives this node role=button when its row is focused.
    const text = node.querySelector<HTMLElement>(`.${ITEM_TEXT_CLASS}`);
    if (pending) {
      text?.setAttribute('aria-busy', 'true');
    } else {
      text?.removeAttribute('aria-busy');
    }
    if (isFolder) {
      text?.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    } else {
      text?.removeAttribute('aria-expanded');
    }
    marker.className = isFolder ? TOGGLE_CLASS : SPACER_CLASS;
    marker.classList.toggle(BUSY_CLASS, pending);
    marker.classList.toggle(EXPANDED_CLASS, expanded);
    const glyph = isFolder ? (expanded ? '▾' : '▸') : '';
    if (marker.textContent !== glyph) {
      marker.textContent = glyph;
    }
    return expanded;
  }

  /**
   * Fold or unfold a folder from a user press. A fold animates the rows below the
   * folder shut before the model changes; an unfold marks the folder for the render
   * that lists its rows to animate them open.
   */
  private _toggle(path: string): void {
    if (this._pendingFold !== null) {
      if (this._pendingFold === path) {
        // A second press on the folding folder: the rows animate back open.
        this._stopFold(false);
        const row = this._row(path);
        if (row) {
          this._decorate(row.node, row.item, true);
        }
        return;
      }
      this._stopFold(true);
    }
    const row = this._row(path);
    if (!row || row.item.type !== 'directory') {
      return;
    }
    if (this._pendingReveals.has(path)) {
      // A second press cancels the pending unfold; the folder then folds as the model has it.
      this._pendingReveals.delete(path);
      this._decorate(row.node, row.item, true);
    }
    if (!this.model.isUnfolded(path)) {
      this._pendingReveals.add(path);
      this._decorate(row.node, row.item, true);
      void this.model.toggle(path).then(
        async () => {
          if (this.model.isUnfolded(path)) {
            await this.model.whenSymlinksReady();
          }
          this._settleReveal(path, true);
        },
        () => this._settleReveal(path, false)
      );
      return;
    }
    const rows = this._block(row.index, this.model.depth(path));
    if (!rows.length) {
      void this.model.toggle(path);
      return;
    }
    // Measure every row before the first write, so each read sees the settled layout once.
    const naturals = rows.map(({ node }) => this._natural(node));
    this._pendingFold = path;
    // The triangle turns in the write pass, before the first collapse animation.
    this._decorate(row.node, row.item, true);
    this._foldAnimations = rows.map(({ node }, i) => {
      const natural = naturals[i];
      return { animation: this._collapse(node, natural), node, natural };
    });
    Promise.all(
      this._foldAnimations.map(({ animation }) => animation.finished)
    ).then(
      () => {
        if (this._pendingFold !== path) {
          return;
        }
        this._pendingFold = null;
        void this.model.toggle(path);
      },
      () => undefined
    );
  }

  /** Clear every pending reveal, redecorating the rows still in the listing. */
  private _clearPendingReveals(): void {
    const paths = Array.from(this._pendingReveals);
    this._pendingReveals.clear();
    for (const path of paths) {
      const row = this._row(path);
      if (row) {
        this._decorate(row.node, row.item, this.model.unfolding);
      }
    }
  }

  /**
   * Clear a pending reveal when its toggle settles without rows to animate:
   * the read failed, the folder is empty or filtered, or its row left the
   * listing. Rows that arrived without a consuming render are revealed here.
   */
  private _settleReveal(path: string, ok: boolean): void {
    if (!this._pendingReveals.has(path)) {
      return;
    }
    const row = this._row(path);
    if (
      ok &&
      row &&
      this.model.isUnfolded(path) &&
      this._block(row.index, this.model.depth(path)).length > 0
    ) {
      // Rows exist but no render consumed them yet: reveal through the same path.
      this._revealReady([path]);
      return;
    }
    this._pendingReveals.delete(path);
    if (row) {
      this._decorate(row.node, row.item, this.model.unfolding);
      this._icons.set(row.node, {
        item: row.item,
        open: this.model.unfolding && this.model.isUnfolded(path)
      });
      // Queued after the renderer's own icon frame, so the icon state is painted last.
      requestAnimationFrame(() => this._paintIcons([row.node]));
    }
  }

  private _onModelPathChanged(): void {
    this._clearPendingReveals();
  }

  /**
   * End a pending fold: apply it at once, or animate its rows back to their
   * natural layout when the same folder is pressed again.
   */
  private _stopFold(apply: boolean): void {
    const path = this._pendingFold;
    const entries = this._foldAnimations;
    this._pendingFold = null;
    this._foldAnimations = [];
    if (!apply) {
      // Measure every row while its collapse still applies, then animate every row back.
      const starts = entries.map(({ node }) => {
        const { paddingTop, paddingBottom, opacity } = getComputedStyle(node);
        return {
          height: node.getBoundingClientRect().height,
          paddingTop,
          paddingBottom,
          opacity
        };
      });
      entries.forEach(({ animation, node, natural }, i) => {
        const start = starts[i];
        animation.cancel();
        const back = node.animate(
          [
            {
              height: `${start.height}px`,
              paddingTop: start.paddingTop,
              paddingBottom: start.paddingBottom,
              opacity: start.opacity
            },
            {
              height: `${natural.height}px`,
              paddingTop: natural.paddingTop,
              paddingBottom: natural.paddingBottom,
              opacity: 1
            }
          ],
          { duration: COLLAPSE_MS, easing: EASING }
        );
        const done = (): void => node.classList.remove(ANIMATING_CLASS);
        back.finished.then(done, done);
      });
      return;
    }
    for (const { animation, node } of entries) {
      animation.cancel();
      node.classList.remove(ANIMATING_CLASS);
    }
    if (path !== null) {
      void this.model.toggle(path);
    }
  }

  /** Consume the pending fold and reveal against the rows just painted. */
  private _consume(): void {
    if (this._pendingFold !== null && !this._row(this._pendingFold)) {
      // The folder left the listing (a navigation, a filter, a deletion): fold now.
      this._stopFold(true);
    } else if (this._pendingFold === null && this._foldAnimations.length) {
      // The applied fold's render: the collapsed rows are gone or reused for others.
      this._stopFold(true);
    }
    if (!this.model.unfolding) {
      this._pendingReveals.clear();
      return;
    }
    this._revealReady(this._pendingReveals);
  }

  /**
   * Reveal the pending folders whose rows are in the painted listing: measure
   * every row across all ready blocks first, then clear their pending states,
   * turn their triangles and animate every row in one write pass.
   */
  private _revealReady(paths: Iterable<string>): void {
    type Row = { item: Contents.IModel; node: HTMLElement; index: number };
    type Child = { node: HTMLElement; path: string };
    const ready: { path: string; row: Row; rows: Child[] }[] = [];
    for (const path of paths) {
      if (!this._pendingReveals.has(path) || !this.model.isUnfolded(path)) {
        continue;
      }
      const row = this._row(path);
      if (!row) {
        continue;
      }
      const rows = this._block(row.index, this.model.depth(path));
      if (rows.length > 0) {
        ready.push({ path, row, rows });
      }
    }
    if (!ready.length) {
      return;
    }
    // Measure every row before the first write, so each read sees the settled layout once.
    const naturals = ready.map(({ rows }) =>
      rows.map(({ node }) => this._natural(node))
    );
    for (const { path } of ready) {
      this._pendingReveals.delete(path);
    }
    const repaint: HTMLElement[] = [];
    ready.forEach(({ row, rows }, i) => {
      // The triangle turns and the busy look leaves in the write pass.
      this._decorate(row.node, row.item, true);
      this._icons.set(row.node, { item: row.item, open: true });
      repaint.push(row.node);
      rows.forEach(({ node, path: child }, j) =>
        this._expand(node, child, naturals[i][j])
      );
    });
    if (repaint.length) {
      // Queued after the renderer's own icon frame, so the open icon is painted last.
      requestAnimationFrame(() => this._paintIcons(repaint));
    }
  }

  /** The row of `path` in the painted order. */
  private _row(path: string): {
    item: Contents.IModel;
    node: HTMLElement;
    index: number;
  } | null {
    const { _items, _sortedItems } = this._internals;
    const index = _sortedItems.findIndex(item => item.path === path);
    const node = _items[index];
    return index === -1 || !node
      ? null
      : { item: _sortedItems[index], node, index };
  }

  /** The painted rows below `index` until the next row at `depth` or less, with their item paths. */
  private _block(
    index: number,
    depth: number
  ): { node: HTMLElement; path: string }[] {
    const { _items, _sortedItems } = this._internals;
    const rows: { node: HTMLElement; path: string }[] = [];
    for (let i = index + 1; i < _sortedItems.length; i++) {
      if (this.model.depth(_sortedItems[i].path) <= depth) {
        break;
      }
      if (_items[i]) {
        rows.push({ node: _items[i], path: _sortedItems[i].path });
      }
    }
    return rows;
  }

  private _natural(node: HTMLElement): INaturalRow {
    const style = getComputedStyle(node);
    return {
      height: node.getBoundingClientRect().height,
      paddingTop: style.paddingTop,
      paddingBottom: style.paddingBottom
    };
  }

  /**
   * Collapse a row to no height and no opacity from its stored natural layout;
   * the effect holds that layout until the model's render removes the row.
   */
  private _collapse(node: HTMLElement, natural: INaturalRow): Animation {
    node.classList.add(ANIMATING_CLASS);
    return node.animate(
      [
        {
          height: `${natural.height}px`,
          paddingTop: natural.paddingTop,
          paddingBottom: natural.paddingBottom,
          opacity: 1
        },
        { height: '0px', paddingTop: '0px', paddingBottom: '0px', opacity: 0 }
      ],
      { duration: COLLAPSE_MS, easing: EASING, fill: 'forwards' }
    );
  }

  /** Animate a revealed row from the collapsed layout to its measured layout. */
  private _expand(node: HTMLElement, path: string, natural: INaturalRow): void {
    node.classList.add(ANIMATING_CLASS);
    const animation = node.animate(
      [
        { height: '0px', paddingTop: '0px', paddingBottom: '0px', opacity: 0 },
        {
          height: `${natural.height}px`,
          paddingTop: natural.paddingTop,
          paddingBottom: natural.paddingBottom,
          opacity: 1
        }
      ],
      { duration: EXPAND_MS, easing: EASING }
    );
    this._expanding.set(path, { node, natural, animation });
    const done = (): void => {
      if (this._expanding.get(path)?.animation !== animation) {
        return;
      }
      node.classList.remove(ANIMATING_CLASS);
      this._expanding.delete(path);
    };
    animation.finished.then(done, done);
  }

  /**
   * Keep every running expand on the node now showing its item: stock row reuse
   * moves a node to another item when a later render inserts rows above it.
   */
  private _reconcileExpanding(
    items: Contents.IModel[],
    nodes: HTMLElement[]
  ): void {
    const moved: { path: string; node: HTMLElement; natural: INaturalRow }[] =
      [];
    for (const [path, entry] of Array.from(this._expanding)) {
      const index = items.findIndex(item => item.path === path);
      const node = index === -1 ? undefined : nodes[index];
      if (node === entry.node) {
        continue;
      }
      entry.animation.cancel();
      entry.node.classList.remove(ANIMATING_CLASS);
      this._expanding.delete(path);
      if (node) {
        moved.push({ path, node, natural: entry.natural });
      }
    }
    for (const { path, node, natural } of moved) {
      this._expand(node, path, natural);
    }
  }

  /**
   * Paint the open icon on unfolded folder rows and the file-type icon back on
   * rows that showed it; reads the row's latest state, not the queued one.
   */
  private _paintIcons(nodes: HTMLElement[]): void {
    for (const node of nodes) {
      const state = this._icons.get(node);
      const container = node.querySelector<HTMLElement>(`.${ITEM_ICON_CLASS}`);
      if (!state || !container) {
        continue;
      }
      const showsOpen =
        (container.firstElementChild as HTMLElement | null)?.dataset.icon ===
        folderOpenIcon.name;
      if (state.open && !showsOpen) {
        folderOpenIcon.element({
          container,
          className: ITEM_ICON_CLASS,
          stylesheet: 'listing'
        });
      } else if (!state.open && showsOpen) {
        const { icon, iconClass } =
          this.model.manager.registry.getFileTypeForModel(state.item);
        LabIcon.resolveElement({
          icon,
          iconClass: classes(iconClass, 'jp-Icon'),
          container,
          className: ITEM_ICON_CLASS,
          stylesheet: 'listing'
        });
      }
    }
  }

  // Stock's _clipboardRevision exists from 4.6.6 on; the shipped 4.6.5 bundle has no such field.
  private _clipboardEpoch = 0;
  /** Where the focus went at the last blur in the listing, such as the name editor's. */
  private _blurTo: HTMLElement | null = null;
  private _itemOrder: ItemOrder | null = null;
  private _keepOrder = false;
  private _pendingSort: DirListing.ISortState | null = null;
  private _appliedSortState: DirListing.ISortState | null = null;
  private _orderedItems: Contents.IModel[] | null = null;
  private _pendingFold: string | null = null;
  private _pendingReveals = new Set<string>();
  private _foldAnimations: {
    animation: Animation;
    node: HTMLElement;
    natural: INaturalRow;
  }[] = [];
  private _expanding = new Map<
    string,
    { node: HTMLElement; natural: INaturalRow; animation: Animation }
  >();
  private _icons = new WeakMap<
    HTMLElement,
    { item: Contents.IModel; open: boolean }
  >();
  private _symlinkTitles = new WeakMap<HTMLElement, string>();
}

export namespace TreeFileBrowser {
  export interface IOptions extends FileBrowser.IOptions {
    model: TreeFileBrowserModel;
  }
}

/**
 * The stock file browser with a tree listing; new items land in the current
 * folder, which is unfolded first so the new row shows under it.
 */
export class TreeFileBrowser extends FileBrowser {
  constructor(options: TreeFileBrowser.IOptions) {
    super(options);
    // The stock crumb drop moves each item through renameFile; here it is one transfer, with
    // the stock steps and destinations.
    const crumbs = this.crumbs as unknown as {
      _evtDragEnter(event: Drag.Event): void;
      _evtDrop(event: Drag.Event): void;
    };
    // A press on a folder row makes it current, so its own crumb shows; as its rows, that crumb
    // and the crumbs below it take no drop of the folder.
    const dragEnter = crumbs._evtDragEnter.bind(crumbs);
    crumbs._evtDragEnter = (event: Drag.Event) => {
      const crumb = (event.target as Element).closest<HTMLElement>(
        '[data-path]'
      );
      const to = PathExt.removeSlash(crumb?.dataset.path ?? '');
      const { contents } = this.model.manager.services;
      const dragged = (event.mimeData.getData(CONTENTS_MIME) ?? []) as string[];
      if (
        !dragged
          .map(path => contents.localPath(path))
          .some(path => to === path || isBelow(to, path))
      ) {
        dragEnter(event);
      }
    };
    crumbs._evtDrop = (event: Drag.Event) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.proposedAction === 'none') {
        event.dropAction = 'none';
        return;
      }
      if (!event.mimeData.hasData(CONTENTS_MIME)) {
        return;
      }
      event.dropAction = event.proposedAction;
      let target = event.target as HTMLElement;
      while (target && target.parentElement) {
        if (target.classList.contains(DROP_TARGET_CLASS)) {
          target.classList.remove(DROP_TARGET_CLASS);
          break;
        }
        target = target.parentElement;
      }
      const preferred = PageConfig.getOption('preferredPath');
      const destination = target.classList.contains('jp-BreadCrumbs-home')
        ? '/'
        : target.classList.contains('jp-BreadCrumbs-preferred')
          ? `/${preferred}`
          : target.dataset.path;
      if (!destination) {
        return;
      }
      const trans = this.translator.load('jupyterlab');
      void transfer(
        this.model,
        outermost(event.mimeData.getData(CONTENTS_MIME) as string[]),
        destination,
        true,
        trans.__('Move Error'),
        trans
      );
    };
  }

  declare readonly model: TreeFileBrowserModel;

  get itemOrder(): ItemOrder | null {
    return (this.listing as TreeDirListing).itemOrder;
  }

  set itemOrder(value: ItemOrder | null) {
    (this.listing as TreeDirListing).itemOrder = value;
  }

  async createNewDirectory(): Promise<Contents.IModel> {
    await this._unfoldCurrent();
    return super.createNewDirectory();
  }

  async createNewFile(
    options: FileBrowser.IFileOptions
  ): Promise<Contents.IModel> {
    await this._unfoldCurrent();
    return super.createNewFile(options);
  }

  protected createDirListing(options: DirListing.IOptions): DirListing {
    return new TreeDirListing(options);
  }

  private async _unfoldCurrent(): Promise<void> {
    const model = this.model;
    if (
      model.unfolding &&
      model.path !== model.topPath &&
      !model.isUnfolded(model.path)
    ) {
      await model.unfold(model.path);
    }
  }
}
