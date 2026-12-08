import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { writeFileAtomicAsync, writeFileAtomicSync } from '../atomicWrite';

vi.unmock('node:fs');

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(tmpdir(), 'agent-cli-atomic-'));
  file = path.join(dir, 'record.json');
  fs.writeFileSync(file, 'original');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it.each(['sync', 'async'] as const)('cleans up after a partial %s write', async (mode) => {
  const write = fs.writeFileSync;
  const error = new Error('injected write failure');

  if (mode === 'sync') {
    vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((temp) => {
      write(temp, 'partial');
      throw error;
    });
    expect(() => writeFileAtomicSync(file, 'replacement')).toThrow(error);
  } else {
    vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (temp) => {
      if (typeof temp !== 'string') throw new Error('expected a temporary path');
      write(temp, 'partial');
      throw error;
    });
    await expect(writeFileAtomicAsync(file, 'replacement')).rejects.toBe(error);
  }

  expect(fs.readFileSync(file, 'utf8')).toBe('original');
  expect(fs.readdirSync(dir)).toEqual(['record.json']);
});

it('cleans up after a failed synchronous rename', () => {
  fs.rmSync(file);
  fs.mkdirSync(file);

  expect(() => writeFileAtomicSync(file, 'replacement')).toThrow();

  expect(fs.readdirSync(dir)).toEqual(['record.json']);
});
