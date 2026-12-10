import { computed, hook, ref, STOP_PROPAGATION } from '@/reactive';
import { expect, mock, test } from 'bun:test';

test('ref reads initial value and updates subscribers', () => {
	const count = ref(1);
	const events: Array<[number, number]> = [];
	const unsubscribe = count.subscribe((next, prev) => events.push([next, prev]));
	expect(count()).toBe(1);

	count(2);
	expect(count()).toBe(2);
	expect(events).toStrictEqual([[2, 1]]);
	unsubscribe();

	count(3);
	expect(events).toStrictEqual([[2, 1]]);
});

test('ref skips equal updates and supports custom equality', () => {
	const count = ref({ value: 1 }, { equals: (a, b) => a.value === b.value });
	const events: Array<[number, number]> = [];
	count.subscribe((next, prev) => events.push([next.value, prev.value]));

	count({ value: 1 });
	count({ value: 2 });

	expect(events).toStrictEqual([[2, 1]]);
});

test('hook publishes to subscribers', () => {
	const emit = hook<[string, number]>();
	const events: Array<[string, number]> = [];
	const unsubscribe = emit.subscribe((name, count) => events.push([name, count]));
	emit('a', 1);
	emit('b', 2);
	expect(events).toStrictEqual([
		['a', 1],
		['b', 2],
	]);

	unsubscribe();
	emit('c', 3);
	expect(events).toStrictEqual([
		['a', 1],
		['b', 2],
	]);
});

test('hook stops propagation', () => {
	const emit = hook();
	const sub1 = mock(() => STOP_PROPAGATION);
	const sub2 = mock(() => {});
	emit.subscribe(sub1);
	emit.subscribe(sub2);
	emit();
	expect(sub1).toHaveBeenCalledOnce();
	expect(sub2).not.toHaveBeenCalled();
});

test('computed tracks refs automatically', () => {
	const count = ref(1);
	const double = computed(() => count() * 2);
	const events: Array<[number, number]> = [];
	double.subscribe((next, prev) => events.push([next, prev]));
	expect(double()).toBe(2);
	count(2);

	expect(double()).toBe(4);
	expect(events).toStrictEqual([[4, 2]]);
});

test('computed supports explicit deps', () => {
	const left = ref(1);
	const right = ref(2);
	const total = computed(() => left() + right(), { deps: [left, right] });
	const events: Array<[number, number]> = [];
	total.subscribe((next, prev) => events.push([next, prev]));
	expect(total()).toBe(3);

	left(3);
	right(4);
	expect(total()).toBe(7);
	expect(events).toStrictEqual([
		[5, 3],
		[7, 5],
	]);
});

test('computed retracks conditional deps on each evaluation', () => {
	const show = ref(true);
	const a = ref(1);
	const b = ref(10);
	const value = computed(() => (show() ? a() : b()));
	const events: Array<[number, number]> = [];
	value.subscribe((next, prev) => events.push([next, prev]));
	expect(value()).toBe(1);

	show(false);
	expect(value()).toBe(10);
	expect(events).toStrictEqual([[10, 1]]);

	b(20);
	expect(value()).toBe(20);
	expect(events).toStrictEqual([
		[10, 1],
		[20, 10],
	]);
});

test('computed drops deps that later evaluations do not read', () => {
	const show = ref(true);
	const a = ref(1);
	const b = ref(10);
	const value = computed(() => (show() ? a() : b()));

	show(false);
	a(2);
	expect(value()).toBe(10);

	show(true);
	expect(value()).toBe(2);
});

test('computed dispose unsubscribes from dependencies', () => {
	const count = ref(1);
	const double = computed(() => count() * 2);
	let calls = 0;
	double.subscribe(() => {
		calls += 1;
	});

	double.dispose();
	count(2);
	expect(calls).toBe(0);
});
