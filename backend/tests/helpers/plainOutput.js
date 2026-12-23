import { stripVTControlCharacters } from 'node:util';

// Text printed by a child process, with terminal colour codes removed. Node colours numbers and
// objects it prints when colour is on (FORCE_COLOR, or a CI that sets it), so a test must never match
// raw output. Uses Node's own stripper, not a hand-written pattern.
export const plain = (text) => stripVTControlCharacters(String(text ?? ''));
