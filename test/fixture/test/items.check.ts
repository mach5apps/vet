// Not run by bun test: the fixture's tests only need to exist for vet's plan to find them.
import { expect, test } from 'bun:test';
import { items } from '@/state/items';

test('items cost lumens', () => expect(items.every((i) => i.cost > 0)).toBe(true));
