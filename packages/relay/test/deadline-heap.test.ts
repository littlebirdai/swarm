import { expect, test } from "bun:test";
import { DeadlineHeap } from "../src/deadline-heap";

test("takes due items in deadline order and leaves later ones", () => {
  const heap = new DeadlineHeap<string>();
  heap.set("c", 30);
  heap.set("a", 10);
  heap.set("b", 20);
  expect(heap.earliest()).toBe(10);
  expect(heap.takeDue(20)).toEqual(["a", "b"]);
  expect(heap.size).toBe(1);
  expect(heap.earliest()).toBe(30);
});

test("equal deadlines come out in the order the items arrived", () => {
  const heap = new DeadlineHeap<number>();
  for (const item of [4, 1, 3, 0, 2]) heap.set(item, 100);
  expect(heap.takeDue(100)).toEqual([4, 1, 3, 0, 2]);
});

test("moving a deadline earlier or later reorders the item", () => {
  const heap = new DeadlineHeap<string>();
  heap.set("a", 10);
  heap.set("b", 20);
  heap.set("c", 30);
  heap.set("c", 5);
  expect(heap.earliest()).toBe(5);
  heap.set("c", 40);
  heap.set("a", 25);
  expect(heap.takeDue(Infinity)).toEqual(["b", "a", "c"]);
});

test("an infinite deadline or a delete retires the item", () => {
  const heap = new DeadlineHeap<string>();
  heap.set("a", 10);
  heap.set("b", 20);
  heap.set("c", 30);
  heap.set("a", Infinity);
  heap.delete("c");
  heap.delete("missing");
  expect(heap.size).toBe(1);
  expect(heap.takeDue(Infinity)).toEqual(["b"]);
  expect(heap.earliest()).toBe(Infinity);
});

test("random updates across many items keep the heap ordered", () => {
  const heap = new DeadlineHeap<number>();
  const expected = new Map<number, number>();
  let seed = 7;
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed;
  };
  for (let step = 0; step < 50_000; step++) {
    const item = random() % 10_000;
    if (random() % 10 === 0) {
      heap.delete(item);
      expected.delete(item);
    } else {
      const deadline = random() % 1_000_000;
      heap.set(item, deadline);
      expected.set(item, deadline);
    }
  }
  expect(heap.size).toBe(expected.size);
  const order = heap.takeDue(Infinity);
  expect(order).toHaveLength(expected.size);
  const deadlines = order.map((item) => expected.get(item) ?? -1);
  expect(
    deadlines.every(
      (deadline, index) => index === 0 || deadline >= deadlines[index - 1]!,
    ),
  ).toBe(true);
});
