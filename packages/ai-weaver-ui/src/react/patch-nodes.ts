/** A copy button showing "copied" resets itself; replacing it early would drop that feedback. */
function isBusyCopyButton(node: Node): boolean {
  return node instanceof HTMLElement && node.matches("button[data-md-copy-code][data-copy-state]");
}

/** Turns `current` into `next` in place; returns false when the node itself has to be replaced. */
function patchNode(current: Node, next: Node): boolean {
  if (current.isEqualNode(next) || isBusyCopyButton(current)) return true;
  if (current instanceof Text && next instanceof Text) {
    // Appending keeps a selection inside the text and lets the browser reuse the lines above.
    if (next.data.startsWith(current.data)) current.appendData(next.data.slice(current.data.length));
    else current.data = next.data;
    return true;
  }
  if (!current.cloneNode(false).isEqualNode(next.cloneNode(false))) return false;
  patchChildren(current, 0, Array.from(next.childNodes));
  return true;
}

/**
 * Makes the children of `parent` from index `from` on equal to `next`, keeping every node that did
 * not change. Streamed text then only touches the end of its last block instead of rebuilding it.
 */
export function patchChildren(parent: Node, from: number, next: readonly Node[]): void {
  let node: ChildNode | null = parent.childNodes[from] ?? null;
  let index = 0;
  for (; node && index < next.length; index += 1) {
    const following: ChildNode | null = node.nextSibling;
    if (!patchNode(node, next[index])) parent.replaceChild(next[index], node);
    node = following;
  }
  while (node) {
    const following: ChildNode | null = node.nextSibling;
    parent.removeChild(node);
    node = following;
  }
  if (index < next.length) {
    const added = document.createDocumentFragment();
    for (let i = index; i < next.length; i += 1) {
      added.appendChild(next[i]);
    }
    parent.appendChild(added);
  }
}
