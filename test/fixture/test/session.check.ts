// Not run by bun test: the fixture's tests only need to exist for vet's plan to find them.
import { expect, test } from 'bun:test';
import { minutes } from '../src/state/session';

test('minutes', () => expect(minutes(60_000)).toBe(1));
