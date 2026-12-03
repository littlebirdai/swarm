type Node<T> = { item: T; deadline: number; order: number };

export class DeadlineHeap<T> {
  readonly #nodes: Node<T>[] = [];
  readonly #positions = new Map<T, number>();
  #order = 0;

  get size(): number {
    return this.#nodes.length;
  }

  earliest(): number {
    return this.#nodes[0]?.deadline ?? Infinity;
  }

  set(item: T, deadline: number): void {
    if (!Number.isFinite(deadline)) {
      this.delete(item);
      return;
    }
    const position = this.#positions.get(item);
    if (position === undefined) {
      const index = this.#nodes.length;
      this.#nodes.push({ item, deadline, order: this.#order++ });
      this.#positions.set(item, index);
      this.#up(index);
      return;
    }
    const node = this.#nodes[position];
    if (!node || node.deadline === deadline) return;
    const earlier = deadline < node.deadline;
    node.deadline = deadline;
    if (earlier) this.#up(position);
    else this.#down(position);
  }

  delete(item: T): void {
    const position = this.#positions.get(item);
    if (position === undefined) return;
    this.#positions.delete(item);
    const last = this.#nodes.pop();
    if (!last || position === this.#nodes.length) return;
    this.#nodes[position] = last;
    this.#positions.set(last.item, position);
    this.#up(position);
    this.#down(this.#positions.get(last.item) ?? position);
  }

  takeDue(now: number): T[] {
    const due: T[] = [];
    while (this.earliest() <= now) {
      const top = this.#nodes[0];
      if (!top) break;
      this.delete(top.item);
      due.push(top.item);
    }
    return due;
  }

  #before(a: Node<T>, b: Node<T>): boolean {
    return (
      a.deadline < b.deadline ||
      (a.deadline === b.deadline && a.order < b.order)
    );
  }

  #swap(a: number, b: number): void {
    const nodes = this.#nodes;
    const first = nodes[a];
    const second = nodes[b];
    if (!first || !second) return;
    nodes[a] = second;
    nodes[b] = first;
    this.#positions.set(second.item, a);
    this.#positions.set(first.item, b);
  }

  #up(index: number): void {
    let current = index;
    while (current > 0) {
      const parent = (current - 1) >> 1;
      const node = this.#nodes[current];
      const above = this.#nodes[parent];
      if (!node || !above || !this.#before(node, above)) return;
      this.#swap(current, parent);
      current = parent;
    }
  }

  #down(index: number): void {
    let current = index;
    const length = this.#nodes.length;
    for (;;) {
      const left = current * 2 + 1;
      const right = left + 1;
      let smallest = current;
      const leftNode = this.#nodes[left];
      const rightNode = this.#nodes[right];
      const smallestNode = this.#nodes[smallest];
      if (
        left < length &&
        leftNode &&
        smallestNode &&
        this.#before(leftNode, smallestNode)
      )
        smallest = left;
      const chosen = this.#nodes[smallest];
      if (
        right < length &&
        rightNode &&
        chosen &&
        this.#before(rightNode, chosen)
      )
        smallest = right;
      if (smallest === current) return;
      this.#swap(current, smallest);
      current = smallest;
    }
  }
}
